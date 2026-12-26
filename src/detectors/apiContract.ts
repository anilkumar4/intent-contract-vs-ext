import path from "node:path";
import { parse as parseYaml } from "yaml";
import type * as ts from "typescript";
import { MultiLangStructuralAdapter, multiLangForFile } from "../ast/multiLangAdapter";
import type { Contract, FileChange, Finding } from "./types";
import { makeFinding } from "./finding";

const JS_TS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const multiLangAdapter = new MultiLangStructuralAdapter();

interface ExportedShape {
  kind: "function" | "class" | "interface" | "type" | "enum" | "const" | "reexport";
  requiredParams?: number;
  members?: Set<string>;
}

export async function detectApiBreakingChanges(changes: FileChange[], contract: Contract): Promise<Finding[]> {
  if (!contract.forbid.includes("api_breaking_changes")) return [];
  const findings: Finding[] = [];
  let tsApi: typeof import("typescript") | undefined;

  for (const change of changes) {
    if (change.status === "A" || change.beforeContent === undefined) continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    const afterContent = change.status === "D" ? "" : (change.afterContent ?? "");
    const base = path.posix.basename(file).toLowerCase();
    const ext = path.posix.extname(file).toLowerCase();

    if (/(?:^|\.)(?:openapi|swagger)\.(?:ya?ml|json)$/i.test(base)) {
      findings.push(...compareOpenApi(file, change.beforeContent, afterContent));
      continue;
    }
    if (ext === ".graphql" || ext === ".gql") {
      findings.push(...compareGraphql(file, change.beforeContent, afterContent));
      continue;
    }
    if (ext === ".proto") {
      findings.push(...compareProto(file, change.beforeContent, afterContent));
      continue;
    }
    if (JS_TS_EXTS.has(ext) && !/\.(?:test|spec)\./i.test(base)) {
      if (!tsApi) tsApi = await import("typescript");
      findings.push(...compareTsExports(file, change.beforeContent, afterContent, tsApi));
      continue;
    }
    const lang = multiLangForFile(file);
    if (lang && !/(?:^|\/)(?:__tests__|tests?)\/|(?:\.test|_test)\./i.test(file)) {
      findings.push(...compareMultiLangExports(file, change.beforeContent, afterContent));
    }
  }
  return findings;
}

function compareMultiLangExports(file: string, before: string, after: string): Finding[] {
  const beforeSyms = new Set(
    multiLangAdapter.extractSymbols(before, file)
      .filter((s) => s.exported)
      .map((s) => s.qualifiedName || s.name)
  );
  const afterSyms = new Set(
    multiLangAdapter.extractSymbols(after, file)
      .filter((s) => s.exported)
      .map((s) => s.qualifiedName || s.name)
  );
  const findings: Finding[] = [];
  for (const sym of beforeSyms) {
    if (!afterSyms.has(sym)) {
      findings.push(makeFinding(
        "api_contract", file, "breaking_export_removed", `${sym} removed`, "error",
        `Public API breaking change: exported symbol "${sym}" was removed from ${file}.`,
        1,
        `Restore public symbol "${sym}" or document a versioned deprecation before removing it.`,
        `export_removed:${sym}`
      ));
    }
  }
  return findings;
}

function compareTsExports(
  file: string,
  before: string,
  after: string,
  tsApi: typeof import("typescript")
): Finding[] {
  const beforeExports = extractTsExports(file, before, tsApi);
  const afterExports = extractTsExports(file, after, tsApi);
  const findings: Finding[] = [];

  for (const [name, prev] of beforeExports) {
    const next = afterExports.get(name);
    if (!next) {
      findings.push(makeFinding(
        "api_contract", file, "breaking_export_removed", `${prev.kind} ${name} removed`, "error",
        `Public API breaking change: exported ${prev.kind} "${name}" was removed from ${file}.`,
        1,
        `Restore export "${name}" or document a versioned deprecation before removing it.`,
        `export_removed:${name}`
      ));
      continue;
    }
    if (prev.kind === "function" && next.kind === "function" &&
      prev.requiredParams !== undefined && next.requiredParams !== undefined &&
      next.requiredParams > prev.requiredParams) {
      findings.push(makeFinding(
        "api_contract", file, "breaking_param_added", `${name}: ${prev.requiredParams} -> ${next.requiredParams} required params`, "error",
        `Public API breaking change: exported function "${name}" added required parameter(s) (${prev.requiredParams} → ${next.requiredParams}).`,
        1,
        "Make the new parameter optional or provide a default value to keep backward compatibility.",
        `param_added:${name}`
      ));
    }
    if ((prev.kind === "interface" || prev.kind === "enum" || prev.kind === "class") && prev.members && next.members) {
      for (const member of prev.members) {
        if (!next.members.has(member)) {
          findings.push(makeFinding(
            "api_contract", file, "breaking_member_removed", `${name}.${member} removed`, "error",
            `Public API breaking change: ${prev.kind} member "${name}.${member}" was removed.`,
            1,
            `Restore "${member}" on "${name}" or introduce a new major API version.`,
            `member_removed:${name}.${member}`
          ));
        }
      }
    }
  }
  return findings;
}

