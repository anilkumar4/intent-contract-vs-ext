import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const createdTestItems: Array<{ id: string; label: string; children: Map<string, unknown> }> = [];
const mockTestController = {
  items: {
    _map: new Map<string, { id: string; label: string; children: { _map: Map<string, unknown>; add(item: unknown): void; replace(items: unknown[]): void; forEach(cb: (item: unknown) => void): void } }>(),
    replace(arr: unknown[]) {
      this._map.clear();
      for (const item of arr as Array<{ id: string }>) this._map.set(item.id, item as never);
    },
    add(item: { id: string }) {
      this._map.set(item.id, item as never);
    },
    get(id: string) {
      return this._map.get(id);
    }
  },
  resolveHandler: undefined as (() => Promise<void>) | undefined,
  createTestItem(id: string, label: string) {
    const childMap = new Map<string, unknown>();
    const item = {
      id,
      label,
      description: "",
      uri: undefined as unknown,
      children: {
        _map: childMap,
        add(c: { id: string }) { childMap.set(c.id, c); },
        replace(list: Array<{ id: string }>) {
          childMap.clear();
          for (const c of list) childMap.set(c.id, c);
        },
        forEach(cb: (c: unknown) => void) {
          for (const c of childMap.values()) cb(c);
        }
      }
    };
    createdTestItems.push({ id, label, children: childMap });
    return item;
  },
  createRunProfile: vi.fn(() => ({ dispose: vi.fn() })),
  createTestRun: vi.fn(() => ({
    started: vi.fn(),
    passed: vi.fn(),
    failed: vi.fn(),
    skipped: vi.fn(),
    errored: vi.fn(),
    end: vi.fn()
  })),
  dispose: vi.fn()
};

vi.mock("vscode", () => ({
  Uri: { file: (fsPath: string) => ({ fsPath, scheme: "file" }) },
  TestRunProfileKind: { Run: 1 },
  TestMessage: class { constructor(public message: string) {} },
  tests: {
    createTestController: vi.fn(() => mockTestController)
  }
}));

