import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const addedCoverage: unknown[] = [];

interface MockTestItem {
  id: string;
  label: string;
  uri?: unknown;
  description: string;
  children: {
    add: (child: MockTestItem) => void;
    replace: (list: MockTestItem[]) => void;
    forEach: (cb: (child: MockTestItem) => void) => void;
  };
}

vi.mock("vscode", () => {
  class TestMessage {
    constructor(public message: string) {}
  }
  class TestCoverageCount {
    constructor(public covered: number, public total: number) {}
  }
  class FileCoverage {
    constructor(
      public uri: unknown,
      public statementCoverage: TestCoverageCount,
      public branchCoverage?: TestCoverageCount
    ) {}
  }
  const createItem = (id: string, label: string, uri?: unknown): MockTestItem => {
    const childrenMap = new Map<string, MockTestItem>();
    return {
      id,
      label,
      uri,
      description: "",
      children: {
        add: (child: MockTestItem) => { childrenMap.set(child.id, child); },
        replace: (list: MockTestItem[]) => {
          childrenMap.clear();
          for (const item of list) childrenMap.set(item.id, item);
        },
        forEach: (cb: (child: MockTestItem) => void) => {
          for (const child of childrenMap.values()) cb(child);
        }
      }
    };
  };
  const rootItems = new Map<string, MockTestItem>();
  return {
    Uri: {
      file: (fsPath: string) => ({ fsPath, scheme: "file", toString: () => `file://${fsPath}` })
    },
    TestMessage,
    TestCoverageCount,
    FileCoverage,
    TestRunProfileKind: { Run: 1 },
    tests: {
      createTestController: () => ({
        items: {
          add: (item: MockTestItem) => { rootItems.set(item.id, item); },
          get: (id: string) => rootItems.get(id),
          replace: (list: MockTestItem[]) => {
            rootItems.clear();
            for (const item of list) rootItems.set(item.id, item);
          }
        },
        createTestItem: createItem,
        createRunProfile: () => ({ dispose: () => undefined }),
        createTestRun: () => ({
          started: () => undefined,
          passed: () => undefined,
          failed: () => undefined,
          skipped: () => undefined,
          errored: () => undefined,
          end: () => undefined,
          addCoverage: (cov: unknown) => { addedCoverage.push(cov); }
        }),
        dispose: () => undefined
      })
    },
    window: {
      showWarningMessage: () => undefined,
      showInformationMessage: () => undefined,
      showErrorMessage: () => undefined
    }
  };
});

import { collectRepoTestSources } from "../../src/qa/repoTestScanner";
import { buildDashboardPayload } from "../../src/ui/dashboard/payload";
import { renderDashboardShellHtml } from "../../src/ui/dashboard/html";
import { renderVisualBuilderHtml } from "../../src/ui/visualBuilder/html";
import { renderInspectorShellHtml } from "../../src/ui/architectureInspector/html";
import { buildCspMeta } from "../../src/ui/webviewSecurity";
import { IntentTestingController } from "../../src/ui/testingController";
import { buildStrictExternalCsp } from "../../src/ui/webview/shared";
import { DASHBOARD_CLIENT_SCRIPT } from "../../src/ui/dashboard/clientScript";
import { loadTypeScriptApi } from "../../src/util/typescriptLoader";
import { mergeHighRisk } from "../../src/contract/merger/sections";

const tempDirs: string[] = [];

