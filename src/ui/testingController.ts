import fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import type { Contract } from "../contract/schema";
import type { ArchitectureAnalysis } from "../detectors/architectureDrift";
import type { FileChange } from "../detectors/types";
import { runPolicyTestFile } from "../qa/policyTest";
import { parseTestReportFile } from "../qa/reportDelta";
import { collectRepoTestSources } from "../qa/repoTestScanner";
import { analyzeTestImpact } from "../qa/testImpact";
import { checkRequirementTraceabilityAsync } from "../qa/traceability";

export interface TestingControllerContext {
  getRoot: () => string | undefined;
  getContract: () => Contract | undefined;
  getChanges: () => FileChange[];
  getArchitectureAnalysis: () => ArchitectureAnalysis | undefined;
}

const COVERAGE_REPORT_CANDIDATES = [
  "coverage/lcov.info",
  "lcov.info",
  "coverage/cobertura-coverage.xml",
  "coverage.xml"
];

export class IntentTestingController implements vscode.Disposable {
  private readonly controller: vscode.TestController | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly ctx: TestingControllerContext) {
    if (typeof vscode.tests?.createTestController !== "function") {
      return;
    }
    this.controller = vscode.tests.createTestController("intent-contract", "Intent Contract");
    this.disposables.push(this.controller);

    this.controller.resolveHandler = async () => {
      await this.refresh();
    };

    const runProfile = this.controller.createRunProfile(
      "Run Intent Checks",
      vscode.TestRunProfileKind.Run,
      async (request, token) => {
        await this.runTests(request, token);
      },
      true
    );
    this.disposables.push(runProfile);
  }

  public async refresh(): Promise<void> {
    if (!this.controller) return;
    const items = this.controller.items;
    items.replace([]);

    const root = this.ctx.getRoot();
    if (!root) return;

    const fixturePath = path.join(root, ".intent", "policy.test.yaml");
    let policyGroup: vscode.TestItem;
    try {
      await fs.access(fixturePath);
      policyGroup = this.controller.createTestItem(
        "intent:policy",
        "Policy Self-Tests (.intent/policy.test.yaml)",
        vscode.Uri.file(fixturePath)
      );
      policyGroup.description = "Ready";
    } catch {
      policyGroup = this.controller.createTestItem("intent:policy", "Policy Self-Tests (.intent/policy.test.yaml)");
      policyGroup.description = "No fixture file";
    }
    const impactGroup = this.controller.createTestItem("intent:impact", "Test Impact (Modified Production Files)");
    const reqGroup = this.controller.createTestItem("intent:requirements", "Requirement Traceability");

    items.add(policyGroup);
    items.add(impactGroup);
    items.add(reqGroup);

    const impact = analyzeTestImpact(this.ctx.getChanges(), false, {
      fileEdges: this.ctx.getArchitectureAnalysis()?.fileEdges
    });
    for (const prodFile of impact.report.modifiedProductionFiles) {
      impactGroup.children.add(
        this.controller.createTestItem(
          `impact:${prodFile}`,
          prodFile,
          vscode.Uri.file(path.join(root, ...prodFile.split("/")))
        )
      );
    }

    for (const req of this.ctx.getContract()?.requirements ?? []) {
      reqGroup.children.add(this.controller.createTestItem(`req:${req}`, req));
    }
  }

  public async runTests(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    if (!this.controller) return;
    const run = this.controller.createTestRun(request);
    try {
      const root = this.ctx.getRoot();
      if (!root) return;

      const selected = new Set<string>();
      if (request.include && request.include.length > 0) {
        for (const item of request.include) selected.add(item.id);
      }
      const wantsAll = selected.size === 0;

      // 1. Policy self-tests
      const policyItem = this.controller.items.get("intent:policy");
      if (policyItem && !token.isCancellationRequested && (wantsAll || selected.has("intent:policy"))) {
        run.started(policyItem);
        try {
          const suite = await runPolicyTestFile(root);
          policyItem.children.replace([]);
          for (const testCase of suite.cases) {
            const child = this.controller.createTestItem(`policy:${testCase.name}`, testCase.name);
            policyItem.children.add(child);
            run.started(child);
            if (testCase.passed) run.passed(child);
            else run.failed(child, new vscode.TestMessage(testCase.reason ?? `Expected ${testCase.expected}, got ${testCase.actual}.`));
          }
          if (suite.passed) run.passed(policyItem);
          else run.failed(policyItem, new vscode.TestMessage(`${suite.failedCount}/${suite.total} policy self-test(s) failed.`));
        } catch (err) {
          const code = typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : "";
          if (code === "ENOENT") run.skipped(policyItem);
          else run.errored(policyItem, new vscode.TestMessage(err instanceof Error ? err.message : String(err)));
        }
      }

      // 2. Test Impact
      const impactGroup = this.controller.items.get("intent:impact");
      if (impactGroup && !token.isCancellationRequested && (wantsAll || selected.has("intent:impact") || [...selected].some((id) => id.startsWith("impact:")))) {
        const impact = analyzeTestImpact(this.ctx.getChanges(), true, {
          fileEdges: this.ctx.getArchitectureAnalysis()?.fileEdges
        });
        const untested = new Set(impact.report.untestedProductionFiles);
        impactGroup.children.forEach((child) => {
          if (token.isCancellationRequested) return;
          if (!wantsAll && !selected.has("intent:impact") && !selected.has(child.id)) return;
          const file = child.id.slice("impact:".length);
          run.started(child);
          if (untested.has(file)) run.failed(child, new vscode.TestMessage(`Production file "${file}" changed without an impacted test update.`));
          else run.passed(child);
        });
      }

      // 3. AST-verified Requirement Traceability
      const reqGroup = this.controller.items.get("intent:requirements");
      const reqs = this.ctx.getContract()?.requirements ?? [];
      if (reqGroup && reqs.length > 0 && !token.isCancellationRequested && (wantsAll || selected.has("intent:requirements") || [...selected].some((id) => id.startsWith("req:")))) {
        const testSources = await collectRepoTestSources(root, this.ctx.getChanges());
        const trace = await checkRequirementTraceabilityAsync(reqs, testSources);
        const matchedSet = new Set(trace.matched);
        reqGroup.children.forEach((child) => {
          if (token.isCancellationRequested) return;
          if (!wantsAll && !selected.has("intent:requirements") && !selected.has(child.id)) return;
          const req = child.id.slice("req:".length);
          run.started(child);
          if (matchedSet.has(req)) run.passed(child);
          else run.failed(child, new vscode.TestMessage(`Requirement "${req}" has no non-skipped test with real assertions referencing it.`));
        });
      }

      // 4. Attach Test Explorer coverage badges when a local LCOV/Cobertura report exists (VS Code >= 1.88).
      await attachCoverageBadges(root, run);
    } finally {
      run.end();
    }
  }

  public dispose(): void {
    while (this.disposables.length > 0) this.disposables.pop()?.dispose();
  }
}

