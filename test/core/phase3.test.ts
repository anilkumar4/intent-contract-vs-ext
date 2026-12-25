import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => {
  class MockEventEmitter {
    public event = vi.fn();
    public fire = vi.fn();
    public dispose = vi.fn();
  }
  class MockTreeItem {
    public description?: string;
    public tooltip?: string;
    public contextValue?: string;
    public iconPath?: unknown;
    public command?: unknown;
    constructor(public label: string, public collapsibleState?: number) {}
  }
  class MockThemeIcon {
    constructor(public id: string) {}
  }
  class MockThemeColor {
    constructor(public id: string) {}
  }
  class MockRange {
    constructor(public startLine: number, public startChar: number, public endLine: number, public endChar: number) {}
  }
  const panels: Array<{ webview: { html: string; cspSource: string; onDidReceiveMessage: () => void; postMessage: () => Promise<boolean> } }> = [];
  return {
    EventEmitter: MockEventEmitter,
    TreeItem: MockTreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    ThemeIcon: MockThemeIcon,
    ThemeColor: MockThemeColor,
    Range: MockRange,
    OverviewRulerLane: { Left: 1, Right: 4 },
    ViewColumn: { One: 1, Beside: 2 },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      createTextEditorDecorationType: (opts: unknown) => ({ opts, dispose: vi.fn() }),
      createWebviewPanel: () => {
        const panel = {
          webview: {
            html: "",
            cspSource: "vscode-webview://local",
            onDidReceiveMessage: vi.fn(),
            postMessage: vi.fn(async () => true)
          },
          onDidDispose: vi.fn(),
          reveal: vi.fn(),
          dispose: vi.fn()
        };
        panels.push(panel);
        return panel;
      },
      __panels: panels
    },
    workspace: { workspaceFolders: [] },
    Uri: { file: (fsPath: string) => ({ scheme: "file", fsPath }) }
  };
});

import * as vscode from "vscode";
import { revertHunkToBaseline } from "../../src/git/revert";
import { saveCheckpoint, listCheckpoints, rollbackToCheckpoint, deleteCheckpoint } from "../../src/git/checkpoints";
import { diffTrees } from "../../src/git/diff";
import { createWorkingTreeSnapshot } from "../../src/git/snapshot";
import { IntentFileDecorationProvider } from "../../src/ui/fileDecorations";
import { IntentGutterDecorator } from "../../src/ui/gutterDecorations";
import { VisualContractBuilderPanel } from "../../src/ui/visualBuilder";
import { extractTsSymbols, restoreSymbolFromBaseline } from "../../src/ast/tsSymbols";
import { FindingsTreeProvider, personaForFinding } from "../../src/ui/treeView";
import { CONTRACT_PRESETS, calculateScopeImpact, suggestAutoScope } from "../../src/ui/presets";
import { generatePrContractSummary } from "../../src/state/prSummary";
import { addWaiver, extendWaiverTtl, readWaivers, revokeWaiver, writePrWaiver } from "../../src/state/waivers";
import { checkPathAgainstActivePolicy, startIntentContract, stopIntentContract } from "../../src/runtime/contracts";
import { configureAgentIntegrations, installPreEditAdvisoryHook } from "../../src/config/agentConfig";
import { runCli } from "../../src/cli/index";
import { makeFinding } from "../../src/detectors/finding";
import type { Contract } from "../../src/contract/schema";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase3-test-"));
  tempDirs.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Intent Contract Test"]);
  git(root, ["config", "user.email", "intent-test@example.invalid"]);
  return root;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
}

