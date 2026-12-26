import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => {
  class EventEmitter<T> {
    event = () => ({ dispose: () => undefined });
    fire(_data?: T) {}
    dispose() {}
  }
  class MarkdownString {
    value = "";
    isTrusted: boolean | { enabledCommands: string[] } = false;
    supportHtml = false;
    appendMarkdown(chunk: string) { this.value += chunk; return this; }
  }
  class Hover {
    constructor(public contents: MarkdownString) {}
  }
  class CodeAction {
    command?: { command: string; title: string; arguments?: unknown[] };
    isPreferred?: boolean;
    diagnostics?: unknown[];
    constructor(public title: string, public kind: string) {}
  }
  return {
    EventEmitter,
    MarkdownString,
    Hover,
    CodeAction,
    CodeActionKind: { QuickFix: "quickfix" },
    Uri: {
      file: (fsPath: string) => ({ scheme: "file", fsPath, path: fsPath.replace(/\\/g, "/"), query: "" }),
      from: (parts: { scheme: string; path: string; query?: string }) => ({
        scheme: parts.scheme,
        path: parts.path,
        query: parts.query ?? "",
        fsPath: parts.path
      })
    }
  };
});

import * as vscode from "vscode";
import { computeQaIntegritySummary } from "../../src/qa/qaMetrics";
import { IntentContractHoverProvider } from "../../src/ui/hoverProvider";
import { IntentContractCodeActionProvider } from "../../src/ui/quickFix";
import { BaselineContentProvider } from "../../src/ui/baselineContentProvider";
import { makeFinding } from "../../src/detectors/finding";
import type { Contract } from "../../src/contract/schema";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
}

describe("Phase 6 PR 3 — Live QA & UI Bugs", () => {
  it("increments snapshotsChanged linearly instead of doubling exponentially", () => {
    const f1 = makeFinding("test_weakening", "test/a.test.ts", "inline_snapshot_changed", "ev1", "warning", "s1");
    const f2 = makeFinding("test_weakening", "test/a.test.ts", "snapshot_modified", "ev2", "warning", "s2");
    const f3 = makeFinding("test_weakening", "test/a.test.ts", "snapshot_deleted", "ev3", "error", "s3");
    const summary = computeQaIntegritySummary([], [f1, f2, f3]);
    expect(summary.files[0].snapshotsChanged).toBe(3);
  });

  it("restricts hover isTrusted to enabledCommands, escapes markdown, compacts args, and includes document URI", () => {
    const contract: Contract = {
      name: "t",
      intent: "Hover safety",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: [],
      allow_exceptions: true
    };
    const finding = makeFinding(
      "scope",
      "src/a.ts",
      "outside_modify",
      "A".repeat(5000),
      "warning",
      "Evil [click](command:workbench.action.terminal.new)",
      1
    );
    const provider = new IntentContractHoverProvider(() => ({
      root: "/repo",
      contract,
      findings: [finding]
    }));

    const hover = provider.provideHover(
      { uri: vscode.Uri.file("/repo/src/a.ts") } as vscode.TextDocument,
      { line: 0, character: 0 } as vscode.Position
    );
    const md = hover?.contents as unknown as { value: string; isTrusted: { enabledCommands: string[] } };
    expect(typeof md.isTrusted).toBe("object");
    expect(md.isTrusted.enabledCommands).not.toContain("workbench.action.terminal.new");
    expect(md.value).toContain("\\[click\\]");
    expect(md.value).not.toContain("A".repeat(500));
    expect(md.value).toContain("intentContract.addFileToScope?");
  });

  it("prefers Revert over Add-to-Scope on read_only QuickFixes, matches by finding ID, and drops Dashboard QuickFix", () => {
    const ro = makeFinding("scope", "src/secret.ts", "read_only", "ev", "error", "Read-only file edited", 1);
    const outside = makeFinding("scope", "src/other.ts", "outside_modify", "ev", "warning", "Outside scope", 1);
    const provider = new IntentContractCodeActionProvider({
      getRoot: () => "/repo",
      getFindings: () => [ro, outside]
    });

    const roActions = provider.provideCodeActions(
      { uri: vscode.Uri.file("/repo/src/secret.ts") } as vscode.TextDocument,
      { start: { line: 0, character: 0 } } as vscode.Range,
      { diagnostics: [{ source: "Intent Contract", message: "different text", code: ro.id }] } as unknown as vscode.CodeActionContext
    );
    const roRevert = roActions.find((a) => a.title.includes("Revert"));
    const roAdd = roActions.find((a) => a.title.includes("Add"));
    expect(roRevert?.isPreferred).toBe(true);
    expect(roAdd?.isPreferred).toBe(false);
    expect(roActions.some((a) => a.title.includes("Dashboard"))).toBe(false);

    const outActions = provider.provideCodeActions(
      { uri: vscode.Uri.file("/repo/src/other.ts") } as vscode.TextDocument,
      { start: { line: 0, character: 0 } } as vscode.Range,
      { diagnostics: [{ source: "Intent Contract", message: "Outside scope", code: outside.id }] } as unknown as vscode.CodeActionContext
    );
    expect(outActions.find((a) => a.title.includes("Add"))?.isPreferred).toBe(true);
  });

  it("honors ?tree= query in BaselineContentProvider and distinguishes real git errors from missing blobs", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase6-baseline-"));
    tempDirs.push(root);
    git(root, ["init", "-q"]);
    git(root, ["config", "user.name", "Test"]);
    git(root, ["config", "user.email", "t@example.invalid"]);
    await fs.writeFile(path.join(root, "a.txt"), "v1\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "v1"]);
    const tree1 = git(root, ["rev-parse", "HEAD^{tree}"]).trim();

    await fs.writeFile(path.join(root, "a.txt"), "v2\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "v2"]);
    const tree2 = git(root, ["rev-parse", "HEAD^{tree}"]).trim();

    const provider = new BaselineContentProvider(
      () => root,
      () => ({
        activeContract: ".intent/t.yaml",
        baselineTreeHash: tree2,
        baselineRef: "refs/intent-contract/baselines/t",
        headSha: null,
        startedAt: new Date().toISOString()
      })
    );

    const v1Uri = vscode.Uri.from({ scheme: "intent-baseline", path: "/a.txt", query: `tree=${tree1}` });
    const v2Uri = vscode.Uri.from({ scheme: "intent-baseline", path: "/a.txt", query: `tree=${tree2}` });
    const missingUri = vscode.Uri.from({ scheme: "intent-baseline", path: "/nope.txt", query: `tree=${tree1}` });

    expect(await provider.provideTextDocumentContent(v1Uri)).toBe("v1\n");
    expect(await provider.provideTextDocumentContent(v2Uri)).toBe("v2\n");
    expect(await provider.provideTextDocumentContent(missingUri)).toBe("[File did not exist in the baseline]");
  });

  it("renders #qaContainer in dashboard even when activeFindings is empty", async () => {
    const source = await fs.readFile(path.resolve(__dirname, "../../src/ui/dashboard.ts"), "utf8");
    const emptyIdx = source.indexOf("if (!list.length)");
    const qaIdx = source.indexOf("const qa = state.qaSummary", emptyIdx);
    const slice = source.slice(emptyIdx, qaIdx);
    expect(slice).not.toContain("return;");
  });
});
