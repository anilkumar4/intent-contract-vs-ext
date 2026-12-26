import path from "node:path";
import type * as ts from "typescript";
import { MultiLangStructuralAdapter } from "../../ast/multiLangAdapter";
import { makeFinding } from "../finding";
import type { Finding } from "../types";

const multiLangAdapter = new MultiLangStructuralAdapter();

interface ExportedShape {
  kind: "function" | "class" | "interface" | "type" | "enum" | "const" | "reexport";
  requiredParams?: number;
  members?: Set<string>;
}

export function compareMultiLangExports(file: string, before: string, after: string): Finding[] {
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

export function compareTsExports(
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