function extractTsExports(file: string, sourceText: string, tsApi: typeof import("typescript")): Map<string, ExportedShape> {
  const result = new Map<string, ExportedShape>();
  const ext = path.posix.extname(file).toLowerCase();
  const kind = ext === ".tsx" || ext === ".jsx" ? tsApi.ScriptKind.TSX : tsApi.ScriptKind.TS;
  const source = tsApi.createSourceFile(file, sourceText, tsApi.ScriptTarget.Latest, true, kind);

  const isExported = (node: ts.Node): boolean => {
    const mods = tsApi.canHaveModifiers(node) ? tsApi.getModifiers(node) : undefined;
    return Boolean(mods?.some((mod) => mod.kind === tsApi.SyntaxKind.ExportKeyword));
  };
  const isDefaultExport = (node: ts.Node): boolean => {
    const mods = tsApi.canHaveModifiers(node) ? tsApi.getModifiers(node) : undefined;
    return Boolean(mods?.some((mod) => mod.kind === tsApi.SyntaxKind.DefaultKeyword));
  };
  const isPublicMember = (member: ts.ClassElement): boolean => {
    const mods = tsApi.canHaveModifiers(member) ? tsApi.getModifiers(member) : undefined;
    return !mods?.some((mod) => mod.kind === tsApi.SyntaxKind.PrivateKeyword || mod.kind === tsApi.SyntaxKind.ProtectedKeyword);
  };

  const countRequiredParams = (params: ts.NodeArray<ts.ParameterDeclaration>): number =>
    params.filter((p) => !p.questionToken && !p.initializer && !p.dotDotDotToken).length;

  for (const stmt of source.statements) {
    // Handle `export { a, b as c } from "./mod"` and `export * from "./mod"` / `export * as ns from "./mod"`.
    if (tsApi.isExportDeclaration(stmt)) {
      const moduleSpec = stmt.moduleSpecifier && tsApi.isStringLiteral(stmt.moduleSpecifier)
        ? stmt.moduleSpecifier.text
        : "";
      if (!stmt.exportClause && moduleSpec) {
        result.set(`* from ${moduleSpec}`, { kind: "reexport" });
      } else if (stmt.exportClause && tsApi.isNamespaceExport(stmt.exportClause)) {
        result.set(stmt.exportClause.name.text, { kind: "reexport" });
      } else if (stmt.exportClause && tsApi.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          result.set(el.name.text, { kind: "reexport" });
        }
      }
      continue;
    }
    // Handle `export default <expr>`.
    if (tsApi.isExportAssignment(stmt) && !stmt.isExportEquals) {
      result.set("default", { kind: "const" });
      continue;
    }
    if (!isExported(stmt)) continue;
    if (tsApi.isFunctionDeclaration(stmt)) {
      const key = isDefaultExport(stmt) ? "default" : stmt.name?.text;
      if (key) result.set(key, { kind: "function", requiredParams: countRequiredParams(stmt.parameters) });
    } else if (tsApi.isClassDeclaration(stmt)) {
      const key = isDefaultExport(stmt) ? "default" : stmt.name?.text;
      if (key) {
        const members = new Set<string>();
        for (const m of stmt.members) {
          if (!isPublicMember(m)) continue;
          if (m.name && tsApi.isIdentifier(m.name)) members.add(m.name.text);
        }
        result.set(key, { kind: "class", members });
      }
    } else if (tsApi.isInterfaceDeclaration(stmt)) {
      const members = new Set<string>();
      for (const m of stmt.members) {
        if (m.name && tsApi.isIdentifier(m.name)) members.add(m.name.text);
      }
      result.set(stmt.name.text, { kind: "interface", members });
    } else if (tsApi.isEnumDeclaration(stmt)) {
      const members = new Set<string>();
      for (const m of stmt.members) {
        if (tsApi.isIdentifier(m.name)) members.add(m.name.text);
      }
      result.set(stmt.name.text, { kind: "enum", members });
    } else if (tsApi.isTypeAliasDeclaration(stmt)) {
      result.set(stmt.name.text, { kind: "type" });
    } else if (tsApi.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (tsApi.isIdentifier(decl.name)) {
          if (decl.initializer && (tsApi.isArrowFunction(decl.initializer) || tsApi.isFunctionExpression(decl.initializer))) {
            result.set(decl.name.text, { kind: "function", requiredParams: countRequiredParams(decl.initializer.parameters) });
          } else {
            result.set(decl.name.text, { kind: "const" });
          }
        }
      }
    }
  }
  return result;
}

