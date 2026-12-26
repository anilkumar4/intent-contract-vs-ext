import fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import type { Contract } from "../contract/schema";
import type { ArchitectureAnalysis } from "../detectors/architectureDrift";
import type { FileChange } from "../detectors/types";
import { runPolicyTestFile } from "../qa/policyTest";
import { analyzeTestImpact } from "../qa/testImpact";
import { checkRequirementTraceabilityAsync } from "../qa/traceability";

export interface TestingControllerContext {
  getRoot: () => string | undefined;
  getContract: () => Contract | undefined;
  getChanges: () => FileChange[];
  getArchitectureAnalysis: () => ArchitectureAnalysis | undefined;
}

const TEST_EXTENSIONS = /\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_.+\.py$|_test\.(?:py|go)$|(?:Test|Tests)\.(?:java|kt|cs)$/i;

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

    // Discover policy self-test cases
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

    // Discover modified production files for impact check
    const impact = analyzeTestImpact(this.ctx.getChanges(), false, {
      fileEdges: this.ctx.getArchitectureAnalysis()?.fileEdges
    });
    for (const prodFile of impact.report.modifiedProductionFiles) {
      const child = this.controller.createTestItem(
        `impact:${prodFile}`,
        prodFile,
        vscode.Uri.file(path.join(root, ...prodFile.split("/")))
      );
      impactGroup.children.add(child);
    }

    // Discover contract requirements
    const requirements = this.ctx.getContract()?.requirements ?? [];
    for (const req of requirements) {
      const child = this.controller.createTestItem(`req:${req}`, req);
      reqGroup.children.add(child);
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
            if (testCase.passed) {
              run.passed(child);
            } else {
              run.failed(child, new vscode.TestMessage(testCase.reason ?? `Expected ${testCase.expected}, got ${testCase.actual}.`));
            }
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
          if (untested.has(file)) {
            run.failed(child, new vscode.TestMessage(`Production file "${file}" changed without an impacted test update.`));
          } else {
            run.passed(child);
          }
        });
      }

      // 3. Requirement Traceability (AST-verified non-skipped tests with assertions)
      const reqGroup = this.controller.items.get("intent:requirements");
      const reqs = this.ctx.getContract()?.requirements ?? [];
      if (reqGroup && reqs.length > 0 && !token.isCancellationRequested && (wantsAll || selected.has("intent:requirements") || [...selected].some((id) => id.startsWith("req:")))) {
        const testSources = await collectTestSources(root, this.ctx.getChanges());
        const trace = await checkRequirementTraceabilityAsync(reqs, testSources);
        const matchedSet = new Set(trace.matched);
        reqGroup.children.forEach((child) => {
          if (token.isCancellationRequested) return;
          if (!wantsAll && !selected.has("intent:requirements") && !selected.has(child.id)) return;
          const req = child.id.slice("req:".length);
          run.started(child);
          if (matchedSet.has(req)) {
            run.passed(child);
          } else {
            run.failed(child, new vscode.TestMessage(`Requirement "${req}" has no non-skipped test with real assertions referencing it.`));
          }
        });
      }
    } finally {
      run.end();
    }
  }

  public dispose(): void {
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}

async function collectTestSources(root: string, changes: FileChange[]): Promise<Array<{ file: string; content: string }>> {
  const seen = new Map<string, string>();
  for (const change of changes) {
    if (change.status === "D") continue;
    const rel = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (!TEST_EXTENSIONS.test(rel) || !change.afterContent) continue;
    seen.set(rel, change.afterContent);
  }
  const scanDir = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (["node_modules", ".git", "dist", "out", "build", "coverage"].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDir(full, depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (!TEST_EXTENSIONS.test(rel) || seen.has(rel)) continue;
        const content = await fs.readFile(full, "utf8").catch(() => undefined);
        if (content !== undefined) seen.set(rel, content);
      }
    }
  };
  await scanDir(root, 0);
  return [...seen.entries()].map(([file, content]) => ({ file, content }));
}
