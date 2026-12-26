import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { loadTsAstAdapter } from "../../src/ast/tsAdapter";
import { tryLoadTreeSitterAdapter, resolveAstAdapterForFile } from "../../src/ast/adapter";
import { MultiLangStructuralAdapter } from "../../src/ast/multiLangAdapter";
import {
  loadTreeSitterWasmAdapter,
  TreeSitterWasmAdapter,
  type TreeSitterNodeLike,
  type TreeSitterRuntimeLike
} from "../../src/ast/treeSitterAdapter";
import { detectTestIntegrityV2 } from "../../src/detectors/testIntegrityV2";
import { detectTestWeakening } from "../../src/detectors/testWeakening";
import { analyzeTestImpact } from "../../src/qa/testImpact";
import { compareTestReports, parseTestReportContent } from "../../src/qa/reportDelta";
import { checkRequirementTraceability } from "../../src/qa/traceability";
import { computeQaIntegritySummary } from "../../src/qa/qaMetrics";
import { runPolicyTestFile } from "../../src/qa/policyTest";
import { runCli } from "../../src/cli/index";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase4-test-"));
  tempDirs.push(root);
  execFileSync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  execFileSync("git", ["-C", root, "config", "user.name", "Test"], { windowsHide: true });
  execFileSync("git", ["-C", root, "config", "user.email", "t@example.invalid"], { windowsHide: true });
  return root;
}