interface OpenApiOperationSnapshot {
  requiredParams: Set<string>;
  requiredBodyFields: Set<string>;
  responseCodes: Set<string>;
}

function compareOpenApi(file: string, before: string, after: string): Finding[] {
  const beforeOps = extractOpenApiOperations(before);
  const afterOps = extractOpenApiOperations(after);
  const findings: Finding[] = [];
  for (const [op, prev] of beforeOps) {
    const next = afterOps.get(op);
    if (!next) {
      findings.push(makeFinding(
        "api_contract", file, "openapi_endpoint_removed", op, "error",
        `OpenAPI breaking change: endpoint "${op}" was removed.`,
        1,
        "Keep the endpoint for backward compatibility or deprecate it under a new API version.",
        `openapi:${op}`
      ));
      continue;
    }
    for (const param of next.requiredParams) {
      if (!prev.requiredParams.has(param)) {
        findings.push(makeFinding(
          "api_contract", file, "openapi_required_param_added", `${op} param ${param}`, "error",
          `OpenAPI breaking change: endpoint "${op}" added required parameter "${param}".`,
          1,
          `Make parameter "${param}" optional or ship it under a new API version.`,
          `openapi_req_param:${op}:${param}`
        ));
      }
    }
    for (const field of next.requiredBodyFields) {
      if (!prev.requiredBodyFields.has(field)) {
        findings.push(makeFinding(
          "api_contract", file, "openapi_required_field_added", `${op} field ${field}`, "error",
          `OpenAPI breaking change: endpoint "${op}" added required request field "${field}".`,
          1,
          `Keep request field "${field}" optional or introduce a new API version.`,
          `openapi_req_field:${op}:${field}`
        ));
      }
    }
    for (const code of prev.responseCodes) {
      if (!next.responseCodes.has(code)) {
        findings.push(makeFinding(
          "api_contract", file, "openapi_response_removed", `${op} ${code}`, "error",
          `OpenAPI breaking change: endpoint "${op}" removed response status code ${code}.`,
          1,
          `Restore response status code ${code} or bump the API version.`,
          `openapi_resp:${op}:${code}`
        ));
      }
    }
  }
  return findings;
}

function extractOpenApiOperations(source: string): Map<string, OpenApiOperationSnapshot> {
  const ops = new Map<string, OpenApiOperationSnapshot>();
  try {
    const parsed = (source.trimStart().startsWith("{") ? JSON.parse(source) : parseYaml(source)) as {
      paths?: Record<string, Record<string, {
        parameters?: Array<{ name?: string; required?: boolean }>;
        requestBody?: { content?: Record<string, { schema?: { required?: string[] } }> };
        responses?: Record<string, unknown>;
      }>>;
    } | null;
    if (!parsed || typeof parsed !== "object" || !parsed.paths) return ops;
    const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
    for (const [route, item] of Object.entries(parsed.paths)) {
      if (!item || typeof item !== "object") continue;
      for (const [method, spec] of Object.entries(item)) {
        if (!methods.has(method.toLowerCase())) continue;
        const requiredParams = new Set<string>();
        for (const p of spec?.parameters ?? []) {
          if (p?.required && p.name) requiredParams.add(p.name);
        }
        const requiredBodyFields = new Set<string>();
        for (const media of Object.values(spec?.requestBody?.content ?? {})) {
          for (const field of media?.schema?.required ?? []) {
            if (typeof field === "string") requiredBodyFields.add(field);
          }
        }
        const responseCodes = new Set<string>(Object.keys(spec?.responses ?? {}));
        ops.set(`${method.toUpperCase()} ${route}`, { requiredParams, requiredBodyFields, responseCodes });
      }
    }
  } catch {
    return ops;
  }
  return ops;
}