async function attachCoverageBadges(root: string, run: vscode.TestRun): Promise<void> {
  const runWithCov = run as vscode.TestRun & { addCoverage?: (coverage: unknown) => void };
  const api = vscode as unknown as {
    FileCoverage?: new (uri: vscode.Uri, statementCoverage: { covered: number; total: number }, branchCoverage?: { covered: number; total: number }) => unknown;
    TestCoverageCount?: new (covered: number, total: number) => { covered: number; total: number };
  };
  if (typeof runWithCov.addCoverage !== "function" || typeof api.FileCoverage !== "function" || typeof api.TestCoverageCount !== "function") {
    return;
  }
  for (const rel of COVERAGE_REPORT_CANDIDATES) {
    const abs = path.join(root, rel);
    try {
      await fs.access(abs);
      const report = await parseTestReportFile(abs);
      if (!report.files) continue;
      for (const [file, data] of Object.entries(report.files)) {
        const uri = path.isAbsolute(file) ? vscode.Uri.file(file) : vscode.Uri.file(path.join(root, ...file.split("/")));
        const stmts = new api.TestCoverageCount(data.linesHit, Math.max(data.linesFound, data.linesHit));
        const branches = data.branchesFound > 0
          ? new api.TestCoverageCount(data.branchesHit, Math.max(data.branchesFound, data.branchesHit))
          : undefined;
        runWithCov.addCoverage(new api.FileCoverage(uri, stmts, branches));
      }
      return;
    } catch {
      continue;
    }
  }
}
