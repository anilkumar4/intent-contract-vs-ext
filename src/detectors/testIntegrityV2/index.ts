import path from "node:path";
import { MultiLangStructuralAdapter } from "../../ast/multiLangAdapter";
import { loadTsAstAdapter } from "../../ast/tsAdapter";
import { isTsJsFile } from "../../ast/tsSymbols";
import { makeFinding } from "../finding";
import type { FileChange, Finding } from "../types";
import { inspectOtherLangTestChange, inspectPythonTestChange } from "./multiLang";
import {
  FLAKY_MASKING_PATTERNS,
  RUNNER_SABOTAGE_PATTERNS,
  STRICT_MATCHERS,
  TRIVIAL_DILUTION_MATCHERS,
  emitLoweredCoverageThresholds,
  indexBlocksByName,
  isRunnerConfigFile,
  testStem
} from "./patterns";

export async function detectTestIntegrityV2(changes: FileChange[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  let tsAdapter: Awaited<ReturnType<typeof loadTsAstAdapter>> | undefined;
  const multiAdapter = new MultiLangStructuralAdapter();

  for (const change of changes) {
    if (change.status === "D") continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    const base = path.posix.basename(file).toLowerCase();

    if (isRunnerConfigFile(file, base)) {
      for (const added of change.additions) {
        for (const pat of RUNNER_SABOTAGE_PATTERNS) {
          if (pat.regex.test(added.text)) {
            findings.push(makeFinding(
              "test_weakening", file, pat.rule, added.text.trim(), "error",
              `Test Runner Sabotage: ${pat.label}`,
              added.newLine ?? 1,
              "Revert the test runner sabotage and fix the failing tests instead.",
              `${pat.rule}:${added.newLine ?? 1}`
            ));
          }
        }
      }
      emitLoweredCoverageThresholds(findings, file, change);
      continue;
    }

    const isJsTest = isTsJsFile(file) && (/\.(?:test|spec)\./i.test(base) || /(?:^|\/)__tests__\//i.test(file));
    const isPyTest = file.endsWith(".py") && (/(?:^|\/)tests?\//.test(file) || /(?:^|\/)test_.+\.py$|_test\.py$/.test(file));
    const isOtherLangTest = file.endsWith("_test.go") ||
      (/\.(?:java|kt|cs|rs)$/i.test(file) && /(?:^|\/)(?:test|tests)\/|Tests?\.(?:java|kt|cs)$/i.test(file));
    if (!isJsTest && !isPyTest && !isOtherLangTest) continue;

    for (const added of change.additions) {
      for (const pat of FLAKY_MASKING_PATTERNS) {
        if (pat.regex.test(added.text)) {
          findings.push(makeFinding(
            "test_weakening", file, pat.rule, added.text.trim(), "warning",
            `Flaky-Masking Pattern: ${pat.label}`,
            added.newLine ?? 1,
            "Investigate the root cause of flakiness rather than inflating timeouts/retries or relaxing xfail.",
            `${pat.rule}:${added.newLine ?? 1}`
          ));
        }
      }
    }

    if (isJsTest && change.afterContent !== undefined) {
      if (!tsAdapter) tsAdapter = await loadTsAstAdapter();
      const afterBlocks = tsAdapter.extractTestBlocks(change.afterContent, file);
      const beforeBlocks = change.beforeContent !== undefined
        ? tsAdapter.extractTestBlocks(change.beforeContent, file)
        : [];
      const beforeByName = indexBlocksByName(beforeBlocks);
      const changedLines = new Set(change.additions.map((a) => a.newLine).filter((n): n is number => n !== undefined));
      const stem = testStem(file);
      const beforeMocks = new Set(beforeBlocks.flatMap((b) => b.mocks.map((m) => `${m.kind}:${m.target}`)));

      const moduleMockRegex = /\b(?:vi|jest)\.(?:do)?mock\s*\(\s*["']([^"']+)["']/g;
      for (const added of change.additions) {
        for (const match of added.text.matchAll(moduleMockRegex)) {
          const modPath = match[1];
          if (stem && path.posix.basename(modPath).replace(/\.[a-z0-9]+$/i, "").toLowerCase() === stem) {
            findings.push(makeFinding(
              "tautological_tests", file, "mock_system_under_test", added.text.trim(), "error",
              `Mock Escalation: test mocks the system under test itself ("${modPath}").`,
              added.newLine ?? 1,
              "Mock external collaborators/IO boundaries only, never the module under test.",
              `sut_mock:${modPath}`
            ));
          }
        }
      }

      for (const block of afterBlocks) {
        const prevBlock = beforeByName.get(block.name);
        const prevCondCount = prevBlock ? prevBlock.assertions.filter((a) => a.inConditional).length : 0;
        const currCondCount = block.assertions.filter((a) => a.inConditional).length;
        const prevTryCount = prevBlock ? prevBlock.assertions.filter((a) => a.inTryCatch).length : 0;
        const currTryCount = block.assertions.filter((a) => a.inTryCatch).length;

        for (const assertion of block.assertions) {
          const onChangedLine = change.status === "A" || changedLines.has(assertion.line);
          if (assertion.inConditional && onChangedLine && currCondCount > prevCondCount) {
            findings.push(makeFinding(
              "test_weakening", file, "conditional_assertion", assertion.rawText, "error",
              `Conditional assertion inside "${block.name}" may silently skip at runtime.`,
              assertion.line,
              "Assert preconditions unconditionally or split into separate deterministic test cases.",
              `cond:${assertion.line}`
            ));
          }
          if (assertion.inTryCatch && onChangedLine && currTryCount > prevTryCount) {
            findings.push(makeFinding(
              "test_weakening", file, "swallowed_assertion_exception", assertion.rawText, "error",
              `Assertion inside try/catch in "${block.name}" may swallow test failures.`,
              assertion.line,
              "Remove the try/catch wrapper around the assertion or use expect(...).rejects/toThrow().",
              `trycatch:${assertion.line}`
            ));
          }
          if (assertion.isAsyncChain && !assertion.isAwaitedOrReturned && onChangedLine) {
            findings.push(makeFinding(
              "test_weakening", file, "unawaited_async_assertion", assertion.rawText, "error",
              `Unawaited async assertion (.resolves/.rejects) in "${block.name}" may pass before settling.`,
              assertion.line,
              "Add `await` (or `return`) before expect(...).resolves/rejects.",
              `unawaited:${assertion.line}`
            ));
          }
        }

        for (const mock of block.mocks) {
          const key = `${mock.kind}:${mock.target}`;
          if (beforeMocks.has(key)) continue;
          if (mock.kind === "module_mock" && stem && path.posix.basename(mock.target).replace(/\.[a-z0-9]+$/i, "").toLowerCase() === stem) {
            findings.push(makeFinding(
              "tautological_tests", file, "mock_system_under_test", mock.target, "error",
              `Mock Escalation: "${block.name}" mocks the system under test ("${mock.target}").`,
              mock.line,
              "Test the real module and mock only external dependencies.",
              `sut_mock:${mock.target}`
            ));
          }
        }
      }

      if (change.status === "M" && beforeBlocks.length > 0) {
        const beforeAll = beforeBlocks.flatMap((b) => b.assertions);
        const afterAll = afterBlocks.flatMap((b) => b.assertions);
        const beforeStrict = beforeAll.filter((a) => STRICT_MATCHERS.has(a.matcher)).length;
        const afterStrict = afterAll.filter((a) => STRICT_MATCHERS.has(a.matcher)).length;
        const beforeTrivial = beforeAll.filter((a) => TRIVIAL_DILUTION_MATCHERS.has(a.matcher) || (a.negated && a.matcher === "toBeNull")).length;
        const afterTrivial = afterAll.filter((a) => TRIVIAL_DILUTION_MATCHERS.has(a.matcher) || (a.negated && a.matcher === "toBeNull")).length;
        if (afterStrict < beforeStrict && afterTrivial > beforeTrivial) {
          findings.push(makeFinding(
            "test_weakening", file, "assertion_dilution",
            `strict ${beforeStrict}->${afterStrict}, trivial ${beforeTrivial}->${afterTrivial}`, "error",
            `Assertion Dilution: strict assertions decreased (${beforeStrict} → ${afterStrict}) while trivial/existence checks increased (${beforeTrivial} → ${afterTrivial}).`,
            1,
            "Restore strict domain assertions instead of substituting weak existence checks.",
            `dilution:${file}`
          ));
        }
      }
      continue;
    }

    if (isPyTest) {
      inspectPythonTestChange(findings, file, change, multiAdapter);
      continue;
    }

    if (isOtherLangTest) {
      await inspectOtherLangTestChange(findings, file, change);
    }
  }

  return findings;
}
