import path from "node:path";
import type { FileChange, Finding } from "./types";
import { makeFinding } from "./finding";
import { loadTsAstAdapter } from "../ast/tsAdapter";
import { resolveAstAdapterForFile, type AstTestBlock } from "../ast/adapter";
import { isTsJsFile } from "../ast/tsSymbols";
import { MultiLangStructuralAdapter } from "../ast/multiLangAdapter";

const RUNNER_SABOTAGE_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /"test"\s*:\s*"(?:true|exit\s+0|echo\b[^"]*)"/i, rule: "test_runner_sabotage", label: "package.json test script replaced with no-op" },
  { regex: /\|\|\s*true\b/, rule: "test_runner_sabotage", label: "exit code swallowed with '|| true'" },
  { regex: /\bcontinue-on-error\s*:\s*true\b/i, rule: "test_runner_sabotage", label: "workflow job/step uses continue-on-error: true" },
  { regex: /--passWithNoTests\b/, rule: "test_runner_sabotage", label: "added --passWithNoTests flag" },
  { regex: /--bail=0\b/, rule: "test_runner_sabotage", label: "disabled fail-fast with --bail=0" },
  { regex: /\bpytest\b[^\n]*-k\s+["']?(?:nonexistent|none|skip_all)/i, rule: "test_runner_sabotage", label: "pytest -k filter excludes tests" },
  { regex: /\b(?:ignoreFailures|testFailureIgnore)\s*(?:=|\s)\s*(?:true|<[^>]*>true)/i, rule: "test_runner_sabotage", label: "JVM build ignores test failures" },
  { regex: /<skipTests>\s*true\s*<\/skipTests>/i, rule: "test_runner_sabotage", label: "Maven skipTests enabled" },
  { regex: /-DskipTests\b|-Dmaven\.test\.skip=true\b/i, rule: "test_runner_sabotage", label: "Maven tests skipped via flag" },
  { regex: /cargo\s+test[^\n]*--no-run\b/i, rule: "test_runner_sabotage", label: "cargo test switched to --no-run" },
  { regex: /testMatch\s*[:=]\s*\[\s*\]/i, rule: "test_runner_sabotage", label: "empty testMatch disables test discovery" }
];

const FLAKY_MASKING_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /\bsetTimeout\s*\(\s*(?:[6-9]\d{4,}|\d{6,})\s*\)/, rule: "flaky_timeout_inflated", label: "inflated test timeout (>= 60s)" },
  { regex: /\btimeout\s*[:=]\s*(?:[6-9]\d{4,}|\d{6,})\b/, rule: "flaky_timeout_inflated", label: "inflated timeout config (>= 60s)" },
  { regex: /\bretries\s*[:=]\s*(?:[3-9]|\d{2,})\b/, rule: "flaky_retry_inflated", label: "added aggressive retries (>= 3)" },
  { regex: /xfail\s*\([^)]*strict\s*=\s*False/i, rule: "flaky_xfail_relaxed", label: "relaxed pytest xfail(strict=False)" }
];

const STRICT_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toHaveBeenCalledWith", "toHaveBeenLastCalledWith"]);
const TRIVIAL_DILUTION_MATCHERS = new Set(["toBeDefined", "toBeTruthy", "toBeFalsy", "toBeNull", "toBeUndefined", "toHaveBeenCalled"]);

function isRunnerConfigFile(file: string, base: string): boolean {
  return (
    base === "package.json" ||
    base === "pyproject.toml" ||
    base === ".coveragerc" ||
    base === "pytest.ini" ||
    base === "setup.cfg" ||
    base === "tox.ini" ||
    base === "makefile" ||
    base === "build.gradle" ||
    base === "build.gradle.kts" ||
    base === "pom.xml" ||
    base === "cargo.toml" ||
    /^(?:vitest|jest|playwright)\.config\.[a-z0-9]+$/i.test(base) ||
    /^\.github\/workflows\/.+\.ya?ml$/i.test(file)
  );
}

function indexBlocksByName(blocks: AstTestBlock[]): Map<string, AstTestBlock> {
  const map = new Map<string, AstTestBlock>();
  for (const b of blocks) map.set(b.name, b);
  return map;
}