import { invalidateAstAdapterCache, tryLoadTreeSitterAdapter } from "../../src/ast/adapter";
import { MultiLangStructuralAdapter } from "../../src/ast/multiLangAdapter";
import { TreeSitterWasmAdapter, type TreeSitterNodeLike, type TreeSitterRuntimeLike } from "../../src/ast/treeSitterAdapter";
import { loadTsAstAdapter } from "../../src/ast/tsAdapter";
import { detectFindings } from "../../src/detectors";
import { detectTautologicalTests } from "../../src/detectors/tautologicalTests";
import { detectTestIntegrityV2 } from "../../src/detectors/testIntegrityV2";
import { detectTestWeakening } from "../../src/detectors/testWeakening";
import type { Contract } from "../../src/detectors/types";
import { evaluateMutationScoreOnChanges, parseMutationReportContent } from "../../src/qa/mutationScore";
import { runPolicyTestFile } from "../../src/qa/policyTest";
import { evaluateQuarantineLedger, loadQuarantineLedger } from "../../src/qa/quarantine";
import { compareTestReports, computeDiffCoverage, parseTestReportContent } from "../../src/qa/reportDelta";
import { analyzeTestImpact } from "../../src/qa/testImpact";
import { buildContractCoverageMatrix, checkRequirementTraceabilityAsync } from "../../src/qa/traceability";
import { buildHistoryParquetBuffer, buildHistorySqliteBuffer, formatHistoryExport, writeHistoryExport } from "../../src/state/historyExport";
import { installLocalGrammars, resolveBundledTreeSitterWasmPath } from "../../src/ast/treeSitterAdapter";
import { writeSignedReceipt } from "../../src/state/signedReceipt";
import { IntentTestingController } from "../../src/ui/testingController";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  invalidateAstAdapterCache();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempDir(prefix = "intent-p10-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Phase 10 — AST Hardening, QA Superpowers, Testing API & Enterprise Export", () => {
  it("hardens TsAstAdapter for re-exports, default/CJS exports, describe.skip inheritance, test.each, expect.soft, node:assert, sinon/nock/msw, and Promise.all", async () => {
    const tsAdapter = await loadTsAstAdapter();
    const symSrc = `
      function helper() { return 1; }
      const internal = 2;
      export { helper };
      export default function mainFn() { return helper(); }
      module.exports = { internal };
    `;
    const syms = tsAdapter.extractSymbols(symSrc, "src/mod.ts");
    expect(syms.find((s) => s.name === "helper")?.exported).toBe(true);
    expect(syms.find((s) => s.name === "mainFn")?.exported).toBe(true);
    expect(syms.find((s) => s.name === "internal")?.exported).toBe(true);

    const testSrc = `
      describe.skip("skipped suite", () => {
        test.each([1, 2])("case %i", (n) => {
          expect(n).toBe(n);
        });
      });
      it("async and multi-lib", async () => {
        sinon.stub(svc, "call");
        nock("https://api.example.com");
        http.get("https://api.example.com/items", () => {});
        expect.soft(result).toBe(42);
        assert.strictEqual(result, 42);
        await Promise.all([expect(fetchOne()).resolves.toBe(1)]);
      });
    `;
    const blocks = tsAdapter.extractTestBlocks(testSrc, "src/mod.test.ts");
    expect(blocks).toHaveLength(2);
    expect(blocks[0].skipped).toBe(true);
    expect(blocks[0].name).toBe("case %i");
    expect(blocks[1].assertions.some((a) => a.matcher === "toBe" && a.target === "result")).toBe(true);
    expect(blocks[1].assertions.some((a) => a.matcher === "strictEqual")).toBe(true);
    expect(blocks[1].assertions.find((a) => a.isAsyncChain)?.isAwaitedOrReturned).toBe(true);
    expect(blocks[1].mocks.map((m) => m.target)).toEqual(
      expect.arrayContaining(["svc.call", "nock:https://api.example.com", "msw:get:https://api.example.com/items"])
    );
  });

  it("hardens MultiLangStructuralAdapter for Go import strings, URLs, Python #fff/not/pytest.skip, braceless if, and Rust impl qualifiedName", () => {
    const multi = new MultiLangStructuralAdapter();
    const goSrc = `
      package demo
      const doc = "import (\\"fake/pkg\\")"
      import (
        "testing"
      )
      func TestSkipExample(t *testing.T) {
        url := "https://example.com/a//b"
        if url != ""
          assert.Equal(t, "https://example.com/a//b", url)
      }
    `;
    expect(multi.extractImports(goSrc, "demo_test.go").map((i) => i.specifier)).toEqual(["testing"]);
    const goBlocks = multi.extractTestBlocks(goSrc, "demo_test.go");
    expect(goBlocks[0].assertions[0].inConditional).toBe(true);
    expect(goBlocks[0].assertions[0].rawText).toContain("https://example.com");

    const pySrc = `
def test_colors():
    assert color == "#fff"
    assert label == "not ready"

def test_dynamic_skip():
    pytest.skip("reason")
    assert 1 == 1
`;
    const pyBlocks = multi.extractTestBlocks(pySrc, "test_colors.py");
    expect(pyBlocks[0].assertions[0].rawText).toContain("#fff");
    expect(pyBlocks[0].assertions[1].negated).toBe(false);
    expect(pyBlocks[1].skipped).toBe(true);

    const rsSrc = `
pub struct Wallet {}
impl Wallet {
  pub fn balance(&self) -> i32 {
    0
  }
}
`;
    const rsSyms = multi.extractSymbols(rsSrc, "wallet.rs");
    expect(rsSyms.find((s) => s.name === "balance")?.qualifiedName).toBe("Wallet.balance");
  });

  it("fixes TreeSitterWasmAdapter Go type_spec lookup, skip false positives, multiline assertions, mocks, and cache invalidation", async () => {
    const goTree: TreeSitterNodeLike = {
      type: "source_file",
      text: "",
      startPosition: { row: 0, column: 0 },
      endPosition: { row: 10, column: 0 },
      startIndex: 0,
      endIndex: 100,
      namedChildren: [
        {
          type: "type_declaration",
          text: "type Store interface {}",
          startPosition: { row: 0, column: 0 },
          endPosition: { row: 0, column: 22 },
          startIndex: 0,
          endIndex: 22,
          namedChildren: [
            {
              type: "type_spec",
              text: "Store interface {}",
              startPosition: { row: 0, column: 5 },
              endPosition: { row: 0, column: 22 },
              startIndex: 5,
              endIndex: 22,
              childForFieldName: (name) =>
                name === "name"
                  ? { type: "type_identifier", text: "Store", startPosition: { row: 0, column: 5 }, endPosition: { row: 0, column: 10 }, startIndex: 5, endIndex: 10 }
                  : name === "type"
                    ? { type: "interface_type", text: "interface {}", startPosition: { row: 0, column: 11 }, endPosition: { row: 0, column: 22 }, startIndex: 11, endIndex: 22 }
                    : null
            }
          ]
        },
        {
          type: "function_declaration",
          text: `func TestSkipLogic(t *testing.T) {\n  msg := "skip me"\n  assertEqual(\n    t,\n    msg,\n  )\n}`,
          startPosition: { row: 2, column: 0 },
          endPosition: { row: 8, column: 1 },
          startIndex: 24,
          endIndex: 99,
          childForFieldName: (name) =>
            name === "name"
              ? { type: "identifier", text: "TestSkipLogic", startPosition: { row: 2, column: 5 }, endPosition: { row: 2, column: 18 }, startIndex: 29, endIndex: 42 }
              : null,
          namedChildren: [
            {
              type: "call_expression",
              text: "assertEqual(\n    t,\n    msg,\n  )",
              startPosition: { row: 4, column: 2 },
              endPosition: { row: 7, column: 3 },
              startIndex: 60,
              endIndex: 97
            }
          ]
        }
      ]
    };
    const fakeRuntime = class {
      setLanguage() {}
      parse() { return { rootNode: goTree }; }
    } as unknown as TreeSitterRuntimeLike;
    const adapter = new TreeSitterWasmAdapter(fakeRuntime, new Map([["go", {}]]));
    expect(adapter.extractSymbols("type Store interface {}", "store.go")).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "Store", kind: "interface", exported: true })])
    );
    const blocks = adapter.extractTestBlocks("", "store_test.go");
    expect(blocks[0].skipped).toBe(false);
    expect(blocks[0].assertions).toHaveLength(1);
    expect(blocks[0].assertions[0].matcher).toBe("assertEqual");

    const warnings: string[] = [];
    const missingDir = path.join(await makeTempDir("intent-wasm-"), "nonexistent");
    await tryLoadTreeSitterAdapter({ wasmDirs: [missingDir], onWarning: (w) => warnings.push(w) });
    expect(warnings.some((w) => w.includes("No tree-sitter .wasm grammar files found"))).toBe(true);
  });

  it("hardens testIntegrityV2, testWeakening, tautologicalTests, and empty/assertion-free dedup", async () => {
    // 1. __tests__/*.ts + dilution bypass with extra toBeDefined()
    const dilution = await detectTestIntegrityV2([
      {
        status: "M",
        file: "src/__tests__/calc.ts",
        binary: false,
        beforeContent: `it("a", () => { expect(calc(1)).toBe(2); });`,
        afterContent: `it("a", () => { expect(calc(1)).toBeDefined(); expect(result).toBeDefined(); });`,
        additions: [{ kind: "add", text: `it("a", () => { expect(calc(1)).toBeDefined(); expect(result).toBeDefined(); });`, newLine: 1 }],
        deletions: [{ kind: "delete", text: `it("a", () => { expect(calc(1)).toBe(2); });`, oldLine: 1 }]
      }
    ]);
    expect(dilution.some((f) => f.rule === "assertion_dilution")).toBe(true);

    // 2. Workflow sabotage + multi-line coverage threshold
    const sabotage = await detectTestIntegrityV2([
      {
        status: "M",
        file: ".github/workflows/ci.yml",
        binary: false,
        additions: [{ kind: "add", text: "    continue-on-error: true", newLine: 10 }],
        deletions: []
      },
      {
        status: "M",
        file: "vitest.config.ts",
        binary: false,
        beforeContent: "thresholds: {\n  lines: 90\n}",
        afterContent: "thresholds: {\n  lines: 50\n}",
        additions: [{ kind: "add", text: "  lines: 50", newLine: 2 }],
        deletions: [{ kind: "delete", text: "  lines: 90", oldLine: 2 }]
      }
    ]);
    expect(sabotage.some((f) => f.rule === "test_runner_sabotage")).toBe(true);
    expect(sabotage.some((f) => f.rule === "coverage_threshold_lowered")).toBe(true);

    // 3. Trivial assertions (negation honored + self-equality) and Vitest/Playwright skip markers
    const weakened = detectTestWeakening([
      {
        status: "M",
        file: "src/a.test.ts",
        binary: false,
        additions: [
          { kind: "add", text: `test.fixme("wip", () => { expect(x).toBe(x); expect(true).not.toBeFalsy(); });`, newLine: 2 }
        ],
        deletions: []
      }
    ]);
    expect(weakened.some((f) => f.rule === "disabled_test" && f.message.includes("test.fixme"))).toBe(true);
    expect(weakened.filter((f) => f.rule === "trivial_assertion").length).toBeGreaterThanOrEqual(2);

    // 4. Block comment & regex literal skipped in tautologicalTests
    const taut = detectTautologicalTests([
      {
        status: "A",
        file: "src/regex.test.ts",
        binary: false,
        afterContent: `it("no real assert", () => {\n  /* expect(1).toBe(1) */\n  const r = /expect\\(/;\n  return r;\n});`,
        additions: [{ kind: "add", text: "x", newLine: 1 }],
        deletions: []
      }
    ]);
    expect(taut.some((f) => f.rule === "assertion_free_test")).toBe(true);

    // 5. Deduplicate empty_test_block vs assertion_free_test in detectFindings
    const contract: Contract = {
      name: "qa",
      intent: "QA",
      scope: { modify: ["**"], read_only: [] },
      forbid: ["test_weakening"],
      allow_exceptions: false
    };
    const combined = detectFindings({
      changes: [
        {
          status: "A",
          file: "src/empty.test.ts",
          binary: false,
          afterContent: `it("empty", () => {});`,
          additions: [{ kind: "add", text: `it("empty", () => {});`, newLine: 1 }],
          deletions: []
        }
      ]
    }, contract);
    expect(combined.filter((f) => f.rule === "empty_test_block")).toHaveLength(1);
    expect(combined.filter((f) => f.rule === "assertion_free_test")).toHaveLength(0);
  });

  it("supports real diff-coverage, nested JUnit dedup, fail-closed minCoveragePct, reverse-import testImpact, mutationScore, quarantine, and AST traceability", async () => {
    // 1. LCOV DA:, BRF/BRH, FNF/FNH & diff coverage
    const lcov = parseTestReportContent(
      "TN:\nSF:src/billing.ts\nDA:1,2\nDA:2,0\nFNF:2\nFNH:1\nBRF:4\nBRH:3\nLF:2\nLH:1\nend_of_record\n",
      "lcov.info"
    );
    expect(lcov.branchCoveragePct).toBe(75);
    expect(lcov.functionCoveragePct).toBe(50);
    const diffCov = computeDiffCoverage(lcov, [
      { status: "M", file: "src/billing.ts", binary: false, additions: [{ kind: "add", text: "a", newLine: 1 }, { kind: "add", text: "b", newLine: 2 }], deletions: [] }
    ], 80);
    expect(diffCov.passed).toBe(false);
    expect(diffCov.diffCoveragePct).toBe(50);
    expect(diffCov.uncoveredByFile["src/billing.ts"]).toEqual([2]);

    // 2. Nested JUnit testsuite dedup & fail-closed minCoveragePct & format mismatch
    const junit = parseTestReportContent(
      `<testsuites><testsuite tests="10" skipped="1" failures="0"><testsuite tests="6" skipped="1" failures="0"/><testsuite tests="4" skipped="0" failures="0"/></testsuite></testsuites>`,
      "junit.xml"
    );
    expect(junit.totalTests).toBe(10);
    expect(compareTestReports(junit, junit, 80).passed).toBe(false);
    expect(compareTestReports(lcov, junit).passed).toBe(false);
    expect(() => parseTestReportContent("{}")).toThrow(/Invalid Vitest\/Jest JSON/);

    // 3. Reverse-import test impact with test_impact detector ID
    const impact = analyzeTestImpact([
      { status: "M", file: "src/core/calc.ts", binary: false, additions: [], deletions: [] },
      { status: "M", file: "src/app/service.ts", binary: false, additions: [], deletions: [] },
      { status: "M", file: "test/service.spec.ts", binary: false, additions: [], deletions: [] }
    ], true, {
      fileEdges: [
        { sourceFile: "src/app/service.ts", targetFile: "src/core/calc.ts", line: 1, specifier: "../core/calc" },
        { sourceFile: "test/service.spec.ts", targetFile: "src/app/service.ts", line: 1, specifier: "../src/app/service" }
      ]
    });
    expect(impact.report.untestedProductionFiles).toEqual([]);
    const missedImpact = analyzeTestImpact([
      { status: "M", file: "src/core/calc.ts", binary: false, additions: [], deletions: [] }
    ], true);
    expect(missedImpact.findings[0].detector).toBe("test_impact");

    // 4. Mutation score (Stryker JSON)
    const mutReport = parseMutationReportContent(JSON.stringify({
      files: {
        "src/core/calc.ts": {
          mutants: [
            { status: "Killed", mutatorName: "ArithmeticOperator", location: { start: { line: 4 } } },
            { status: "Survived", mutatorName: "ConditionalExpression", location: { start: { line: 5 } } }
          ]
        }
      }
    }));
    const mutEval = evaluateMutationScoreOnChanges(mutReport, [
      { status: "M", file: "src/core/calc.ts", binary: false, additions: [{ kind: "add", text: "if (a)", newLine: 5 }], deletions: [] }
    ], 80);
    expect(mutEval.passed).toBe(false);
    expect(mutEval.findings[0].rule).toBe("weak_mutation_score");

    // 5. Quarantine ledger expiry
    const qDir = await makeTempDir("intent-q-");
    await fs.mkdir(path.join(qDir, ".intent"), { recursive: true });
    await fs.writeFile(
      path.join(qDir, ".intent", "quarantine.yaml"),
      `quarantine:\n  - test_id: "billing::flaky"\n    owner: "@qa"\n    ticket: "JIRA-101"\n    expires_at: "2020-01-01T00:00:00Z"\n  - test_id: "auth::active"\n    owner: "@auth"\n    ticket: "JIRA-202"\n    expires_at: "2099-01-01T00:00:00Z"\n`
    );
    const qEval = evaluateQuarantineLedger(await loadQuarantineLedger(qDir), Date.parse("2026-01-01T00:00:00Z"));
    expect(qEval.active).toHaveLength(1);
    expect(qEval.expired).toHaveLength(1);
    expect(qEval.findings[0].rule).toBe("quarantine_expired");

    // 6. AST-verified requirement traceability rejects skipped and assertion-free tests
    const trace = await checkRequirementTraceabilityAsync(
      ["REQ-REAL", "REQ-EMPTY", "REQ-SKIP"],
      [{
        file: "src/req.test.ts",
        content: `
          // @req REQ-REAL
          it("handles billing", () => { expect(total(2)).toBe(4); });
          it("REQ-EMPTY placeholder", () => {});
          it.skip("REQ-SKIP deferred", () => { expect(total(2)).toBe(4); });
        `
      }]
    );
    expect(trace.matched).toEqual(["REQ-REAL"]);
    expect(trace.missing).toEqual(["REQ-EMPTY", "REQ-SKIP"]);

    const matrix = buildContractCoverageMatrix({
      changes: [{ status: "M", file: "src/req.test.ts", binary: false, additions: [], deletions: [] }],
      findings: [],
      waivers: new Map(),
      traceDetails: trace.details
    });
    expect(matrix[0].requirements).toEqual(["REQ-REAL"]);
  });

  it("enforces policyTest containment/warning parity, registers IntentTestingController, exports history JSON/CSV/SQL, and verifies SHA-bound attestation", async () => {
    const repo = await makeTempDir("intent-p10-policy-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".intent", "policy.yaml"),
      `schema_version: 2\ntier: policy\nname: p\nscope:\n  modify: ["src/**"]\nforbid: [test_weakening]\n`
    );
    await fs.writeFile(
      path.join(repo, ".intent", "policy.test.yaml"),
      `policy: .intent/policy.yaml\ntests:\n  - name: warning test\n    expect: pass\n    expect_rule: outside_modify\n    expect_severity: warning\n    changes:\n      - status: M\n        file: docs/readme.md\n        additions: ["hi"]\n`
    );
    const suite = await runPolicyTestFile(repo);
    expect(suite.passed).toBe(true);
    await expect(runPolicyTestFile(repo, "../escape.yaml")).rejects.toThrow(/escapes repository root/);

    // Testing controller discovery
    const tc = new IntentTestingController({
      getRoot: () => repo,
      getContract: () => ({ name: "p", intent: "i", scope: { modify: ["src/**"], read_only: [], modify_symbols: [] }, forbid: [], allow_exceptions: false, requirements: ["REQ-1"] }),
      getChanges: () => [{ status: "M", file: "src/app.ts", binary: false, additions: [], deletions: [] }],
      getArchitectureAnalysis: () => undefined
    });
    await tc.refresh();
    expect(mockTestController.items.get("intent:policy")).toBeDefined();
    expect(mockTestController.items.get("intent:impact")).toBeDefined();
    expect(mockTestController.items.get("intent:requirements")).toBeDefined();
    tc.dispose();

    // History exports (JSON, CSV, SQL)
    const sample = [{ timestamp: "2026-01-01T00:00:00Z", contractName: "feat, \"v2\"", errorCount: 1, warningCount: 2, waiverCount: 0, archViolationCount: 0, frozenDebtCount: 0, totalMs: 42 }];
    expect(JSON.parse(formatHistoryExport(sample, "json")).summary.count).toBe(1);
    expect(formatHistoryExport(sample, "csv")).toContain(`"feat, ""v2"""`);
    const sql = formatHistoryExport(sample, "sql");
    expect(sql).toContain("CREATE TABLE IF NOT EXISTS intent_drift_history");

    // Real binary SQLite 3 export (pure-WASM sql.js)
    const sqliteBytes = await buildHistorySqliteBuffer(sample);
    expect(Buffer.from(sqliteBytes.subarray(0, 16)).toString("ascii")).toBe("SQLite format 3\0");
    const sqlitePath = path.join(repo, "drift.sqlite");
    await writeHistoryExport(sample, "sqlite", sqlitePath);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(sqlitePath);
    try {
      const rows = db.prepare("SELECT contract_name, error_count, warning_count, total_ms FROM intent_drift_history").all() as Array<{
        contract_name: string;
        error_count: number;
        warning_count: number;
        total_ms: number;
      }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ contract_name: "feat, \"v2\"", error_count: 1, warning_count: 2, total_ms: 42 });
    } finally {
      db.close();
    }

    // Real binary Apache Parquet export (pure-JS hyparquet-writer)
    const parquetBytes = buildHistoryParquetBuffer(sample);
    expect(Buffer.from(parquetBytes.subarray(0, 4)).toString("ascii")).toBe("PAR1");
    expect(Buffer.from(parquetBytes.subarray(-4)).toString("ascii")).toBe("PAR1");
    const parquetEmpty = buildHistoryParquetBuffer([]);
    expect(Buffer.from(parquetEmpty.subarray(0, 4)).toString("ascii")).toBe("PAR1");
    const hyparquet = await import("hyparquet");
    const parquetArrayBuf = parquetBytes.buffer.slice(parquetBytes.byteOffset, parquetBytes.byteOffset + parquetBytes.byteLength) as ArrayBuffer;
    const pqRows = await hyparquet.parquetReadObjects({ file: parquetArrayBuf });
    expect(pqRows).toHaveLength(1);
    expect(pqRows[0]).toMatchObject({ contract_name: "feat, \"v2\"", error_count: 1, warning_count: 2, total_ms: 42 });

    // Bundled web-tree-sitter WASM runtime + offline local grammar installer
    const bundledWasm = await resolveBundledTreeSitterWasmPath();
    expect(bundledWasm).toBeTruthy();
    const fakeGrammarSrc = path.join(repo, "grammar-src");
    await fs.mkdir(fakeGrammarSrc, { recursive: true });
    await fs.writeFile(path.join(fakeGrammarSrc, "tree-sitter-go.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
    const installed = await installLocalGrammars(repo, fakeGrammarSrc);
    expect(installed.installed).toEqual(["go"]);
    expect(installed.missing).toContain("python");

    // CLI grammars status & history --export sqlite/parquet via bundled dist/cli.js
    await execFileAsync("git", ["init"], { cwd: repo });
    await fs.writeFile(path.join(repo, ".intent", "history.jsonl"), JSON.stringify(sample[0]) + "\n", "utf8");
    const cliPath = path.resolve(__dirname, "../../dist/cli.js");
    const { stdout: gOut } = await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "grammars", "status", "--format", "json"]);
    const gStatus = JSON.parse(gOut) as { runtimeBundled: boolean; discovered: Record<string, string> };
    expect(gStatus.runtimeBundled).toBe(true);
    expect(gStatus.discovered.go).toContain("tree-sitter-go.wasm");
    const cliSqlite = path.join(repo, "cli-drift.sqlite");
    const cliParquet = path.join(repo, "cli-drift.parquet");
    await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "history", "--export", "sqlite", "--output", cliSqlite]);
    await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "history", "--export", "parquet", "--output", cliParquet]);
    expect((await fs.readFile(cliSqlite)).subarray(0, 16).toString("ascii")).toBe("SQLite format 3\0");
    expect((await fs.readFile(cliParquet)).subarray(0, 4).toString("ascii")).toBe("PAR1");

    // Attestation script verifies Ed25519 signature & commit SHA binding
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const privPath = path.join(repo, "priv.pem");
    const pubPath = path.join(repo, "pub.pem");
    const mdPath = path.join(repo, "report.md");
    await fs.writeFile(privPath, privateKey.export({ type: "pkcs8", format: "pem" }));
    await fs.writeFile(pubPath, publicKey.export({ type: "spki", format: "pem" }));
    await fs.writeFile(mdPath, "# Report\n");
    const receiptPath = await writeSignedReceipt(mdPath, {
      schemaVersion: 2,
      generatedAt: "2026-01-01T00:00:00Z",
      contractName: "p",
      policyTreeHash: "abc",
      baselineTreeHash: "def",
      currentTreeHash: "ghi",
      headSha: "deadbeef1234",
      errorCount: 0,
      warningCount: 0,
      waiverCount: 0,
      passed: true
    }, privPath);
    const scriptPath = path.resolve(__dirname, "../../scripts/attest-receipt.mjs");
    const { stdout } = await execFileAsync(process.execPath, [scriptPath, "--receipt", receiptPath, "--public-key", pubPath, "--expected-sha", "deadbeef1234"]);
    expect(JSON.parse(stdout).conclusion).toBe("success");
    await expect(execFileAsync(process.execPath, [scriptPath, "--receipt", receiptPath, "--public-key", pubPath, "--expected-sha", "wrongsha"])).rejects.toThrow();
  });
});