afterEach(async () => {
  addedCoverage.length = 0;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("v2.0.0 alignment gates", () => {
  it("drops unsafe-inline from CSP helper and all 3 webview HTML shells with ARIA landmarks", () => {
    const csp = buildCspMeta("https://file+.vscode-resource.vscode-cdn.net", "nonce123");
    const strict = buildStrictExternalCsp({ cspSource: "https://example.vscode" } as never, "nonce123");
    expect(csp).not.toContain("unsafe-inline");
    expect(strict).not.toContain("unsafe-inline");

    const dashboardHtml = renderDashboardShellHtml("https://example.vscode", "webview.css", {
      isActive: false, contractName: "", contractIntent: "", startedTime: "N/A",
      errorCount: 0, warningCount: 0, scopeCount: 0, testCount: 0, testHint: "",
      depCount: 0, archCount: 0, archHint: "", changeCount: 0, revertableCount: 0,
      trend: [],
      qaSummary: { files: [], untestedProductionFiles: [] },
      coverageMatrix: [],
      activeFindings: []
    });
    expect(dashboardHtml).not.toContain("unsafe-inline");
    expect(dashboardHtml).not.toMatch(/\sstyle="/i);
    expect(dashboardHtml).toContain('role="main"');
    expect(dashboardHtml).toContain('aria-live="polite"');

    const builderHtml = renderVisualBuilderHtml("https://example.vscode", "webview.css", {
      diagrams: [], activeSymbols: ["computeTotal"], detectedFolders: ["src/**"]
    });
    expect(builderHtml).not.toContain("unsafe-inline");
    expect(builderHtml).not.toMatch(/\sstyle="/i);
    expect(builderHtml).toContain('role="main"');
    expect(builderHtml).toContain('aria-live="polite"');

    const inspectorHtml = renderInspectorShellHtml("https://example.vscode", "webview.css", "mermaid.min.js", {
      hasSession: false, hasArchConfig: false, hasForbid: false,
      contractName: "", contractIntent: "", diagramPath: "", mermaidSrc: "", theme: "dark",
      nodes: [], allowedEdges: [], observedEdges: [], staleEdges: [], cycles: [],
      violations: [], frozenViolations: [], resolvedDebtCount: 0, debtBaselinePath: ""
    });
    expect(inspectorHtml).not.toContain("unsafe-inline");
    expect(inspectorHtml).not.toMatch(/\sstyle="/i);
    expect(inspectorHtml).toContain('role="tablist"');
    expect(inspectorHtml).toContain('aria-selected="true"');
  });

  it("scans untouched repository test files for Dashboard Contract Coverage Matrix", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "ic-v2-matrix-"));
    tempDirs.push(repo);
    await fs.mkdir(path.join(repo, "test"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "test", "billing.test.ts"),
      `import { describe, expect, it } from "vitest";\ndescribe("billing", () => {\n  it("@req REQ-42 rounds properly", () => {\n    expect(1).toBe(1);\n  });\n});\n`,
      "utf8"
    );

    const sources = await collectRepoTestSources(repo, []);
    expect(sources.map((s) => s.file)).toContain("test/billing.test.ts");

    const payload = await buildDashboardPayload({
      root: repo,
      session: {
        schemaVersion: 1,
        activeContract: ".intent/task.yaml",
        baselineRef: "refs/intent-contract/baselines/test",
        baselineTreeHash: "abc123",
        headSha: "def456",
        startedAt: new Date().toISOString()
      },
      contract: {
        schema_version: 2,
        name: "billing-fix",
        intent: "Verify untouched requirement tests",
        scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
        forbid: [],
        requirements: ["REQ-42"],
        allow_exceptions: false
      },
      findings: [],
      changes: [],
      waivers: new Map()
    }, []);
    const reqRow = payload.coverageMatrix.find((row) => row.requirements.includes("REQ-42"));
    expect(reqRow?.file).toBe("test/billing.test.ts");
    expect(reqRow?.tests.some((t) => t.startsWith("test/billing.test.ts:"))).toBe(true);
  });

  it("attaches VS Code Test Explorer coverage badges from coverage/lcov.info", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "ic-v2-cov-"));
    tempDirs.push(repo);
    await fs.mkdir(path.join(repo, "coverage"), { recursive: true });
    await fs.writeFile(
      path.join(repo, "coverage", "lcov.info"),
      "TN:\nSF:src/math.ts\nDA:1,1\nDA:2,0\nLF:2\nLH:1\nBRF:2\nBRH:1\nend_of_record\n",
      "utf8"
    );

    const controller = new IntentTestingController({
      getRoot: () => repo,
      getContract: () => undefined,
      getChanges: () => [],
      getArchitectureAnalysis: () => undefined
    });
    await controller.refresh();
    await controller.runTests({ include: [] } as never, { isCancellationRequested: false } as never);
    expect(addedCoverage.length).toBe(1);
    const cov = addedCoverage[0] as { statementCoverage: { covered: number; total: number }; branchCoverage?: { covered: number; total: number } };
    expect(cov.statementCoverage).toEqual({ covered: 1, total: 2 });
    expect(cov.branchCoverage).toEqual({ covered: 1, total: 2 });
    controller.dispose();
  });

  it("keeps package.json keybindings, NLS tokens, and dashboard state persistence aligned", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const pkgRaw = await fs.readFile(path.join(repoRoot, "package.json"), "utf8");
    const pkg = JSON.parse(pkgRaw) as {
      contributes: {
        keybindings?: Array<{ command: string }>;
      };
    };
    const cmdsSrc = await fs.readFile(path.join(repoRoot, "src/extension/commands.ts"), "utf8");
    const registered = new Set([...cmdsSrc.matchAll(/registerCommand\("([^"]+)"/g)].map((m) => m[1]));
    for (const kb of pkg.contributes.keybindings ?? []) {
      expect(registered.has(kb.command)).toBe(true);
    }

    const nls = JSON.parse(await fs.readFile(path.join(repoRoot, "package.nls.json"), "utf8")) as Record<string, string>;
    const nlsTokens = [...pkgRaw.matchAll(/%([^%]+)%/g)].map((m) => m[1]);
    expect(nlsTokens.length).toBeGreaterThan(0);
    for (const token of nlsTokens) {
      expect(token in nls).toBe(true);
    }

    expect(DASHBOARD_CLIENT_SCRIPT).toContain("vscode.getState");
    const setStateIdx = DASHBOARD_CLIENT_SCRIPT.indexOf("vscode.setState");
    expect(setStateIdx).toBeGreaterThan(DASHBOARD_CLIENT_SCRIPT.indexOf("container.replaceChildren(table)"));
  });

  it("routes all dynamic TypeScript Compiler API loads through loadTypeScriptApi() with CJS bundle fallback", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const srcDir = path.join(repoRoot, "src");
    const rawImports: string[] = [];
    async function scan(dir: string): Promise<void> {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await scan(full);
        else if (entry.name.endsWith(".ts")) {
          const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
          if (rel === "src/util/typescriptLoader.ts") continue;
          const content = await fs.readFile(full, "utf8");
          if (/await\s+import\s*\(\s*["']typescript["']\s*\)/.test(content)) rawImports.push(rel);
        }
      }
    }
    await scan(srcDir);
    expect(rawImports).toEqual([]);

    const tsApi = await loadTypeScriptApi();
    expect(typeof tsApi.sys?.fileExists).toBe("function");
    expect(typeof tsApi.createSourceFile).toBe("function");
  });

  it("monotonically preserves high_risk.secrets across policy merges", () => {
    const merged = mergeHighRisk(
      [{ name: "org", tier: "policy", scope: { read_only: [], modify_symbols: [] }, forbid: ["high_risk_files"], high_risk: { packs: ["secrets"], include: [], exclude: [], secrets: true }, allow_exceptions: false }],
      { name: "task", intent: "edit", scope: { modify: ["src/**"], read_only: [], modify_symbols: [] }, forbid: [], allow_exceptions: false }
    );
    expect(merged?.secrets).toBe(true);
    expect(merged?.packs).toEqual(["secrets"]);
  });
});