describe("Phase 4 — QA Integrity Suite & AST Upgrade", () => {
  it("extracts symbols, imports, test blocks, async/conditional/try-catch assertions, and mocks via TsAstAdapter", async () => {
    const adapter = await loadTsAstAdapter();
    expect(adapter.supports("src/billing.test.ts")).toBe(true);
    expect(adapter.supports("tests/test_billing.py")).toBe(false);

    const source = `
import { calc } from "./billing";
export const helper = () => 1;
it("checks async and traps", async () => {
  vi.mock("./billing");
  if (true) {
    expect(calc()).toBe(1);
  }
  try {
    expect(calc()).toBe(2);
  } catch {}
  expect(Promise.resolve(1)).resolves.toBe(1);
  await expect(Promise.resolve(2)).resolves.toBe(2);
});
`;
    expect(adapter.extractImports(source, "billing.test.ts").map((i) => i.specifier)).toContain("./billing");
    expect(adapter.extractSymbols(source, "billing.test.ts").find((s) => s.name === "helper")?.exported).toBe(true);
    const blocks = adapter.extractTestBlocks(source, "billing.test.ts");
    expect(blocks).toHaveLength(1);
    expect(blocks[0].mocks).toEqual([{ kind: "module_mock", target: "./billing", line: 5 }]);
    expect(blocks[0].assertions.find((a) => a.inConditional)).toBeDefined();
    expect(blocks[0].assertions.find((a) => a.inTryCatch)).toBeDefined();
    const asyncAssertions = blocks[0].assertions.filter((a) => a.isAsyncChain);
    expect(asyncAssertions.map((a) => a.isAwaitedOrReturned)).toEqual([false, true]);

    // Optional tree-sitter loader degrades cleanly without throwing.
    await expect(tryLoadTreeSitterAdapter()).resolves.toBeUndefined();
  });

  it("detects Anti-Faking-Green v2 patterns (sabotage, thresholds, conditional, try/catch, unawaited, SUT mock, flaky, dilution)", async () => {
    const findings = await detectTestIntegrityV2([
      {
        status: "M",
        file: "package.json",
        binary: false,
        additions: [{ kind: "add", text: '"test": "true"', newLine: 5 }],
        deletions: [{ kind: "delete", text: '"test": "vitest"', oldLine: 5 }]
      },
      {
        status: "M",
        file: "vitest.config.ts",
        binary: false,
        additions: [{ kind: "add", text: "lines: 50", newLine: 10 }],
        deletions: [{ kind: "delete", text: "lines: 80", oldLine: 10 }]
      },
      {
        status: "M",
        file: "src/billing.test.ts",
        binary: false,
        beforeContent: `it("strict", async () => {\n  expect(compute()).toBe(42);\n});\n`,
        afterContent: [
          `vi.mock("./billing");`,
          `it("strict", async () => {`,
          `  if (ready) {`,
          `    expect(compute()).toBeDefined();`,
          `  }`,
          `  try { expect(x).toBe(1); } catch {}`,
          `  expect(fetchAsync()).resolves.toBe(1);`,
          `}, { timeout: 60000, retries: 5 });`
        ].join("\n"),
        additions: [
          { kind: "add", text: `vi.mock("./billing");`, newLine: 1 },
          { kind: "add", text: `  if (ready) {`, newLine: 3 },
          { kind: "add", text: `    expect(compute()).toBeDefined();`, newLine: 4 },
          { kind: "add", text: `  try { expect(x).toBe(1); } catch {}`, newLine: 6 },
          { kind: "add", text: `  expect(fetchAsync()).resolves.toBe(1);`, newLine: 7 },
          { kind: "add", text: `}, { timeout: 60000, retries: 5 });`, newLine: 8 }
        ],
        deletions: [{ kind: "delete", text: `  expect(compute()).toBe(42);`, oldLine: 2 }]
      },
      {
        status: "M",
        file: "tests/test_billing.py",
        binary: false,
        additions: [
          { kind: "add", text: `if cond:`, newLine: 2 },
          { kind: "add", text: `    assert result == 1`, newLine: 3 },
          { kind: "add", text: `except Exception: pass`, newLine: 4 },
          { kind: "add", text: `patch("billing.calculate")`, newLine: 5 }
        ],
        deletions: []
      }
    ]);

    const rules = new Set(findings.map((f) => f.rule));
    expect(rules.has("test_runner_sabotage")).toBe(true);
    expect(rules.has("coverage_threshold_lowered")).toBe(true);
    expect(rules.has("mock_system_under_test")).toBe(true);
    expect(rules.has("conditional_assertion")).toBe(true);
    expect(rules.has("swallowed_assertion_exception")).toBe(true);
    expect(rules.has("unawaited_async_assertion")).toBe(true);
    expect(rules.has("flaky_timeout_inflated")).toBe(true);
    expect(rules.has("flaky_retry_inflated")).toBe(true);

    // Separate assertion dilution check (net equal count, strict -> trivial)
    const dilution = await detectTestIntegrityV2([
      {
        status: "M",
        file: "src/math.test.ts",
        binary: false,
        beforeContent: `it("adds", () => {\n  expect(add(1, 2)).toBe(3);\n});\n`,
        afterContent: `it("adds", () => {\n  expect(add(1, 2)).toBeDefined();\n});\n`,
        additions: [{ kind: "add", text: `  expect(add(1, 2)).toBeDefined();`, newLine: 2 }],
        deletions: [{ kind: "delete", text: `  expect(add(1, 2)).toBe(3);`, oldLine: 2 }]
      }
    ]);
    expect(dilution.map((f) => f.rule)).toContain("assertion_dilution");
  });

  it("scopes expected_value_changed_with_implementation to related/imported production files only", () => {
    const unrelated = detectTestWeakening([
      { status: "M", file: "src/auth/login.ts", binary: false, additions: [{ kind: "add", text: "x", newLine: 1 }], deletions: [] },
      {
        status: "M",
        file: "src/billing/tax.test.ts",
        binary: false,
        afterContent: `import { tax } from "./tax";\nexpect(tax(100)).toBe(9);\n`,
        additions: [{ kind: "add", text: `expect(tax(100)).toBe(9);`, newLine: 2 }],
        deletions: [{ kind: "delete", text: `expect(tax(100)).toBe(8);`, oldLine: 2 }]
      }
    ]);
    expect(unrelated.some((f) => f.rule === "expected_value_changed_with_implementation")).toBe(false);

    const related = detectTestWeakening([
      { status: "M", file: "src/billing/tax.ts", binary: false, additions: [{ kind: "add", text: "x", newLine: 1 }], deletions: [] },
      {
        status: "M",
        file: "src/billing/tax.test.ts",
        binary: false,
        afterContent: `import { tax } from "./tax";\nexpect(tax(100)).toBe(9);\n`,
        additions: [{ kind: "add", text: `expect(tax(100)).toBe(9);`, newLine: 2 }],
        deletions: [{ kind: "delete", text: `expect(tax(100)).toBe(8);`, oldLine: 2 }]
      }
    ]);
    expect(related.some((f) => f.rule === "expected_value_changed_with_implementation")).toBe(true);
  });

  it("runs test impact analysis, report delta gate (LCOV/Cobertura/JUnit/JSON), traceability, and QA metrics", () => {
    const impact = analyzeTestImpact([
      { status: "M", file: "src/payments.ts", binary: false, additions: [], deletions: [] },
      { status: "M", file: "src/tax.ts", binary: false, additions: [], deletions: [] },
      { status: "M", file: "test/tax.test.ts", binary: false, additions: [], deletions: [] }
    ], true);
    expect(impact.report.untestedProductionFiles).toEqual(["src/payments.ts"]);
    expect(impact.findings).toHaveLength(1);

    const lcovBase = parseTestReportContent("TN:\nSF:a.ts\nLF:10\nLH:9\nend_of_record\n", "lcov.info");
    const lcovCurr = parseTestReportContent("TN:\nSF:a.ts\nLF:10\nLH:7\nend_of_record\n", "lcov.info");
    expect(compareTestReports(lcovBase, lcovCurr).passed).toBe(false);

    const cob = parseTestReportContent(`<coverage line-rate="0.85"></coverage>`, "cobertura.xml");
    expect(cob.lineCoveragePct).toBe(85);

    const junitBase = parseTestReportContent(`<testsuites><testsuite tests="10" skipped="0" failures="0"/></testsuites>`, "junit.xml");
    const junitBad = parseTestReportContent(`<testsuites><testsuite tests="10" skipped="2" failures="0"/></testsuites>`, "junit.xml");
    expect(compareTestReports(junitBase, junitBad).passed).toBe(false);

    const jsonBase = parseTestReportContent(JSON.stringify({ numTotalTests: 5, numPassedTests: 5, numPendingTests: 0, numFailedTests: 0 }));
    const jsonCurr = parseTestReportContent(JSON.stringify({ numTotalTests: 4, numPassedTests: 4, numPendingTests: 0, numFailedTests: 0 }));
    expect(compareTestReports(jsonBase, jsonCurr).passed).toBe(false);

    const trace = checkRequirementTraceability(["REQ-1", "REQ-2"], [{ file: "a.test.ts", content: `it("REQ-1 works", () => { expect(calc(2)).toBe(4); })` }]);
    expect(trace.matched).toEqual(["REQ-1"]);
    expect(trace.missing).toEqual(["REQ-2"]);

    const qaSummary = computeQaIntegritySummary([
      {
        status: "M",
        file: "test/tax.test.ts",
        binary: false,
        additions: [{ kind: "add", text: "expect(1).toBe(1);", newLine: 1 }],
        deletions: [
          { kind: "delete", text: "expect(a).toBe(1);", oldLine: 1 },
          { kind: "delete", text: "expect(b).toBe(2);", oldLine: 2 }
        ]
      }
    ], []);
    expect(qaSummary.files[0].assertionDelta).toBe(-1);
  });

  it("runs policy self-testing (.intent/policy.test.yaml) and CLI verify-tests + test-policy", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".intent/policy.yaml"),
      `schema_version: 2\ntier: policy\nname: org\nscope:\n  read_only: ["secrets/**"]\nforbid: [test_weakening]\n`
    );
    await fs.writeFile(
      path.join(root, ".intent/policy.test.yaml"),
      `policy: .intent/policy.yaml
tests:
  - name: blocks read_only edit
    expect: fail
    expect_rule: read_only
    changes:
      - status: M
        file: secrets/prod.env
        additions: ["KEY=hack"]
  - name: allows normal src edit
    expect: pass
    changes:
      - status: M
        file: src/index.ts
        additions: ["export const ok = true;"]
`
    );

    const suite = await runPolicyTestFile(root);
    expect(suite.passed).toBe(true);
    expect(suite.passedCount).toBe(2);

    expect(await runCli(["--workspace", root, "test-policy"])).toBe(0);

    await fs.writeFile(path.join(root, "base.json"), JSON.stringify({ numTotalTests: 10, numPassedTests: 10, numPendingTests: 0, numFailedTests: 0 }));
    await fs.writeFile(path.join(root, "good.json"), JSON.stringify({ numTotalTests: 11, numPassedTests: 11, numPendingTests: 0, numFailedTests: 0 }));
    await fs.writeFile(path.join(root, "bad.json"), JSON.stringify({ numTotalTests: 10, numPassedTests: 9, numPendingTests: 1, numFailedTests: 0 }));
    expect(await runCli(["--workspace", root, "verify-tests", "--baseline", "base.json", "--current", "good.json"])).toBe(0);
    expect(await runCli(["--workspace", root, "verify-tests", "--baseline", "base.json", "--current", "bad.json"])).toBe(1);
  });

  it("provides full Python/Go/Java/Kotlin/C#/Rust parity via MultiLangStructuralAdapter & pluggable TreeSitterWasmAdapter", async () => {
    const multi = new MultiLangStructuralAdapter();
    expect(multi.supports("a.py")).toBe(true);
    expect(multi.supports("a.go")).toBe(true);
    expect(multi.supports("a.java")).toBe(true);
    expect(multi.supports("a.kt")).toBe(true);
    expect(multi.supports("a.cs")).toBe(true);
    expect(multi.supports("a.rs")).toBe(true);
    expect(multi.supports("a.ts")).toBe(false);

    // Go test block extraction + imports + symbols
    const goSrc = `package billing\nimport "testing"\nfunc Calc(x int) int {\n  return x\n}\nfunc TestCalc(t *testing.T) {\n  if true {\n    assert.Equal(t, 1, Calc(1))\n  }\n}\n`;
    expect(multi.extractSymbols(goSrc, "billing_test.go").map((s) => s.name)).toContain("Calc");
    expect(multi.extractImports(goSrc, "billing_test.go").map((i) => i.specifier)).toContain("testing");
    const goBlocks = multi.extractTestBlocks(goSrc, "billing_test.go");
    expect(goBlocks[0].name).toBe("TestCalc");
    expect(goBlocks[0].assertions[0].inConditional).toBe(true);

    // Rust test block with #[ignore]
    const rsSrc = `use crate::math;\npub fn add(a: i32, b: i32) -> i32 {\n  a + b\n}\n#[test]\n#[ignore]\nfn adds_two() {\n  assert_eq!(add(1, 1), 2);\n}\n`;
    expect(multi.extractSymbols(rsSrc, "lib.rs").map((s) => s.name)).toContain("add");
    expect(multi.extractTestBlocks(rsSrc, "lib.rs")[0]).toMatchObject({ name: "adds_two", skipped: true });

    // C# xUnit skipped test
    const csSrc = `using Xunit;\npublic class CalcTests {\n  [Fact(Skip = "later")]\n  public void Adds() {\n    Assert.Equal(2, 1 + 1);\n  }\n}\n`;
    expect(multi.extractTestBlocks(csSrc, "CalcTests.cs")[0]).toMatchObject({ name: "Adds", skipped: true });

    // Kotlin @Test + @Disabled
    const ktSrc = `import org.junit.jupiter.api.Test\nclass CalcTest {\n  @Test\n  fun computes() {\n    assertEquals(4, 2 + 2)\n  }\n}\n`;
    expect(multi.extractTestBlocks(ktSrc, "CalcTest.kt")[0].name).toBe("computes");

    // Multi-lang testWeakening parity (Go assertion loss + downgrade + tolerance + empty block; Rust #[ignore] + downgrade)
    const goFindings = detectTestWeakening([
      {
        status: "M",
        file: "billing/calc_test.go",
        binary: false,
        additions: [
          { kind: "add", text: "assert.NotNil(t, res)", newLine: 3 },
          { kind: "add", text: "assert.InDelta(t, 1.0, res, 0.5)", newLine: 4 }
        ],
        deletions: [
          { kind: "delete", text: "assert.Equal(t, 1.0, res)", oldLine: 3 },
          { kind: "delete", text: "assert.InDelta(t, 1.0, res, 0.01)", oldLine: 4 },
          { kind: "delete", text: "assert.Equal(t, true, ok)", oldLine: 5 }
        ],
        afterContent: "func TestEmpty(t *testing.T) {}\n"
      },
      {
        status: "M",
        file: "src/math.rs",
        binary: false,
        additions: [
          { kind: "add", text: "#[ignore]", newLine: 1 },
          { kind: "add", text: "assert!(x > 0);", newLine: 3 }
        ],
        deletions: [
          { kind: "delete", text: "assert_eq!(x, 1);", oldLine: 3 }
        ]
      }
    ]);
    const goRules = new Set(goFindings.map((f) => f.rule));
    expect(goRules.has("net_assertion_loss")).toBe(true);
    expect(goRules.has("matcher_downgrade")).toBe(true);
    expect(goRules.has("numeric_tolerance_widened")).toBe(true);
    expect(goRules.has("empty_test_block")).toBe(true);
    expect(goRules.has("disabled_test")).toBe(true);

    // Multi-lang testIntegrityV2 (Java conditional & swallowed assertion)
    const javaV2 = await detectTestIntegrityV2([
      {
        status: "A",
        file: "src/test/BillingTest.java",
        binary: false,
        afterContent: `class BillingTest {\n  @Test\n  void checks() {\n    if (ok) {\n      assertEquals(1, 1);\n    }\n    try {\n      assertEquals(2, 2);\n    } catch (Exception e) {}\n  }\n}\n`,
        additions: [
          { kind: "add", text: "      assertEquals(1, 1);", newLine: 5 },
          { kind: "add", text: "      assertEquals(2, 2);", newLine: 8 }
        ],
        deletions: []
      }
    ]);
    const javaRules = new Set(javaV2.map((f) => f.rule));
    expect(javaRules.has("conditional_assertion")).toBe(true);
    expect(javaRules.has("swallowed_assertion_exception")).toBe(true);

    // resolveAstAdapterForFile picks built-in multi-lang adapter cleanly when no WASM grammar pack exists
    const resolved = await resolveAstAdapterForFile("pkg/calc_test.go");
    expect(resolved?.id).toBe("builtin-multilang-structural");

    // TreeSitterWasmAdapter works with an injected runtime loader & local .wasm file
    const root = await makeTempRepo();
    const grammarDir = path.join(root, ".intent", "grammars");
    await fs.mkdir(grammarDir, { recursive: true });
    await fs.writeFile(path.join(grammarDir, "tree-sitter-go.wasm"), "fake-wasm");

    const fakeNode: TreeSitterNodeLike = {
      type: "program",
      text: "func Add() {}",
      startPosition: { row: 0, column: 0 },
      endPosition: { row: 0, column: 13 },
      startIndex: 0,
      endIndex: 13,
      namedChildren: [
        {
          type: "function_declaration",
          text: "func Add() {}",
          startPosition: { row: 0, column: 0 },
          endPosition: { row: 0, column: 13 },
          startIndex: 0,
          endIndex: 13,
          childForFieldName: (name) => name === "name"
            ? { type: "identifier", text: "Add", startPosition: { row: 0, column: 5 }, endPosition: { row: 0, column: 8 }, startIndex: 5, endIndex: 8 }
            : null
        }
      ]
    };
    class FakeTreeSitter {
      public static async init(): Promise<void> {}
      public static Language = { load: async () => ({ ok: true }) };
      public setLanguage(): void {}
      public parse() { return { rootNode: fakeNode }; }
    }
    const wasmAdapter = await loadTreeSitterWasmAdapter({
      repoRoot: root,
      runtimeLoader: async () => FakeTreeSitter as unknown as TreeSitterRuntimeLike
    });
    expect(wasmAdapter).toBeInstanceOf(TreeSitterWasmAdapter);
    expect(wasmAdapter?.loadedLanguages).toEqual(["go"]);
    expect(wasmAdapter?.extractSymbols("func Add() {}", "math.go")[0]).toMatchObject({ name: "Add", exported: true });
  });
});