describe("Phase 3 — Developer Cockpit & Native VS Code Experience", () => {
  it("surgically reverts a single diff hunk while preserving edits in other hunks", async () => {
    const root = await makeTempRepo();
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    const file = path.join(root, "app.txt");
    await fs.writeFile(file, lines.join("\n") + "\n", "utf8");
    git(root, ["add", "app.txt"]);
    git(root, ["commit", "-m", "init"]);
    const baseTree = git(root, ["rev-parse", "HEAD^{tree}"]).trim();

    const edited = [...lines];
    edited[1] = "line 2 CHANGED_TOP";
    edited[27] = "line 28 CHANGED_BOTTOM";
    await fs.writeFile(file, edited.join("\n") + "\n", "utf8");
    const currTree = await createWorkingTreeSnapshot(root, [], { mode: "strict" });
    const diff = await diffTrees(root, baseTree, currTree);
    const change = diff.changes.find((c) => c.file === "app.txt")!;

    const reverted = await revertHunkToBaseline(root, baseTree, change, 2);
    expect(reverted).toBe(true);
    const after = await fs.readFile(file, "utf8");
    expect(after).toContain("line 2\n");
    expect(after).not.toContain("CHANGED_TOP");
    expect(after).toContain("CHANGED_BOTTOM");
  });

  it("badges files with RO!, OUT, RO, HR, and MOD via FileDecorationProvider", () => {
    const provider = new IntentFileDecorationProvider();
    const contract: Contract = {
      name: "demo",
      intent: "demo",
      scope: { modify: ["src/**"], read_only: ["config/**"], modify_symbols: [] },
      forbid: ["high_risk_files"],
      allow_exceptions: false
    };
    provider.update({
      root: "/repo",
      contract,
      findings: [
        makeFinding("scope", "README.md", "outside_modify", "e", "warning", "Outside", 1, "fix", "README.md"),
        makeFinding("scope", "config/prod.json", "read_only", "e", "error", "RO", 1, "fix", "config/prod.json")
      ]
    });

    expect(provider.provideFileDecoration(vscode.Uri.file("/repo/config/prod.json"))?.badge).toBe("RO!");
    expect(provider.provideFileDecoration(vscode.Uri.file("/repo/README.md"))?.badge).toBe("OUT");
    expect(provider.provideFileDecoration(vscode.Uri.file("/repo/config/dev.json"))?.badge).toBe("RO");
    expect(provider.provideFileDecoration(vscode.Uri.file("/repo/.github/workflows/ci.yml"))?.badge).toBe("HR");
    expect(provider.provideFileDecoration(vscode.Uri.file("/repo/src/index.ts"))?.badge).toBe("MOD");
  });

  it("groups and filters findings by file, severity, detector, and persona", () => {
    const provider = new FindingsTreeProvider();
    const arch = makeFinding("architecture_drift", "src/a.ts", "unlisted_edge", "e", "error", "Drift", 1, "fix", "a");
    const qa = makeFinding("test_weakening", "test/a.test.ts", "net_assertion_loss", "e", "error", "Weak test", 1, "fix", "b");
    const dev = makeFinding("scope", "README.md", "outside_modify", "e", "warning", "Outside", 1, "fix", "c");
    expect(personaForFinding(arch)).toBe("Architect");
    expect(personaForFinding(qa)).toBe("QA / Tester");
    expect(personaForFinding(dev)).toBe("Developer");

    provider.setState(true, [arch, qa, dev], new Map());
    provider.setGroupMode("persona");
    expect(provider.getChildren().map((n) => ("label" in n ? n.label : ""))).toEqual(["Architect", "Developer", "QA / Tester"]);

    provider.setGroupMode("severity");
    expect(provider.getChildren().map((n) => ("label" in n ? n.label : ""))).toEqual(["Errors", "Warnings"]);

    provider.setFilterText("readme");
    const filteredGroups = provider.getChildren();
    expect(filteredGroups).toHaveLength(1);
    expect("label" in filteredGroups[0] ? filteredGroups[0].label : "").toBe("Warnings");
  });

  it("saves, lists, rolls back, and deletes baseline checkpoints cleanly", async () => {
    const root = await makeTempRepo();
    await fs.writeFile(path.join(root, "file.txt"), "v1\n");
    git(root, ["add", "file.txt"]);
    git(root, ["commit", "-m", "init"]);

    const cp1 = await saveCheckpoint(root, "After Step 1");
    expect(cp1.name).toBe("after-step-1");
    expect((await listCheckpoints(root)).map((c) => c.name)).toEqual(["after-step-1"]);

    await fs.writeFile(path.join(root, "file.txt"), "bad agent edit\n");
    const rolled = await rollbackToCheckpoint(root, "after-step-1");
    expect(rolled.reverted).toEqual(["file.txt"]);
    expect(await fs.readFile(path.join(root, "file.txt"), "utf8")).toBe("v1\n");

    await deleteCheckpoint(root, "after-step-1");
    expect(await listCheckpoints(root)).toEqual([]);
  });

  it("computes presets, auto-scope suggestions, impact preview, PR summary, and waiver revoke/extend", async () => {
    expect(CONTRACT_PRESETS.length).toBeGreaterThanOrEqual(6);
    expect(suggestAutoScope(["src/a.ts", ".intent/x.yaml"], ["src/b.ts", "src/a.ts"])).toEqual(["src/a.ts", "src/b.ts"]);
    const impact = calculateScopeImpact(
      ["src/a.ts", "README.md", "docs/guide.md"],
      { modify: ["src/**"], read_only: [] },
      { modify: ["src/**", "docs/**"], read_only: ["README.md"] }
    );
    expect(impact).toEqual({
      flippedToError: ["README.md"],
      flippedToWarning: [],
      flippedToCompliant: ["docs/guide.md"]
    });

    const summary = generatePrContractSummary(
      { activeContract: ".intent/t.yaml", baselineTreeHash: "abcdef1234567890", baselineRef: "refs/intent-contract/baselines/t", headSha: null, startedAt: new Date().toISOString() },
      { name: "t", intent: "Ship feature", scope: { modify: ["src/**"], read_only: [], modify_symbols: [] }, forbid: ["test_weakening"], allow_exceptions: false },
      [],
      new Map()
    );
    expect(summary).toContain("PASSED");
    expect(summary).toContain("abcdef123456");

    const root = await makeTempRepo();
    await addWaiver(root, { id: "local-1", reason: "Local waiver", timestamp: new Date().toISOString() });
    await writePrWaiver(root, { id: "pr-1", reason: "PR waiver", timestamp: new Date().toISOString(), expires_at: new Date(Date.now() + 3600_000).toISOString() });
    const extended = await extendWaiverTtl(root, "pr-1", 24);
    expect(Date.parse(extended!.expires_at!)).toBeGreaterThan(Date.now() + 20 * 3600_000);
    expect(await revokeWaiver(root, "local-1")).toBe(true);
    expect(await revokeWaiver(root, "pr-1")).toBe(true);
    expect((await readWaivers(root)).size).toBe(0);
  });

  it("supports check-path CLI, checkpoint CLI, Codex/OpenCode targets, and Claude PreToolUse advisory hook", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".intent/task.yaml"),
      `name: task\nintent: Test check-path\nscope:\n  modify: ["src/**"]\n  read_only: ["secrets/**"]\nforbid: [high_risk_files]\nallow_exceptions: false\n`
    );
    await fs.writeFile(path.join(root, "src/index.ts"), "export const a = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    await startIntentContract(root, "task");
    expect((await checkPathAgainstActivePolicy(root, "src/index.ts")).status).toBe("allowed");
    expect((await checkPathAgainstActivePolicy(root, "secrets/key.pem")).status).toBe("read_only");
    expect((await checkPathAgainstActivePolicy(root, "README.md")).status).toBe("outside_modify");
    expect(await runCli(["--workspace", root, "check-path", "secrets/key.pem"])).toBe(1);
    expect(await runCli(["--workspace", root, "check-path", "src/index.ts"])).toBe(0);
    expect(await runCli(["--workspace", root, "checkpoint", "save", "cp1"])).toBe(0);
    expect(await runCli(["--workspace", root, "checkpoint", "list"])).toBe(0);
    await stopIntentContract(root);

    const configured = await configureAgentIntegrations(root, "/ext", ["codex", "opencode", "preedit"]);
    expect(configured).toEqual(expect.arrayContaining(["OpenAI Codex CLI (AGENTS.md)", "OpenCode", "Claude Code PreToolUse advisory hook"]));
    const settings = JSON.parse(await fs.readFile(path.join(root, ".claude/settings.local.json"), "utf8")) as {
      hooks?: { PreToolUse?: unknown[] };
    };
    expect(settings.hooks?.PreToolUse?.length).toBeGreaterThan(0);

    // Idempotent second install does not duplicate hook entry
    await installPreEditAdvisoryHook(root, "/ext/dist/cli.js");
    const settings2 = JSON.parse(await fs.readFile(path.join(root, ".claude/settings.local.json"), "utf8")) as {
      hooks?: { PreToolUse?: unknown[] };
    };
    expect(settings2.hooks?.PreToolUse).toHaveLength(1);
  });

  it("extracts TS AST symbols and restores individual modified, added, or deleted symbols cleanly", async () => {
    const base = [
      "export function keepMe(x: number): number {",
      "  return x + 1;",
      "}",
      "",
      "export function changeMe(x: number): number {",
      "  return x * 2;",
      "}",
      "",
      "export function deletedFn(): string {",
      '  return "original";',
      "}",
      ""
    ].join("\n");

    const current = [
      "export function keepMe(x: number): number {",
      "  return x + 99;",
      "}",
      "",
      "export function changeMe(x: number): number {",
      "  return x * 100;",
      "}",
      "",
      "export function addedSneaky(): boolean {",
      "  return true;",
      "}",
      ""
    ].join("\n");

    const symbols = await extractTsSymbols(base, "src/math.ts");
    expect(symbols.map((s) => s.qualifiedName)).toEqual(["keepMe", "changeMe", "deletedFn"]);

    // 1. Restore modified function by line number — keepMe stays edited!
    const replaced = await restoreSymbolFromBaseline(base, current, "src/math.ts", 6);
    expect(replaced).toMatchObject({ restored: true, symbolName: "changeMe", action: "replaced" });
    expect(replaced.content).toContain("return x + 99;");
    expect(replaced.content).toContain("return x * 2;");

    // 2. Remove newly added symbol
    const removed = await restoreSymbolFromBaseline(base, replaced.content, "src/math.ts", "addedSneaky");
    expect(removed).toMatchObject({ restored: true, symbolName: "addedSneaky", action: "removed_added" });
    expect(removed.content).not.toContain("addedSneaky");

    // 3. Reinsert deleted symbol
    const reinserted = await restoreSymbolFromBaseline(base, removed.content, "src/math.ts", "deletedFn");
    expect(reinserted).toMatchObject({ restored: true, symbolName: "deletedFn", action: "reinserted_deleted" });
    expect(reinserted.content).toContain('return "original";');

    // Gutter decorator applies error, warning, and modified hunk ranges without touching lines outside repo
    const decorator = new IntentGutterDecorator();
    const setDecorations = vi.fn();
    decorator.update({
      root: "/repo",
      findings: [
        makeFinding("scope", "src/math.ts", "read_only", "e", "error", "RO", 2, "fix", "src/math.ts"),
        makeFinding("scope", "src/math.ts", "outside_modify", "e", "warning", "OUT", 5, "fix", "src/math.ts")
      ],
      changes: [
        {
          status: "M",
          file: "src/math.ts",
          binary: false,
          additions: [],
          deletions: [],
          hunks: [{ oldStart: 1, newStart: 1, lines: [{ kind: "add", text: "x", newLine: 3 }] }]
        }
      ]
    });
    decorator.applyToEditor({
      document: { uri: vscode.Uri.file("/repo/src/math.ts"), lineCount: 20 },
      setDecorations
    } as unknown as vscode.TextEditor);
    expect(setDecorations).toHaveBeenCalledTimes(3);
    decorator.dispose();
  });

  it("embeds Preset Gallery, Auto-Scope, Impact Preview, and inline notices inside VisualContractBuilderPanel", async () => {
    VisualContractBuilderPanel.currentPanel = undefined;
    const panel = await VisualContractBuilderPanel.createOrShow(vscode.Uri.file("/ext") as vscode.Uri);
    const panels = (vscode.window as unknown as { __panels: Array<{ webview: { html: string } }> }).__panels;
    const html = panels[panels.length - 1].webview.html;

    expect(html).toContain("presetGallery");
    expect(html).toContain("btnAutoScope");
    expect(html).toContain("btnPreviewImpact");
    expect(html).toContain("impactPreviewBox");
    expect(html).toContain("forbidApiBreaking");
    expect(html).toContain("forbidMigrations");
    expect(html).toContain("Content-Security-Policy");
    expect(html).not.toContain("alert(");
    expect(html).not.toMatch(/\bonclick=/i);
    panel.dispose();
  });
});
