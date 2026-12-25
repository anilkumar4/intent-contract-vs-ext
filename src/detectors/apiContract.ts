import path from "node:path";
import { parse as parseYaml } from "yaml";
import type * as ts from "typescript";
import type { Contract, FileChange, Finding } from "./types";
import { makeFinding } from "./finding";

const JS_TS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);

interface ExportedShape {
  kind: "function" | "class" | "interface" | "type" | "enum" | "const";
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

    if (/(?:^|\.)(?:openapi|swagger)\.ya?ml$/i.test(base)) {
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
    if ((prev.kind === "interface" || prev.kind === "enum") && prev.members && next.members) {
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

  const countRequiredParams = (params: ts.NodeArray<ts.ParameterDeclaration>): number =>
    params.filter((p) => !p.questionToken && !p.initializer && !p.dotDotDotToken).length;

  for (const stmt of source.statements) {
    if (!isExported(stmt)) continue;
    if (tsApi.isFunctionDeclaration(stmt) && stmt.name) {
      result.set(stmt.name.text, { kind: "function", requiredParams: countRequiredParams(stmt.parameters) });
    } else if (tsApi.isClassDeclaration(stmt) && stmt.name) {
      result.set(stmt.name.text, { kind: "class" });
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

function compareOpenApi(file: string, before: string, after: string): Finding[] {
  const beforeOps = extractOpenApiOperations(before);
  const afterOps = extractOpenApiOperations(after);
  const findings: Finding[] = [];
  for (const op of beforeOps) {
    if (!afterOps.has(op)) {
      findings.push(makeFinding(
        "api_contract", file, "openapi_endpoint_removed", op, "error",
        `OpenAPI breaking change: endpoint "${op}" was removed.`,
        1,
        "Keep the endpoint for backward compatibility or deprecate it under a new API version.",
        `openapi:${op}`
      ));
    }
  }
  return findings;
}

function extractOpenApiOperations(source: string): Set<string> {
  const ops = new Set<string>();
  try {
    const parsed = parseYaml(source) as { paths?: Record<string, Record<string, unknown>> } | null;
    if (!parsed || typeof parsed !== "object" || !parsed.paths) return ops;
    const methods = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);
    for (const [route, item] of Object.entries(parsed.paths)) {
      if (!item || typeof item !== "object") continue;
      for (const method of Object.keys(item)) {
        if (methods.has(method.toLowerCase())) ops.add(`${method.toUpperCase()} ${route}`);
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
  for (const entry of beforeFields) {
    if (!afterFields.has(entry)) {
      findings.push(makeFinding(
        "api_contract", file, "graphql_breaking_change", entry, "error",
        `GraphQL breaking change: "${entry}" was removed.`,
        1,
        "Restore the field/type or mark it @deprecated instead of removing it.",
        `graphql:${entry}`
      ));
    }
  }
  return findings;
}

function extractGraphqlFields(source: string): Set<string> {
  const entries = new Set<string>();
  const typeRegex = /\b(?:type|input|interface)\s+([A-Za-z_]\w*)[^{]*\{([^}]*)\}/g;
  for (const match of source.matchAll(typeRegex)) {
    const typeName = match[1];
    entries.add(typeName);
    for (const line of match[2].split(/\r?\n/)) {
      const cleaned = line.replace(/#.*$/, "").trim();
      const field = /^([A-Za-z_]\w*)\s*(?:\(|:)/.exec(cleaned)?.[1];
      if (field) entries.add(`${typeName}.${field}`);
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
        "Keep the message/RPC/field or reserve the field number instead of deleting it.",
        `proto:${key}`
      ));
    } else if (nextValue !== value) {
      findings.push(makeFinding(
        "api_contract", file, "proto_field_tag_changed", `${key}: ${value} -> ${nextValue}`, "error",
        `Protobuf breaking change: field "${key}" changed tag (${value} → ${nextValue}).`,
        1,
        "Preserve existing protobuf wire field numbers.",
        `proto_tag:${key}`
      ));
    }
  }
  return findings;
}

function extractProtoEntries(source: string): Map<string, string> {
  const entries = new Map<string, string>();
  const blockRegex = /\b(message|service)\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  for (const match of source.matchAll(blockRegex)) {
    const kind = match[1];
    const name = match[2];
    entries.set(`${kind}:${name}`, name);
    if (kind === "service") {
      for (const rpc of match[3].matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(/g)) {
        entries.set(`rpc:${name}.${rpc[1]}`, rpc[1]);
      }
    } else {
      for (const field of match[3].matchAll(/\b([A-Za-z_]\w*)\s*=\s*(\d+)\s*;/g)) {
        entries.set(`field:${name}.${field[1]}`, field[2]);
      }
    }
  }
  return entries;
}
