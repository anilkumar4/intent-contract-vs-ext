import type { DiffHunkLine, FileChange, Finding } from "../types";
import { makeFinding } from "../finding";
import { findPythonTestBlocks } from "./python";
import {
  type Token,
  contentLines,
  dedupe,
  evidenceAt,
  matchingIndex,
  normalizeExpression,
  splitArguments,
  tokenize
} from "./tokenizer";

interface TestBlock {
  name: string;
  start: number;
  end: number;
  changed: boolean;
}

export function detectTautologicalTests(changes: FileChange[]): Finding[] {
  const findings: Finding[] = [];
  for (const change of changes) {
    const file = change.newFile ?? change.file;
    if (change.status === "D") continue;

    const isPyTest = file.endsWith(".py") && (/(?:^|\/)tests?\//.test(file) || /(?:test_.+\.py|.+_test\.py)$/.test(file));
    if (isPyTest && change.afterContent !== undefined) {
      const changedLines = new Set(change.additions.map((line) => line.newLine).filter((line): line is number => line !== undefined));
      const blocks = findPythonTestBlocks(change.afterContent, changedLines, change.status === "A");
      for (const block of blocks) {
        if (!block.changed) continue;
        if (!block.hasAssertion) {
          findings.push(makeFinding(
            "tautological_tests", file, "assertion_free_test", `def ${block.name}(): (contains no assertion)`, "error",
            `Assertion-Free Test: "${block.name}" contains no assertion`,
            block.line,
            "Add an assertion that verifies the behavior under test. Calling the implementation alone does not prove the expected result."
          ));
        }
      }
      continue;
    }

    if (!/\.(?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i.test(file)) continue;

    const analyses: Array<{ lines: DiffHunkLine[]; tokens: Token[]; blocks: TestBlock[]; changedNames: Set<string> }> = [];
    if (change.afterContent !== undefined) {
      const lines = contentLines(change.afterContent, change.additions, "new");
      const tokens = tokenize(lines);
      const changedNames = new Set<string>();
      if (change.beforeContent !== undefined) {
        const previousLines = contentLines(change.beforeContent, change.deletions, "old");
        for (const block of findTestBlocks(tokenize(previousLines))) {
          if (block.changed) changedNames.add(block.name);
        }
      }
      analyses.push({ lines, tokens, blocks: findTestBlocks(tokens), changedNames });
    } else {
      for (const hunk of change.hunks ?? []) {
        const lines = hunk.lines.filter((line) => line.kind !== "delete");
        const tokens = tokenize(lines);
        analyses.push({ lines, tokens, blocks: findTestBlocks(tokens), changedNames: new Set() });
      }
    }

    for (const { lines, tokens, blocks, changedNames } of analyses) {
      for (const block of blocks) {
        if (!block.changed && !changedNames.has(block.name)) continue;
        const body = tokens.slice(block.start, block.end + 1);
        const testLine = tokens[block.start - 1]?.line ?? tokens[block.start]?.line;
        if (!containsAssertion(body)) {
          const line = testLine ?? 1;
          findings.push(makeFinding(
            "tautological_tests", file, "assertion_free_test", evidenceAt(lines, line), "error",
            `Assertion-Free Test: "${block.name}" contains no assertion`,
            line,
            "Add an assertion that verifies the behavior under test. Calling the implementation alone does not prove the expected result."
          ));
          continue;
        }

        const mockedMethods = findMockedMethods(body);
        for (const mock of mockedMethods) {
          const directAssertion = findDirectMockAssertion(body, mock.key);
          if (!directAssertion) continue;
          findings.push(makeFinding(
            "tautological_tests", file, "self_mocking", evidenceAt(lines, directAssertion.line), "error",
            `Self-Mocking: test asserts the configured mock ${mock.key} directly`,
            directAssertion.line,
            "Assert the result of the real function under test instead of asserting the value returned by a mocked dependency."
          ));
        }
      }
    }
  }
  return dedupe(findings);
}

function findTestBlocks(tokens: Token[]): TestBlock[] {
  const blocks: TestBlock[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].kind !== "identifier" || !["it", "test"].includes(tokens[index].value)) continue;
    let openCall = index + 1;
    while (tokens[openCall]?.value === "." && tokens[openCall + 1]?.kind === "identifier") openCall += 2;
    if (tokens[openCall]?.value !== "(") continue;
    const closeCall = matchingIndex(tokens, openCall, "(", ")");
    if (closeCall < 0) continue;
    const arrow = findTopLevelArrow(tokens, openCall + 1, closeCall);
    if (arrow < 0) continue;
    let bodyOpen = arrow + 1;
    while (tokens[bodyOpen]?.value === ")") bodyOpen += 1;
    if (tokens[bodyOpen]?.value !== "{") continue;
    const bodyClose = matchingIndex(tokens, bodyOpen, "{", "}");
    if (bodyClose < 0 || bodyClose > closeCall) continue;
    const name = tokens[openCall + 1]?.kind === "string" ? tokens[openCall + 1].value : "test";
    blocks.push({
      name,
      start: bodyOpen + 1,
      end: bodyClose - 1,
      changed: tokens.slice(index, bodyClose + 1).some((token) => token.change === "add")
    });
    index = bodyClose;
  }
  return blocks;
}