function compareGraphql(file: string, before: string, after: string): Finding[] {
  const beforeFields = extractGraphqlFields(before);
  const afterFields = extractGraphqlFields(after);
  const findings: Finding[] = [];
  for (const [entry, prevType] of beforeFields) {
    const nextType = afterFields.get(entry);
    if (nextType === undefined) {
      findings.push(makeFinding(
        "api_contract", file, "graphql_breaking_change", entry, "error",
        `GraphQL breaking change: "${entry}" was removed.`,
        1,
        "Restore the field/type/enum value or mark it @deprecated instead of removing it.",
        `graphql:${entry}`
      ));
    } else if (prevType && nextType && !prevType.endsWith("!") && nextType.endsWith("!")) {
      findings.push(makeFinding(
        "api_contract", file, "graphql_nullability_tightened", `${entry}: ${prevType} -> ${nextType}`, "error",
        `GraphQL breaking change: "${entry}" became non-null (${prevType} → ${nextType}).`,
        1,
        "Preserve nullable type compatibility or introduce a new field.",
        `graphql_null:${entry}`
      ));
    }
  }
  return findings;
}

function extractGraphqlFields(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  const typeRegex = /\b(?:type|input|interface)\s+([A-Za-z_]\w*)[^{]*\{([^}]*)\}/g;
  for (const match of source.matchAll(typeRegex)) {
    const typeName = match[1];
    entries.set(typeName, "");
    for (const line of match[2].split(/\r?\n/)) {
      const cleaned = line.replace(/#.*$/, "").trim();
      const fieldMatch = /^([A-Za-z_]\w*)(?:\([^)]*\))?\s*:\s*([A-Za-z0-9_[\]!]+)/.exec(cleaned);
      if (fieldMatch) entries.set(`${typeName}.${fieldMatch[1]}`, fieldMatch[2]);
    }
  }
  const enumRegex = /\benum\s+([A-Za-z_]\w*)[^{]*\{([^}]*)\}/g;
  for (const match of source.matchAll(enumRegex)) {
    const enumName = match[1];
    entries.set(enumName, "");
    for (const rawLine of match[2].split(/\r?\n/)) {
      const cleaned = rawLine.replace(/#.*$/, "").trim();
      for (const token of cleaned.split(/\s+/)) {
        if (token.startsWith("@")) break;
        if (token && /^[A-Z0-9_]+$/i.test(token)) entries.set(`${enumName}.${token}`, "");
      }
    }
  }
  return entries;
}

function compareProto(file: string, before: string, after: string): Finding[] {
  const beforeEntries = extractProtoEntries(before);
  const afterEntries = extractProtoEntries(after);
  const findings: Finding[] = [];
  for (const [key, value] of beforeEntries) {
    const nextValue = afterEntries.get(key);
    if (!nextValue) {
      findings.push(makeFinding(
        "api_contract", file, "proto_breaking_change", key, "error",
        `Protobuf breaking change: "${key}" was removed.`,
        1,
        "Keep the message/RPC/enum/field or reserve the field number/name instead of deleting it.",
        `proto:${key}`
      ));
    } else if (nextValue !== value) {
      findings.push(makeFinding(
        "api_contract", file, "proto_field_tag_changed", `${key}: ${value} -> ${nextValue}`, "error",
        `Protobuf breaking change: "${key}" changed tag/number (${value} → ${nextValue}).`,
        1,
        "Preserve existing protobuf wire field/enum numbers.",
        `proto_tag:${key}`
      ));
    }
  }
  return findings;
}

function extractProtoEntries(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  const blockRegex = /\b(message|service|enum)\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  for (const match of source.matchAll(blockRegex)) {
    const kind = match[1];
    const name = match[2];
    entries.set(`${kind}:${name}`, name);
    if (kind === "service") {
      for (const rpc of match[3].matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(/g)) {
        entries.set(`rpc:${name}.${rpc[1]}`, rpc[1]);
      }
    } else if (kind === "enum") {
      for (const ev of match[3].matchAll(/\b([A-Za-z_]\w*)\s*=\s*(-?\d+)\s*;/g)) {
        entries.set(`enum_value:${name}.${ev[1]}`, ev[2]);
      }
    } else {
      for (const field of match[3].matchAll(/\b([A-Za-z_]\w*)\s*=\s*(\d+)\s*;/g)) {
        entries.set(`field:${name}.${field[1]}`, field[2]);
      }
    }
  }
  return entries;
}
