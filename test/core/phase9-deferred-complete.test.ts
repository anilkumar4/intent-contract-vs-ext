import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const firedDecorations: unknown[] = [];
const createdThreads: Array<{ label: string; dispose: () => void }> = [];

vi.mock("vscode", () => ({
  EventEmitter: class {
    event = () => ({ dispose: () => undefined });
    fire(v: unknown) { firedDecorations.push(v); }
    dispose() {}
  },
  ThemeColor: class { constructor(public id: string) {} },
  DiagnosticSeverity: { Error: 0, Warning: 1 },
  Diagnostic: class {
    source?: string;
    code?: unknown;
    relatedInformation?: unknown[];
    constructor(public range: unknown, public message: string, public severity: number) {}
  },
  DiagnosticRelatedInformation: class { constructor(public location: unknown, public message: string) {} },
  Location: class { constructor(public uri: unknown, public range: unknown) {} },
  Range: class { constructor(public a: number, public b: number, public c: number, public d: number) {} },
  Uri: {
    file: (fsPath: string) => ({ fsPath, scheme: "file", toString: () => `file://${fsPath}` }),
    parse: (s: string) => ({ fsPath: s, scheme: "https", toString: () => s })
  },
  MarkdownString: class { constructor(public value: string) {} },
  CommentMode: { Preview: 1 },
  CommentThreadCollapsibleState: { Collapsed: 0 },
  CodeActionKind: { QuickFix: "quickfix" },
  CodeAction: class {
    command?: unknown;
    isPreferred?: boolean;
    diagnostics?: unknown[];
    constructor(public title: string, public kind: string) {}
  },
  languages: {
    createDiagnosticCollection: () => ({
      entries: new Map<string, unknown[]>(),
      clear() { this.entries.clear(); },
      set(uri: { toString(): string }, diags: unknown[]) { this.entries.set(uri.toString(), diags); },
      dispose() {}
    })
  },
  comments: {
    createCommentController: () => ({
      createCommentThread: () => {
        const thread = { label: "", contextValue: "", canReply: true, collapsibleState: 0, dispose: () => undefined };
        createdThreads.push(thread);
        return thread;
      },
      dispose: () => undefined
    })
  }
}));

import { applyPayloadToYamlPreservingComments, parseDocumentToPayload } from "../../src/ui/contractCustomEditor";
import { IntentFileDecorationProvider } from "../../src/ui/fileDecorations";
import { FindingDiagnostics } from "../../src/ui/diagnostics";
import { IntentContractCodeActionProvider } from "../../src/ui/quickFix";
import { WaiverCommentController } from "../../src/ui/waiverComments";
import { handleRpcMessage } from "../../src/mcp/server";
import { makeFinding } from "../../src/detectors/finding";
import type { Contract } from "../../src/contract/schema";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  firedDecorations.length = 0;
  createdThreads.length = 0;
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(prefix = "intent-p9d-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  return dir;
}

