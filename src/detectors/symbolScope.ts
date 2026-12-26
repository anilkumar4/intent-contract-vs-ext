import path from "node:path";
import picomatch from "picomatch";
import { makeFinding } from "./finding";
import { matchesPatterns } from "./scope";
import { findSymbols } from "./symbolScope/extract";
import type { Contract, FileChange, Finding } from "./types";

const SUPPORTED_SYMBOL_FILE_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts|cts|py|go|java|kt|cs|rs)$/i;

export function detectSymbolScope(changes: FileChange[], contract: Contract): Finding[] {
  const allowedSymbols = new Set((contract.scope.modify_symbols ?? []).map((name) => name.trim()).filter(Boolean));
  const readOnlySymbols = new Set((contract.scope.read_only_symbols ?? []).map((name) => name.trim()).filter(Boolean));
  if (allowedSymbols.size === 0 && readOnlySymbols.size === 0) return [];
  const findings: Finding[] = [];

  for (const change of changes) {
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (!SUPPORTED_SYMBOL_FILE_RE.test(file)) continue;
    const inModifyScope = matchesPatterns(file, contract.scope.modify);
    if (!inModifyScope && readOnlySymbols.size === 0) continue;

    const touched = new Map<string, { line: number; evidence: string }>();
    if (change.beforeContent !== undefined) {
      collectTouchedSymbols(change.beforeContent, change.deletions, "old", file, touched);
    }
    if (change.afterContent !== undefined) {
      collectTouchedSymbols(change.afterContent, change.additions, "new", file, touched);
    }
    if (change.beforeContent === undefined || change.afterContent === undefined) {
      for (const hunk of change.hunks ?? []) {
        const afterLines = hunk.lines.filter((line) => line.kind !== "delete");
        const beforeLines = hunk.lines.filter((line) => line.kind !== "add");
        if (change.afterContent === undefined) collectHunkSymbols(afterLines, hunk.newStart, "new", file, touched);
        if (change.beforeContent === undefined) collectHunkSymbols(beforeLines, hunk.oldStart, "old", file, touched);
      }
    }

    for (const [name, evidence] of touched) {
      if (readOnlySymbols.size > 0 && isSymbolAllowed(name, file, readOnlySymbols)) {
        findings.push(makeFinding(
          "symbol_scope", file, "read_only_symbol", evidence.evidence, "error",
          `Protected symbol "${name}" is marked read-only by policy (scope.read_only_symbols)`,
          evidence.line,
          `Revert changes to read-only symbol "${name}".`,
          `ro:${name}`
        ));
        continue;
      }
      if (inModifyScope && allowedSymbols.size > 0 && !isSymbolAllowed(name, file, allowedSymbols)) {
        findings.push(makeFinding(
          "symbol_scope", file, "symbol_not_allowed", evidence.evidence, "error",
          `Changed symbol "${name}" is not listed in scope.modify_symbols`,
          evidence.line,
          `Revert changes to ${name} or add it to scope.modify_symbols after obtaining approval to expand the symbol scope.`,
          name
        ));
      }
    }
  }

  return findings;
}

function isSymbolAllowed(symbolName: string, file: string, allowedSymbols: Set<string>): boolean {
  if (allowedSymbols.has(symbolName)) return true;
  const normalizedFile = file.replace(/\\/g, "/");
  const baseName = path.posix.basename(normalizedFile);

  for (const allowed of allowedSymbols) {
    if (allowed.includes("::")) {
      const [allowedPath, allowedSymbol] = allowed.split("::");
      const pathMatches = picomatch.isMatch(normalizedFile, allowedPath, { dot: true }) ||
        normalizedFile.endsWith(allowedPath) ||
        baseName === allowedPath;
      if (pathMatches && (allowedSymbol === symbolName || symbolName.endsWith("." + allowedSymbol))) {
        return true;
      }
    } else if (allowed.includes(".")) {
      if (symbolName === allowed || symbolName.endsWith("." + allowed)) {
        return true;
      }
    }
  }
  return false;
}

function collectTouchedSymbols(
  source: string,
  changedLines: Array<{ text: string; oldLine?: number; newLine?: number }>,
  side: "old" | "new",
  file: string,
  output: Map<string, { line: number; evidence: string }>
): void {
  const ranges = findSymbols(source, file);
  for (const changed of changedLines) {
    const line = side === "old" ? changed.oldLine ?? changed.newLine : changed.newLine ?? changed.oldLine;
    if (line === undefined) continue;
    const owner = ranges
      .filter((range) => range.startLine <= line && range.endLine >= line)
      .sort((left, right) => (left.endLine - left.startLine) - (right.endLine - right.startLine))[0];
    const name = owner ? owner.name : "<top_level>";
    const existing = output.get(name);
    const evidence = `${changed.text}`;
    if (!existing) output.set(name, { line, evidence });
    else if (!existing.evidence.includes(evidence)) existing.evidence += `\n${evidence}`;
  }
}

function collectHunkSymbols(
  lines: Array<{ text: string; oldLine?: number; newLine?: number; kind: "context" | "add" | "delete" }>,
  startLine: number,
  side: "old" | "new",
  file: string,
  output: Map<string, { line: number; evidence: string }>
): void {
  const source = lines.map((line) => line.text).join("\n");
  const ranges = findSymbols(source, file).map((range) => ({
    ...range,
    startLine: range.startLine + startLine - 1,
    endLine: range.endLine + startLine - 1
  }));
  for (const changed of lines.filter((line) => line.kind !== "context")) {
    const line = (side === "old" ? changed.oldLine ?? changed.newLine : changed.newLine ?? changed.oldLine) ?? startLine;
    const owner = ranges
      .filter((range) => range.startLine <= line && range.endLine >= line)
      .sort((left, right) => (left.endLine - left.startLine) - (right.endLine - right.startLine))[0];
    const name = owner ? owner.name : "<top_level>";
    const existing = output.get(name);
    if (!existing) output.set(name, { line, evidence: changed.text });
    else if (!existing.evidence.includes(changed.text)) existing.evidence += `\n${changed.text}`;
  }
}