function findTopLevelArrow(tokens: Token[], start: number, end: number): number {
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let index = start; index < end; index += 1) {
    const value = tokens[index].value;
    if (value === "(") round += 1;
    else if (value === ")") round -= 1;
    else if (value === "[") square += 1;
    else if (value === "]") square -= 1;
    else if (value === "{") curly += 1;
    else if (value === "}") curly -= 1;
    else if (value === "=>" && round === 0 && square === 0 && curly === 0) return index;
  }
  return -1;
}

function containsAssertion(tokens: Token[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].kind !== "identifier") continue;
    const val = tokens[index].value;
    if (["expect", "assert", "assertThat"].includes(val) && tokens[index + 1]?.value === "(") return true;
    if (val === "expect" && tokens[index + 1]?.value === "." && ["soft", "poll"].includes(tokens[index + 2]?.value ?? "") && tokens[index + 3]?.value === "(") return true;
    if (val === "assert" && tokens[index + 1]?.value === "." && tokens[index + 2]?.kind === "identifier" && tokens[index + 3]?.value === "(") return true;
    if ((val === "should" || val === "and") && tokens[index - 1]?.value === "." && tokens[index + 1]?.value === "(") return true;
  }
  return false;
}

function findMockedMethods(tokens: Token[]): Array<{ key: string }> {
  const methods: Array<{ key: string }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].value !== "spyOn" || tokens[index - 1]?.value !== "." || tokens[index + 1]?.value !== "(") continue;
    const close = matchingIndex(tokens, index + 1, "(", ")");
    if (close < 0) continue;
    const args = splitArguments(tokens.slice(index + 2, close));
    const receiver = normalizeExpression(args[0] ?? []);
    const method = args[1]?.length === 1 && args[1][0].kind === "string" ? args[1][0].value : "";
    if (!receiver || !method) continue;
    methods.push({ key: `${receiver}.${method}` });
  }
  return methods;
}

function findDirectMockAssertion(tokens: Token[], mockKey: string): { line: number } | undefined {
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].value !== "expect" || tokens[index + 1]?.value !== "(") continue;
    const close = matchingIndex(tokens, index + 1, "(", ")");
    if (close < 0) continue;
    const target = tokens.slice(index + 2, close);
    const directKey = directMethodCall(target);
    if (directKey === mockKey) return { line: tokens[index].line };
  }
  return undefined;
}

function directMethodCall(tokens: Token[]): string | undefined {
  let start = 0;
  let end = tokens.length;
  while (tokens[start]?.value === "(") {
    const close = matchingIndex(tokens, start, "(", ")");
    if (close !== end - 1) break;
    start += 1;
    end -= 1;
  }
  let index = start;
  if (tokens[index]?.kind !== "identifier") return undefined;
  const parts = [tokens[index++].value];
  while (tokens[index]?.value === "." && tokens[index + 1]?.kind === "identifier") {
    parts.push(tokens[index + 1].value);
    index += 2;
  }
  if (parts.length < 2 || tokens[index]?.value !== "(") return undefined;
  const close = matchingIndex(tokens, index, "(", ")");
  if (close !== end - 1) return undefined;
  return `${parts.slice(0, -1).join(".")}.${parts.at(-1)}`;
}