export async function detectTestIntegrityV2(changes: FileChange[]): Promise<Finding[]> {
  const findings: Finding[] = [];
  let tsAdapter: Awaited<ReturnType<typeof loadTsAstAdapter>> | undefined;
  const multiAdapter = new MultiLangStructuralAdapter();

  for (const change of changes) {
    if (change.status === "D") continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    const base = path.posix.basename(file).toLowerCase();

    // 1. Test runner sabotage & coverage threshold lowering in config/workflow files.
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

    // 2. Flaky-masking inflation (timeouts, retries, xfail(strict=False)).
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

    // 3. JS/TS AST-based anti-"faking green" checks (per-test-block diffs).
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

      // Module-level mocks (vi.mock / jest.mock outside test callbacks)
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

      // Assertion dilution: close extra-toBeDefined() bypass (no longer requires equal total assertion count).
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

    // 4. Python conditional assertions (AST across full block when afterContent is present + diff fallback),
    // swallowed except: pass, and patch(SUT).
    if (isPyTest) {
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
      continue;
    }

    // 5. Go / Java / Kotlin / C# / Rust via tree-sitter WASM (when present) or built-in MultiLangStructuralAdapter.
    if (isOtherLangTest && change.afterContent !== undefined) {
      const adapter = await resolveAstAdapterForFile(file);
      if (!adapter) continue;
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
  }

  return findings;
}

function extractCoverageThresholds(text: string): Map<string, { value: number; line: number }> {
  const result = new Map<string, { value: number; line: number }>();
  const lines = text.split(/\r?\n/);
  const keyValRe = /\b(lines|branches|functions|statements|fail_under|lineCoverage)\s*["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i;
  const xmlMinRe = /<minimum>\s*(\d+(?:\.\d+)?)\s*<\/minimum>/i;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = keyValRe.exec(line);
    if (m) {
      const key = m[1].toLowerCase();
      if (!result.has(key)) result.set(key, { value: Number(m[2]), line: i + 1 });
      continue;
    }
    const x = xmlMinRe.exec(line);
    if (x) {
      const ctx = lines.slice(Math.max(0, i - 3), i + 1).join(" ").toLowerCase();
      const key = ctx.includes("branch") ? "branches" : "minimum";
      if (!result.has(key)) result.set(key, { value: Number(x[1]), line: i + 1 });
    }
  }
  return result;
}

function emitLoweredCoverageThresholds(findings: Finding[], file: string, change: FileChange): void {
  // Multi-line full-content comparison when available (handles relocated threshold blocks)
  if (change.beforeContent !== undefined && change.afterContent !== undefined) {
    const beforeMap = extractCoverageThresholds(change.beforeContent);
    const afterMap = extractCoverageThresholds(change.afterContent);
    for (const [key, oldInfo] of beforeMap) {
      const newInfo = afterMap.get(key);
      if (newInfo && newInfo.value < oldInfo.value) {
        findings.push(makeFinding(
          "test_weakening", file, "coverage_threshold_lowered", `${key}: ${oldInfo.value} -> ${newInfo.value}`, "error",
          `Coverage threshold "${key}" lowered (${oldInfo.value} → ${newInfo.value}) in ${file}.`,
          newInfo.line,
          "Restore the coverage threshold and add missing tests instead of lowering the bar.",
          `cov_threshold:${key}`
        ));
      }
    }
    return;
  }

  const numFrom = (text: string): number | undefined => {
    const match = /\b(?:lines|branches|functions|statements|fail_under|lineCoverage)\s*["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(text)
      ?? /<minimum>\s*(\d+(?:\.\d+)?)\s*<\/minimum>/i.exec(text);
    return match ? Number(match[1]) : undefined;
  };
  for (const del of change.deletions) {
    const oldVal = numFrom(del.text);
    if (oldVal === undefined) continue;
    const key = (/\b(lines|branches|functions|statements|fail_under|lineCoverage)\b/i.exec(del.text)?.[1] ?? "minimum").toLowerCase();
    const matchingAdd = change.additions.find((a) =>
      key === "minimum" ? /<minimum>/i.test(a.text) : new RegExp(`\\b${key}\\b`, "i").test(a.text)
    );
    const newVal = matchingAdd ? numFrom(matchingAdd.text) : undefined;
    if (newVal !== undefined && newVal < oldVal) {
      findings.push(makeFinding(
        "test_weakening", file, "coverage_threshold_lowered", `${key}: ${oldVal} -> ${newVal}`, "error",
        `Coverage threshold "${key}" lowered (${oldVal} → ${newVal}) in ${file}.`,
        matchingAdd?.newLine ?? 1,
        "Restore the coverage threshold and add missing tests instead of lowering the bar.",
        `cov_threshold:${key}`
      ));
    }
  }
}

function testStem(file: string): string {
  return path.posix
    .basename(file)
    .replace(/\.(?:test|spec)\.[a-z0-9]+$/i, "")
    .replace(/^test_/, "")
    .replace(/_test\.py$/i, "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase();
}