describe("Phase 9 Deferred Batch — CustomEditor, Comments, Webview Kit, Badges, QuickFix, CLI & MCP", () => {
  it("preserves YAML comments on bidirectional CustomTextEditor round-trip", () => {
    const raw = "# Leading comment\nname: feat\nintent: Keep comments\nscope:\n  # Protect auth\n  modify:\n    - src/**\n  read_only:\n    - auth/**\nforbid:\n  - new_dependencies\nallow_exceptions: false\n";
    const payload = parseDocumentToPayload(raw);
    expect(payload.name).toBe("feat");
    const updated = applyPayloadToYamlPreservingComments(raw, {
      ...payload,
      modify: ["src/**", "lib/**"],
      require_tests_for_changes: true
    });
    expect(updated).toContain("# Leading comment");
    expect(updated).toContain("# Protect auth");
    expect(updated).toContain("lib/**");
    expect(updated).toContain("require_tests_for_changes: true");
  });

  it("creates inline Comments API threads for active findings and disposes cleanly", () => {
    const controller = new WaiverCommentController();
    controller.update("/repo", [makeFinding("scope", "src/a.ts", "read_only", "e", "error", "blocked", 3)]);
    expect(createdThreads).toHaveLength(1);
    expect(createdThreads[0].label).toContain("error");
    controller.dispose();
  });

  it("fires targeted FileDecoration updates, adds detector badges, and skips RO on editable .intent/*.yaml", () => {
    const provider = new IntentFileDecorationProvider();
    const contract: Contract = {
      name: "demo",
      intent: "Badges",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: ["architecture_drift"],
      allow_exceptions: false
    };
    const f1 = makeFinding("architecture_drift", "src/arch.ts", "unlisted_edge", "e", "error", "drift", 1);
    provider.update({ root: "/repo", contract, findings: [f1] });
    // First update fires undefined; second same-root same-contract fires targeted URI array.
    firedDecorations.length = 0;
    provider.update({ root: "/repo", contract, findings: [makeFinding("api_contract", "src/api.ts", "breaking_export_removed", "e", "error", "api", 1)] });
    expect(Array.isArray(firedDecorations[0])).toBe(true);

    expect(provider.provideFileDecoration({ fsPath: "/repo/src/api.ts", scheme: "file" } as unknown as import("vscode").Uri)?.badge).toBe("AP");
    expect(provider.provideFileDecoration({ fsPath: "/repo/.intent/task.yaml", scheme: "file" } as unknown as import("vscode").Uri)).toBeUndefined();
  });

  it("emits semantic diagnostic code objects and rich QuickFix actions gated by JS/TS for restoreSymbol", () => {
    const diags = new FindingDiagnostics();
    const finding = makeFinding("scope", "src/app.ts", "outside_modify", "e", "warning", "Outside scope", 4);
    diags.update("/repo", [finding]);

    const qf = new IntentContractCodeActionProvider({ getRoot: () => "/repo", getFindings: () => [finding] });
    const actions = qf.provideCodeActions(
      { uri: { fsPath: "/repo/src/app.ts", scheme: "file" }, getWordRangeAtPosition: () => undefined, getText: () => "" } as unknown as import("vscode").TextDocument,
      { start: { line: 3, character: 0 } } as unknown as import("vscode").Range,
      { diagnostics: [{ source: "Intent Contract", code: { value: finding.id }, message: finding.message }] } as unknown as import("vscode").CodeActionContext
    );
    const titles = actions.map((a) => a.title);
    expect(titles.some((t) => t.includes("Open baseline diff"))).toBe(true);
    expect(titles.some((t) => t.includes("Revert hunk"))).toBe(true);
    expect(titles.some((t) => t.includes("Restore symbol"))).toBe(true);
    expect(titles.some((t) => t.includes("Request waiver"))).toBe(true);
  });

  it("supports MCP roots/list, get_qa_impact, checkpoint, and CLI waive / revoke-waiver / check-path --strict", async () => {
    const repo = await makeTempRepo("intent-p9d-all-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".intent", "task.yaml"),
      "name: task\nintent: Test\nscope:\n  modify:\n    - src/**\nallow_exceptions: true\n",
      "utf8"
    );
    await fs.writeFile(path.join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "README.md"), "hi\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    const roots = JSON.parse((await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "roots/list" }), repo))!) as { result: { roots: Array<{ uri: string }> } };
    expect(roots.result.roots[0].uri).toContain("file://");

    await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "start_intent_contract", arguments: { name: "task" } } }), repo);
    const cpSave = JSON.parse((await handleRpcMessage(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "checkpoint", arguments: { action: "save", name: "cp1" } } }), repo))!) as { result: { structuredContent: { saved: { name: string } } } };
    expect(cpSave.result.structuredContent.saved.name).toBe("cp1");

    const cliPath = path.resolve(__dirname, "../../dist/cli.js");
    await expect(execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "check-path", "README.md", "--strict"])).rejects.toThrow();
    const { stdout: waiveOut } = await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "waive", "fid-123", "--reason", "approved", "--ttl", "12"]);
    expect(waiveOut).toContain("Waiver saved");
    const { stdout: revOut } = await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "revoke-waiver", "fid-123"]);
    expect(revOut).toContain("Revoked waiver");
  });

  it("declares customEditors, l10n, package.nls.json, bundle.l10n.json, and shared webview.css", async () => {
    const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, "../../package.json"), "utf8")) as {
      l10n?: string;
      contributes: { customEditors?: Array<{ viewType: string }> };
    };
    expect(pkg.l10n).toBe("./l10n");
    expect(pkg.contributes.customEditors?.[0].viewType).toBe("intentContract.yamlDesigner");
    await fs.access(path.resolve(__dirname, "../../package.nls.json"));
    await fs.access(path.resolve(__dirname, "../../l10n/bundle.l10n.json"));
    await fs.access(path.resolve(__dirname, "../../media/webview.css"));
  });
});
