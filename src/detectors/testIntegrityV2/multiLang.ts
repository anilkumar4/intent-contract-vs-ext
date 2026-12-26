import { resolveAstAdapterForFile } from "../../ast/adapter";
import type { MultiLangStructuralAdapter } from "../../ast/multiLangAdapter";
import { makeFinding } from "../finding";
import type { FileChange, Finding } from "../types";
import { indexBlocksByName, testStem } from "./patterns";

export function inspectPythonTestChange(
  findings: Finding[],
  file: string,
  change: FileChange,
  multiAdapter: MultiLangStructuralAdapter
): void {
  const addedLines = change.additions.map((a) => ({ text: a.text, line: a.newLine ?? 1 }));
  const changedLines = new Set(addedLines.map((a) => a.line));
  const stem = testStem(file);
  const emittedCondLines = new Set<number>();

  if (change.afterContent !== undefined) {
    const afterBlocks = multiAdapter.extractTestBlocks(change.afterContent, file);
    const beforeBlocks = change.beforeContent !== undefined
      ? multiAdapter.extractTestBlocks(change.beforeContent, file)
      : [];
    const beforeByName = indexBlocksByName(beforeBlocks);
    for (const block of afterBlocks) {
      const prevBlock = beforeByName.get(block.name);
      const prevCondCount = prevBlock ? prevBlock.assertions.filter((a) => a.inConditional).length : 0;
      const currCondCount = block.assertions.filter((a) => a.inConditional).length;
      for (const a of block.assertions) {
        const onLine = change.status === "A" || changedLines.has(a.line);
        if (a.inConditional && onLine && currCondCount > prevCondCount) {
          emittedCondLines.add(a.line);
          findings.push(makeFinding(
            "test_weakening", file, "conditional_assertion", a.rawText, "error",
            `Conditional Python assertion inside "${block.name}" may silently skip at runtime.`,
            a.line,
            "Remove the conditional guard around the assertion or split into separate tests.",
            `py_cond:${a.line}`
          ));
        }
      }
    }
  }

  for (let i = 0; i < addedLines.length; i += 1) {
    const curr = addedLines[i];
    const prev = addedLines[i - 1];
    if (!emittedCondLines.has(curr.line) && prev && /^\s*if\b/.test(prev.text) && /^\s+assert\b/.test(curr.text)) {
      findings.push(makeFinding(
        "test_weakening", file, "conditional_assertion", `${prev.text.trim()}\n${curr.text.trim()}`, "error",
        "Conditional Python assertion inside `if` may silently skip at runtime.",
        curr.line,
        "Remove the conditional guard around the assertion or split into separate tests.",
        `py_cond:${curr.line}`
      ));
    }
    if (/^\s*except\b.*:\s*pass\s*$/.test(curr.text) || (prev && /^\s*except\b.*:\s*$/.test(prev.text) && /^\s+pass\s*$/.test(curr.text))) {
      findings.push(makeFinding(
        "test_weakening", file, "swallowed_assertion_exception", curr.text.trim(), "error",
        "Swallowed exception (`except ...: pass`) in Python test may hide failures.",
        curr.line,
        "Do not swallow exceptions in tests; use pytest.raises(...) to verify expected errors.",
        `py_except_pass:${curr.line}`
      ));
    }
    const patchMatch = /\bpatch(?:\.object)?\s*\(\s*["']([^"']+)["']/.exec(curr.text);
    if (patchMatch && stem && patchMatch[1].toLowerCase().includes(stem)) {
      findings.push(makeFinding(
        "tautological_tests", file, "mock_system_under_test", curr.text.trim(), "error",
        `Mock Escalation: Python test patches the system under test ("${patchMatch[1]}").`,
        curr.line,
        "Patch external collaborators only, not the module under test.",
        `py_sut:${patchMatch[1]}`
      ));
    }
  }
}

export async function inspectOtherLangTestChange(
  findings: Finding[],
  file: string,
  change: FileChange
): Promise<void> {
  if (change.afterContent === undefined) return;
  const adapter = await resolveAstAdapterForFile(file);
  if (!adapter) return;
  const afterBlocks = adapter.extractTestBlocks(change.afterContent, file);
  const beforeBlocks = change.beforeContent !== undefined
    ? adapter.extractTestBlocks(change.beforeContent, file)
    : [];
  const beforeByName = indexBlocksByName(beforeBlocks);
  const changedLines = new Set(change.additions.map((a) => a.newLine).filter((n): n is number => n !== undefined));

  for (const block of afterBlocks) {
    const prevBlock = beforeByName.get(block.name);
    const prevCondCount = prevBlock ? prevBlock.assertions.filter((a) => a.inConditional).length : 0;
    const currCondCount = block.assertions.filter((a) => a.inConditional).length;
    const prevTryCount = prevBlock ? prevBlock.assertions.filter((a) => a.inTryCatch).length : 0;
    const currTryCount = block.assertions.filter((a) => a.inTryCatch).length;

    const blockTouched = change.status === "A" || [...changedLines].some((ln) => ln >= block.startLine && ln <= block.endLine);
    if (blockTouched && block.assertions.length === 0) {
      findings.push(makeFinding(
        "tautological_tests", file, "assertion_free_test", block.name, "error",
        `Assertion-Free Test: "${block.name}" contains no assertion`,
        block.startLine,
        "Add an assertion verifying the behavior under test.",
        `af:${block.name}`
      ));
    }
    for (const a of block.assertions) {
      const onLine = change.status === "A" || changedLines.has(a.line);
      if (a.inConditional && onLine && currCondCount > prevCondCount) {
        findings.push(makeFinding(
          "test_weakening", file, "conditional_assertion", a.rawText, "error",
          `Conditional assertion inside "${block.name}" may silently skip at runtime.`,
          a.line,
          "Remove the conditional wrapper around the assertion.",
          `cond:${a.line}`
        ));
      }
      if (a.inTryCatch && onLine && currTryCount > prevTryCount) {
        findings.push(makeFinding(
          "test_weakening", file, "swallowed_assertion_exception", a.rawText, "error",
          `Assertion inside try/catch in "${block.name}" may swallow failures.`,
          a.line,
          "Remove the try/catch wrapper around the assertion.",
          `trycatch:${a.line}`
        ));
      }
    }
  }
}
