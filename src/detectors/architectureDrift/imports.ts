import path from "node:path";
import type * as ts from "typescript";
import { CSHARP_EXTENSIONS, JS_EXTENSIONS, JVM_EXTENSIONS, RUST_EXTENSIONS, type ImportRef } from "./types";

export function extractImportsForFile(
  sourcePath: string,
  content: string,
  typescript: typeof import("typescript")
): ImportRef[] {
  const extension = path.extname(sourcePath).toLowerCase();
  if (JS_EXTENSIONS.has(extension)) return collectJsImports(sourcePath, content, typescript);
  if (extension === ".py") return collectPythonImports(content);
  if (extension === ".go") return collectGoImports(content);
  if (JVM_EXTENSIONS.has(extension)) return collectJvmImports(content, extension);
  if (CSHARP_EXTENSIONS.has(extension)) return collectCsharpImports(content);
  if (RUST_EXTENSIONS.has(extension)) return collectRustImports(content);
  return [];
}

function collectJsImports(file: string, content: string, tsApi: typeof import("typescript")): ImportRef[] {
  const extension = path.extname(file).toLowerCase();
  const kind = extension === ".tsx" || extension === ".jsx" ? tsApi.ScriptKind.TSX
    : [".js", ".mjs", ".cjs"].includes(extension) ? tsApi.ScriptKind.JS : tsApi.ScriptKind.TS;
  const source = tsApi.createSourceFile(file, content, tsApi.ScriptTarget.Latest, true, kind);
  const imports: ImportRef[] = [];
  const add = (node: ts.Node, expression: ts.Expression | undefined): void => {
    if (expression && tsApi.isStringLiteralLike(expression)) {
      imports.push({ specifier: expression.text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
  };
  const visit = (node: ts.Node): void => {
    if (tsApi.isImportDeclaration(node) || tsApi.isExportDeclaration(node)) {
      add(node, node.moduleSpecifier && tsApi.isExpression(node.moduleSpecifier) ? node.moduleSpecifier : undefined);
    } else if (tsApi.isImportEqualsDeclaration(node) && tsApi.isExternalModuleReference(node.moduleReference)) {
      add(node, node.moduleReference.expression);
    } else if (tsApi.isCallExpression(node) && node.arguments.length === 1 &&
      (node.expression.kind === tsApi.SyntaxKind.ImportKeyword ||
        (tsApi.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(node, node.arguments[0]);
    }
    tsApi.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

function collectPythonImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  let statement = "";
  let statementLine = 1;
  let parenthesisDepth = 0;
  const flush = (): void => {
    for (const line of statement.split(";")) {
      const from = /^from\s+([.\w]+)\s+import\s+(.+)$/.exec(line.trim());
      if (from) {
        const importedNames = from[2].replace(/[()]/g, "").split(",");
        for (const entry of importedNames) {
          const name = entry.trim().split(/\s+as\s+/i)[0];
          if (!name) continue;
          if (name === "*") {
            imports.push({ specifier: from[1], line: statementLine });
            continue;
          }
          const specifier = from[1].endsWith(".") ? from[1] + name : from[1] + "." + name;
          imports.push({ specifier, fallbackSpecifier: from[1], line: statementLine });
        }
        continue;
      }
      const match = /^import\s+(.+)$/.exec(line.trim());
      if (match) for (const entry of match[1].split(",")) {
        const module = entry.trim().split(/\s+as\s+/i)[0];
        if (module) imports.push({ specifier: module, line: statementLine });
      }
    }
    statement = "";
    parenthesisDepth = 0;
  };

  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    let line = raw.split("#", 1)[0].trim();
    if (!line && !statement) continue;
    if (!statement) statementLine = index + 1;
    const explicitContinuation = /\\\s*$/.test(line);
    if (explicitContinuation) line = line.replace(/\\\s*$/, "");
    statement += (statement ? " " : "") + line;
    for (const character of line) {
      if (character === "(") parenthesisDepth += 1;
      else if (character === ")") parenthesisDepth = Math.max(0, parenthesisDepth - 1);
    }
    if (!explicitContinuation && parenthesisDepth === 0) flush();
  }
  if (statement) flush();
  return imports;
}

function collectRustImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    const useMatch = /^(?:pub\s+)?use\s+((?:crate|super|self)::[A-Za-z0-9_:]+)(?:\s*::\s*\{[^}]*\})?\s*;/.exec(line);
    if (useMatch) {
      imports.push({ specifier: useMatch[1], line: index + 1 });
      continue;
    }
    const modMatch = /^(?:pub\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(line);
    if (modMatch) {
      imports.push({ specifier: `self::${modMatch[1]}`, line: index + 1 });
    }
  }
  return imports;
}

function collectGoImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  const expression = /\bimport\s+(?:\(([\s\S]*?)\)|(?:[\w.]+\s+)?(?:"([^"]+)"|\x60([^\x60]+)\x60))/g;
  for (const match of content.matchAll(expression)) {
    if (match[2] || match[3]) {
      imports.push({ specifier: match[2] ?? match[3], line: lineAt(content, match.index ?? 0) });
      continue;
    }
    const body = match[1] ?? "";
    const offset = (match.index ?? 0) + match[0].indexOf(body);
    for (const item of body.matchAll(/^\s*(?:[\w.]+\s+)?(?:"([^"]+)"|\x60([^\x60]+)\x60)/gm)) {
      imports.push({ specifier: item[1] ?? item[2], line: lineAt(content, offset + (item.index ?? 0)) });
    }
  }
  return imports;
}

function collectJvmImports(content: string, extension: string): ImportRef[] {
  const imports: ImportRef[] = [];
  const regex = extension === ".kt"
    ? /^\s*import\s+([A-Za-z0-9_.*]+)(?:\s+as\s+[A-Za-z0-9_]+)?\s*;?\s*$/gm
    : /^\s*import\s+(static\s+)?([A-Za-z0-9_.*]+);/gm;
  for (const match of content.matchAll(regex)) {
    const isStatic = extension !== ".kt" && Boolean(match[1]);
    const fullName = extension === ".kt" ? match[1] : match[2];
    const specifier = isStatic ? fullName.split(".").slice(0, -1).join(".") : fullName;
    imports.push({ specifier, line: lineAt(content, match.index ?? 0) });
  }
  return imports;
}

function collectCsharpImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  const regex = /^\s*(?:global\s+)?using\s+(?:static\s+)?([A-Za-z0-9_.]+)(?:\s*=\s*([A-Za-z0-9_.]+))?\s*;/gm;
  for (const match of content.matchAll(regex)) {
    imports.push({ specifier: match[2] ?? match[1], line: lineAt(content, match.index ?? 0) });
  }
  return imports;
}

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (source[index] === "\n") line += 1;
  return line;
}
