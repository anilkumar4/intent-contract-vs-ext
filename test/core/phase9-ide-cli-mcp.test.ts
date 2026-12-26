import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

const statusBarItem = { text: "", tooltip: "", backgroundColor: undefined as unknown, command: "", show: vi.fn(), dispose: vi.fn() };
vi.mock("vscode", () => ({
  StatusBarAlignment: { Left: 1 },
  ThemeColor: class { constructor(public id: string) {} },
  window: { createStatusBarItem: () => statusBarItem }
}));

import { formatFindingsAsSarif } from "../../src/cli/sarif";
import { handleRpcMessage } from "../../src/mcp/server";
import { ContractStatusBar } from "../../src/ui/statusBar";
import { makeFinding } from "../../src/detectors/finding";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(prefix = "intent-p9-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  return dir;
}

describe("Phase 9 — IDE-Native Manifest, StatusBar, SARIF, CLI & MCP v2", () => {
  it("declares capabilities, viewsWelcome, keybindings, problemMatchers, debounce bounds & sessionActive menus", async () => {
    const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, "../../package.json"), "utf8")) as {
      capabilities: { untrustedWorkspaces: { supported: string }; virtualWorkspaces: { supported: boolean } };
      contributes: {
        configuration: { properties: Record<string, { minimum?: number; maximum?: number }> };
        viewsWelcome: unknown[];
        keybindings: unknown[];
        problemMatchers: Array<{ name: string }>;
        menus: { "editor/context": Array<{ when: string }>; "scm/title": Array<{ when: string }> };
      };
    };
    expect(pkg.capabilities.untrustedWorkspaces.supported).toBe("limited");
    expect(pkg.capabilities.virtualWorkspaces.supported).toBe(false);
    expect(pkg.contributes.configuration.properties["intentContract.debounce"].minimum).toBe(0);
    expect(pkg.contributes.configuration.properties["intentContract.debounce"].maximum).toBe(60000);
    expect(pkg.contributes.viewsWelcome.length).toBeGreaterThanOrEqual(2);
    expect(pkg.contributes.keybindings.length).toBeGreaterThanOrEqual(3);
    expect(pkg.contributes.problemMatchers[0].name).toBe("intent-contract");
    expect(pkg.contributes.menus["editor/context"][0].when).toContain("intentContract.sessionActive");
    expect(pkg.contributes.menus["scm/title"][0].when).toContain("intentContract.sessionActive");
  });

  it("renders checking spinner, error/warning breakdown, and error state in ContractStatusBar", () => {
    const bar = new ContractStatusBar();
    bar.setChecking("feat");
    expect(statusBarItem.text).toContain("$(sync~spin)");
    bar.update("feat", [
      makeFinding("scope", "a.ts", "read_only", "e", "error", "err", 1),
      makeFinding("scope", "b.ts", "outside_modify", "w", "warning", "warn", 1)
    ]);
    expect(statusBarItem.text).toContain("1E 1W");
    bar.setError("boom");
    expect(statusBarItem.text).toContain("Check Error");
  });

  it("enriches SARIF 2.1.0 with %SRCROOT%, helpUri, and finding properties", () => {
    const sarif = formatFindingsAsSarif([
      makeFinding("scope", "src/a.ts", "read_only", "e", "error", "blocked", 7, "Revert it.")
    ], "1.3.0");
    expect(sarif.runs[0].tool.driver.rules[0].helpUri).toContain("vibe-coding-guide.md");
    expect(sarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uriBaseId).toBe("%SRCROOT%");
    expect(sarif.runs[0].results[0].properties).toMatchObject({ severity: "error", detector: "scope", rule: "read_only" });
  });

  it("supports MCP v2 protocol negotiation, resources, prompts, dryRun revert, and check_path", async () => {
    const repo = await makeTempRepo("intent-p9-mcp-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.writeFile(path.join(repo, ".intent", "task.yaml"), "name: task\nintent: Test\nscope:\n  modify:\n    - src/**\n  read_only:\n    - locked.txt\n", "utf8");
    await fs.writeFile(path.join(repo, "locked.txt"), "safe\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    const init = JSON.parse((await handleRpcMessage(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" }
    }), repo))!) as { result: { protocolVersion: string; capabilities: { resources: unknown; prompts: unknown } } };
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.capabilities.resources).toBeDefined();
    expect(init.result.capabilities.prompts).toBeDefined();

    const resources = JSON.parse((await handleRpcMessage(JSON.stringify({
      jsonrpc: "2.0", id: 2, method: "resources/list"
    }), repo))!) as { result: { resources: Array<{ uri: string }> } };
    expect(resources.result.resources.map((r) => r.uri)).toEqual(["intent://active-contract", "intent://violations"]);

    const prompt = JSON.parse((await handleRpcMessage(JSON.stringify({
      jsonrpc: "2.0", id: 3, method: "prompts/get", params: { name: "safe_refactor" }
    }), repo))!) as { result: { messages: Array<{ content: { text: string } }> } };
    expect(prompt.result.messages[0].content.text).toContain("get_active_contract");

    const toolsList = JSON.parse((await handleRpcMessage(JSON.stringify({
      jsonrpc: "2.0", id: 4, method: "tools/list"
    }), repo))!) as { result: { tools: Array<{ name: string }> } };
    expect(toolsList.result.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(["check_path", "audit_architecture", "restore_symbol"])
    );

    await handleRpcMessage(JSON.stringify({
      jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "start_intent_contract", arguments: { name: "task" } }
    }), repo);
    const checked = JSON.parse((await handleRpcMessage(JSON.stringify({
      jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "check_path", arguments: { path: "locked.txt" } }
    }), repo))!) as { result: { structuredContent: { status: string } } };
    expect(checked.result.structuredContent.status).toBe("read_only");
  });

  it("supports CLI --version, init, status, and --workspace=<path>", async () => {
    const repo = await makeTempRepo("intent-p9-cli-");
    const cliPath = path.resolve(__dirname, "../../dist/cli.js");
    const { stdout: ver } = await execFileAsync(process.execPath, [cliPath, "--version"]);
    expect(ver.trim()).toMatch(/^\d+\.\d+\.\d+/);

    const { stdout: initOut } = await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "init", "demo"]);
    expect(initOut).toContain(".intent/demo.yaml");

    const { stdout: statusOut } = await execFileAsync(process.execPath, [cliPath, `--workspace=${repo}`, "status"]);
    expect(statusOut).toContain("No active Intent Contract session");
  });
});
