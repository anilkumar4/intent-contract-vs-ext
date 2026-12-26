import { makeFinding } from "../finding";
import type { DiffHunk, DiffHunkLine, FileChange, Finding } from "../types";
import { evidenceAt } from "./files";
import { changedLine, changedToken, findCallOpen, matchesAt, matchingIndex, stripPythonLineComment, tokenize } from "./tokenizer";
import type { Language, Token } from "./types";

export function findDisabledTests(tokens: Token[], language: Language): Array<{ label: string; line: number }> {
  const markers: Array<{ label: string; line: number }> = [];
  if (language === "js") {
    const known = [
      "it.skip", "test.skip", "describe.skip",
      "it.only", "test.only", "describe.only",
      "it.skipIf", "test.skipIf", "describe.skipIf",
      "it.runIf", "test.runIf", "describe.runIf",
      "test.fixme", "it.fixme", "it.failing", "test.failing",
      "xit", "xtest", "xdescribe", "fit", "ftest", "fdescribe",
      "it.todo", "test.todo", "it.concurrent.skip", "test.concurrent.skip"
    ];
    for (let index = 0; index < tokens.length; index += 1) {
      for (const marker of known) {
        const sequence = marker.split(".");
        const values = sequence.flatMap((part, partIndex) => partIndex === 0 ? [part] : [".", part]);
        if (matchesAt(tokens, index, values) && tokens[index].kind === "identifier" && tokens[index + values.length]?.value === "(" && changedToken(tokens, index, index + values.length, "add")) {
          markers.push({ label: marker, line: changedLine(tokens, index, index + values.length, "add") ?? tokens[index].line });
        }
      }
    }
  } else {
    const pythonMarkers = [
      ["@", "pytest", ".", "mark", ".", "skip"],
      ["@", "pytest", ".", "mark", ".", "skipif"],
      ["@", "pytest", ".", "mark", ".", "xfail"],
      ["@", "unittest", ".", "skip"],
      ["@", "unittest", ".", "skipIf"],
      ["pytest", ".", "skip", "("],
      ["marks", "=", "pytest", ".", "mark", ".", "skip"],
      ["marks", "=", "pytest", ".", "mark", ".", "skipif"],
      ["marks", "=", "pytest", ".", "mark", ".", "xfail"]
    ];
    for (let index = 0; index < tokens.length; index += 1) {
      for (const marker of pythonMarkers) {
        if (matchesAt(tokens, index, marker) && changedToken(tokens, index, index + marker.length, "add")) {
          const label = marker.join("");
          markers.push({ label, line: changedLine(tokens, index, index + marker.length, "add") ?? tokens[index].line });
        }
      }
    }
  }
  return markers;
}

export function emitEmptyTestBlocks(findings: Finding[], file: string, change: FileChange, hunk: DiffHunk, language: Language): void {
  const sourceLines = change.afterContent !== undefined
    ? change.afterContent.split(/\r?\n/).map((text, index) => ({ text, line: index + 1, kind: "context" as const }))
    : hunk.lines.filter((line) => line.kind !== "delete").map((line) => ({
      text: line.text,
      line: line.newLine ?? line.oldLine ?? 1,
      kind: line.kind
    }));
  const changedLines = new Set<number>();
  for (const line of hunk.lines) {
    if (line.kind !== "context") {
      const number = line.newLine ?? line.oldLine;
      if (number !== undefined) changedLines.add(number);
    }
  }
  const candidates = language === "js"
    ? findEmptyJavascriptTestBlocks(sourceLines, changedLines)
    : findEmptyPythonTestBlocks(sourceLines, changedLines);
  for (const line of candidates) {
    findings.push(makeFinding(
      "test_weakening", file, "empty_test_block", evidenceAt(hunk, undefined, line), "error",
      "Test block has no assertions and contains only pass or comments",
      line,
      "Restore meaningful assertions in this test block. Do not leave an empty test as a substitute for the removed coverage."
    ));
  }
}

function findEmptyJavascriptTestBlocks(lines: Array<{ text: string; line: number; kind: DiffHunkLine["kind"] }>, changedLines: Set<number>): number[] {
  const tokens = tokenize(lines, "js");
  const findings: number[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].kind !== "identifier" || !["it", "test"].includes(tokens[index].value)) continue;
    const open = findCallOpen(tokens, index + 1);
    if (open < 0) continue;
    const close = matchingIndex(tokens, open, "(", ")");
    if (close < 0) continue;
    let callbackStart = -1;
    for (let cursor = open + 1; cursor < close; cursor += 1) {
      if (tokens[cursor].value === "=>" || tokens[cursor].value === "function") {
        callbackStart = cursor;
        break;
      }
    }
    if (callbackStart < 0) continue;
    let bodyOpen = callbackStart + 1;
    while (bodyOpen < close && tokens[bodyOpen].value !== "{") bodyOpen += 1;
    if (bodyOpen >= close) continue;
    const bodyClose = matchingIndex(tokens, bodyOpen, "{", "}");
    if (bodyClose < 0) continue;
    const body = tokens.slice(bodyOpen + 1, bodyClose);
    if (body.some((token) => ![";"].includes(token.value))) continue;
    const headerLine = tokens[index].line;
    const bodyStartLine = tokens[bodyOpen].line;
    const bodyEndLine = tokens[bodyClose].line;
    if (![...changedLines].some((line) => line >= headerLine && line <= bodyEndLine && line >= bodyStartLine - 1)) continue;
    findings.push(headerLine);
  }
  return [...new Set(findings)];
}

function findEmptyPythonTestBlocks(lines: Array<{ text: string; line: number; kind: DiffHunkLine["kind"] }>, changedLines: Set<number>): number[] {
  const findings: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const header = /^(\s*)def\s+(test_[A-Za-z0-9_]*)\s*\(/.exec(lines[index].text);
    if (!header) continue;
    const indent = header[1].length;
    let end = index + 1;
    const body: string[] = [];
    while (end < lines.length) {
      const raw = lines[end].text;
      const trimmed = stripPythonLineComment(raw).trim();
      if (!trimmed) {
        end += 1;
        continue;
      }
      const lineIndent = /^\s*/.exec(raw)?.[0].length ?? 0;
      if (lineIndent <= indent) break;
      body.push(trimmed);
      end += 1;
    }
    if (body.some((statement) => statement !== "pass")) continue;
    const startLine = lines[index].line;
    const endLine = end > index + 1 ? lines[Math.min(end - 1, lines.length - 1)].line : startLine + 1;
    if (![...changedLines].some((line) => line >= startLine && line <= endLine)) continue;
    findings.push(startLine);
  }
  return [...new Set(findings)];
}
