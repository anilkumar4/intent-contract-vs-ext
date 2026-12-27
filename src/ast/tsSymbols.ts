import path from "node:path";
import type * as ts from "typescript";
import { loadTypeScriptApi } from "../util/typescriptLoader";

export interface AstSymbolSpan {
  name: string;
  qualifiedName: string;
  kind: "function" | "method" | "class" | "interface" | "type" | "enum" | "variable";
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
}

const TS_JS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);

export function isTsJsFile(file: string): boolean {
  return TS_JS_EXTS.has(path.extname(file).toLowerCase());
}

export async function extractTsSymbols(sourceText: string, file: string): Promise<AstSymbolSpan[]> {
  const tsApi = await loadTypeScriptApi();
  return extractTsSymbolsWithApi(sourceText, file, tsApi);
}

export function extractTsSymbolsWithApi(
  sourceText: string,
  file: string,
  tsApi: typeof import("typescript")
): AstSymbolSpan[] {
  const ext = path.extname(file).toLowerCase();
  const kind = ext === ".tsx" || ext === ".jsx" ? tsApi.ScriptKind.TSX
    : [".js", ".mjs", ".cjs"].includes(ext) ? tsApi.ScriptKind.JS : tsApi.ScriptKind.TS;
  const sf = tsApi.createSourceFile(file, sourceText, tsApi.ScriptTarget.Latest, true, kind);
  const spans: AstSymbolSpan[] = [];

  const record = (
    node: ts.Node,
    name: string,
    qualifiedName: string,
    symbolKind: AstSymbolSpan["kind"]
  ): void => {
    const startOffset = node.getStart(sf);
    const endOffset = node.getEnd();
    const startLine = sf.getLineAndCharacterOfPosition(startOffset).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(endOffset).line + 1;
    spans.push({ name, qualifiedName, kind: symbolKind, startOffset, endOffset, startLine, endLine });
  };

  for (const stmt of sf.statements) {
    if (tsApi.isFunctionDeclaration(stmt) && stmt.name) {
      record(stmt, stmt.name.text, stmt.name.text, "function");
    } else if (tsApi.isClassDeclaration(stmt) && stmt.name) {
      const clsName = stmt.name.text;
      record(stmt, clsName, clsName, "class");
      for (const member of stmt.members) {
        if ((tsApi.isMethodDeclaration(member) || tsApi.isGetAccessorDeclaration(member) || tsApi.isSetAccessorDeclaration(member)) &&
          member.name && tsApi.isIdentifier(member.name)) {
          record(member, member.name.text, `${clsName}.${member.name.text}`, "method");
        }
      }
    } else if (tsApi.isInterfaceDeclaration(stmt)) {
      record(stmt, stmt.name.text, stmt.name.text, "interface");
    } else if (tsApi.isTypeAliasDeclaration(stmt)) {
      record(stmt, stmt.name.text, stmt.name.text, "type");
    } else if (tsApi.isEnumDeclaration(stmt)) {
      record(stmt, stmt.name.text, stmt.name.text, "enum");
    } else if (tsApi.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (tsApi.isIdentifier(decl.name)) {
          const isFn = Boolean(decl.initializer && (tsApi.isArrowFunction(decl.initializer) || tsApi.isFunctionExpression(decl.initializer)));
          const targetNode = stmt.declarationList.declarations.length === 1 ? stmt : decl;
          record(targetNode, decl.name.text, decl.name.text, isFn ? "function" : "variable");
        }
      }
    }
  }
  return spans;
}

export interface RestoreSymbolResult {
  restored: boolean;
  symbolName?: string;
  action?: "replaced" | "removed_added" | "reinserted_deleted";
  content: string;
}

/**
 * Surgically restores a single JS/TS symbol (identified by name or 1-indexed line number)
 * from baselineSource into currentSource using the TypeScript Compiler API AST.
 */
export async function restoreSymbolFromBaseline(
  baselineSource: string,
  currentSource: string,
  file: string,
  selector: string | number
): Promise<RestoreSymbolResult> {
  if (!isTsJsFile(file)) {
    return { restored: false, content: currentSource };
  }
  const tsApi = await loadTypeScriptApi();
  const baselineSymbols = extractTsSymbolsWithApi(baselineSource, file, tsApi);
  const currentSymbols = extractTsSymbolsWithApi(currentSource, file, tsApi);

  const findByName = (list: AstSymbolSpan[], name: string): AstSymbolSpan | undefined =>
    list.find((s) => s.qualifiedName === name) ?? list.find((s) => s.name === name);

  let targetName: string | undefined;
  let currentMatch: AstSymbolSpan | undefined;
  let baselineMatch: AstSymbolSpan | undefined;

  if (typeof selector === "number") {
    // Prefer innermost enclosing span (e.g. method inside class).
    const enclosingCurrent = currentSymbols
      .filter((s) => s.startLine <= selector && s.endLine >= selector)
      .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset))[0];
    if (enclosingCurrent) {
      targetName = enclosingCurrent.qualifiedName;
      currentMatch = enclosingCurrent;
      baselineMatch = findByName(baselineSymbols, targetName);
    } else {
      const enclosingBase = baselineSymbols
        .filter((s) => s.startLine <= selector && s.endLine >= selector)
        .sort((a, b) => (a.endOffset - a.startOffset) - (b.endOffset - b.startOffset))[0];
      if (enclosingBase) {
        targetName = enclosingBase.qualifiedName;
        baselineMatch = enclosingBase;
      }
    }
  } else {
    targetName = selector.includes("::") ? selector.split("::")[1] : selector;
    currentMatch = findByName(currentSymbols, targetName);
    baselineMatch = findByName(baselineSymbols, targetName);
  }

  if (!targetName || (!currentMatch && !baselineMatch)) {
    return { restored: false, content: currentSource };
  }

  // Case 1: Symbol exists in both baseline and current → splice exact AST span.
  if (baselineMatch && currentMatch) {
    const replacement = baselineSource.slice(baselineMatch.startOffset, baselineMatch.endOffset);
    const currentText = currentSource.slice(currentMatch.startOffset, currentMatch.endOffset);
    if (replacement === currentText) {
      return { restored: false, symbolName: targetName, content: currentSource };
    }
    const nextContent =
      currentSource.slice(0, currentMatch.startOffset) +
      replacement +
      currentSource.slice(currentMatch.endOffset);
    return { restored: true, symbolName: targetName, action: "replaced", content: nextContent };
  }

  // Case 2: Newly added symbol not present in baseline → remove its AST node (+ trailing newline if full line).
  if (!baselineMatch && currentMatch) {
    let end = currentMatch.endOffset;
    if (currentSource[end] === "\r" && currentSource[end + 1] === "\n") end += 2;
    else if (currentSource[end] === "\n") end += 1;
    let start = currentMatch.startOffset;
    while (start > 0 && (currentSource[start - 1] === " " || currentSource[start - 1] === "\t")) start -= 1;
    const nextContent = currentSource.slice(0, start) + currentSource.slice(end);
    return { restored: true, symbolName: targetName, action: "removed_added", content: nextContent };
  }

  // Case 3: Deleted top-level symbol present in baseline → reinsert at end of file.
  if (baselineMatch && baselineMatch.kind !== "method") {
    const snippet = baselineSource.slice(baselineMatch.startOffset, baselineMatch.endOffset);
    const sep = currentSource.endsWith("\n") ? "\n" : "\n\n";
    return {
      restored: true,
      symbolName: targetName,
      action: "reinserted_deleted",
      content: `${currentSource}${sep}${snippet}\n`
    };
  }

  return { restored: false, symbolName: targetName, content: currentSource };
}
