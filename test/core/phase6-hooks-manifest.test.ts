import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const registeredTools = new Map<string, { invoke: (opts: { input?: Record<string, unknown> }) => Promise<unknown> }>();

vi.mock("vscode", () => ({
  LanguageModelToolResult: undefined,
  LanguageModelTextPart: undefined,
  lm: {
    registerTool: (name: string, tool: { invoke: (opts: { input?: Record<string, unknown> }) => Promise<unknown> }) => {
      registeredTools.set(name, tool);
      return { dispose: () => undefined };
    }
  },
  chat: {
    createChatParticipant: () => ({ dispose: () => undefined })
  }
}));

import {
  compareSemverDirNames,
  installPreEditAdvisoryHook,
  resolveStableCliPath
} from "../../src/config/agentConfig";
import {
  AGENT_TARGETS,
  isPureAgentSyncChange,
  renderTaskPromptSection,
  syncActiveContractToAgents
} from "../../src/config/agentSync";
import { registerChatAndLmIntegration } from "../../src/ui/chatIntegration";
import type { Contract } from "../../src/contract/schema";
import type { ContractEngine } from "../../src/core/engine";

const tempDirs: string[] = [];

afterEach(async () => {
  registeredTools.clear();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase6-pr4-"));
  tempDirs.push(dir);
  return dir;
}

describe("Phase 6 PR 4 — Hooks, Launcher, Agent Sync & Chat/LM Manifest", () => {
  it("sorts extension directories by true semver (stable > prerelease, numeric core)", () => {
    const dirs = [
      "anilkumar4.intent-contract-1.2.0-alpha.1",
      "anilkumar4.intent-contract-1.10.0",
      "anilkumar4.intent-contract-1.2.0",
      "anilkumar4.intent-contract-1.2.0-beta.2",
      "anilkumar4.intent-contract-1.9.9"
    ];
    dirs.sort(compareSemverDirNames);
    expect(dirs).toEqual([
      "anilkumar4.intent-contract-1.10.0",
      "anilkumar4.intent-contract-1.9.9",
      "anilkumar4.intent-contract-1.2.0",
      "anilkumar4.intent-contract-1.2.0-beta.2",
      "anilkumar4.intent-contract-1.2.0-alpha.1"
    ]);
  });

  it("creates an unversioned CLI launcher that survives extension updates", async () => {
    const temp = await makeTempDir();
    const versioned = path.join(temp, "anilkumar4.intent-contract-1.0.2");
    await fs.mkdir(path.join(versioned, "dist"), { recursive: true });
    await fs.writeFile(path.join(versioned, "dist", "cli.js"), "module.exports = {};\n", "utf8");

    const launcher = resolveStableCliPath(versioned);
    expect(launcher).not.toContain("-1.0.2");
    expect(launcher).toContain("cli-launcher.js");
    const script = await fs.readFile(launcher, "utf8");
    expect(script).toContain("cmpSemver");
    expect(script).toContain("cli.js");
  });

  it("installs Claude PreToolUse hook reading stdin JSON, Electron fallback, exit 2 on block, and idempotent upsert", async () => {
    const root = await makeTempDir();
    const settingsPath = await installPreEditAdvisoryHook(root, "/ext/dist/cli-launcher.js");
    const first = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    const cmd = first.hooks.PreToolUse[0].hooks[0].command;
    expect(cmd).toContain("tool_input.file_path");
    expect(cmd).toContain("ELECTRON_RUN_AS_NODE");
    expect(cmd).toContain("exit 2");

    await installPreEditAdvisoryHook(root, "/ext/dist/cli-launcher-v2.js");
    const second = JSON.parse(await fs.readFile(settingsPath, "utf8")) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(second.hooks.PreToolUse).toHaveLength(1);
    expect(second.hooks.PreToolUse[0].hooks[0].command).toContain("cli-launcher-v2.js");
  });

  it("supports Codex/OpenCode hot-sync without synthesizing missing AGENTS.md and adapts prompt when MCP is absent", async () => {
    expect(AGENT_TARGETS.map((t) => t.relativePath)).toEqual(
      expect.arrayContaining(["AGENTS.md", ".opencode/rules/intent-contract.md"])
    );
    const root = await makeTempDir();
    const contract: Contract = {
      name: "t",
      intent: "Sync test",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: [],
      allow_exceptions: false
    };
    const updated = await syncActiveContractToAgents(root, contract);
    expect(updated).not.toContain("Codex Instructions");

    await fs.writeFile(path.join(root, "AGENTS.md"), "# Existing Codex rules\n", "utf8");
    const updated2 = await syncActiveContractToAgents(root, contract);
    expect(updated2).toContain("Codex Instructions");
    const agentsContent = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(agentsContent).toContain("intent-contract check");
    expect(agentsContent).not.toContain("verify_intent_contract");
    expect(isPureAgentSyncChange("AGENTS.md", "M", "# Existing Codex rules\n", agentsContent, contract)).toBe(true);

    const mcpPrompt = renderTaskPromptSection(contract, true);
    expect(mcpPrompt).toContain("verify_intent_contract");
  });

  it("defaults intent_revert_out_of_scope LM tool to dryRun preview and reverts only on explicit confirmation", async () => {
    const previewRevertOutOfScope = vi.fn(async () => ({ scopeFiles: ["README.md"], skippedNonScopeFiles: [] }));
    const revertOutOfScope = vi.fn(async () => ({ reverted: ["README.md"], skippedNonScopeFiles: [] }));
    const fakeEngine = { previewRevertOutOfScope, revertOutOfScope } as unknown as ContractEngine;
    const context = { subscriptions: [] as Array<{ dispose(): void }> } as unknown as import("vscode").ExtensionContext;

    registerChatAndLmIntegration(context, fakeEngine, () => "/repo", async () => undefined);
    const tool = registeredTools.get("intent_revert_out_of_scope")!;

    const dry = await tool.invoke({ input: {} }) as { content: Array<{ value: string }> };
    expect(previewRevertOutOfScope).toHaveBeenCalledTimes(1);
    expect(revertOutOfScope).not.toHaveBeenCalled();
    expect(dry.content[0].value).toContain('"dryRun": true');

    const dryOnlyFalse = await tool.invoke({ input: { dryRun: false } }) as { content: Array<{ value: string }> };
    const dryOnlyConfirm = await tool.invoke({ input: { confirm: true } }) as { content: Array<{ value: string }> };
    expect(previewRevertOutOfScope).toHaveBeenCalledTimes(3);
    expect(revertOutOfScope).not.toHaveBeenCalled();
    expect(dryOnlyFalse.content[0].value).toContain('"dryRun": true');
    expect(dryOnlyConfirm.content[0].value).toContain('"dryRun": true');

    const applied = await tool.invoke({ input: { dryRun: false, confirm: true } }) as { content: Array<{ value: string }> };
    expect(revertOutOfScope).toHaveBeenCalledTimes(1);
    expect(applied.content[0].value).toContain('"dryRun": false');
  });

  it("declares yamlValidation, chatParticipants, languageModelTools, and confirmDestructiveActions in package.json", async () => {
    const pkg = JSON.parse(await fs.readFile(path.resolve(__dirname, "../../package.json"), "utf8")) as {
      contributes: {
        configuration: { properties: Record<string, unknown> };
        yamlValidation?: unknown[];
        chatParticipants?: Array<{ id: string }>;
        languageModelTools?: Array<{ name: string }>;
      };
    };
    expect(pkg.contributes.configuration.properties["intentContract.confirmDestructiveActions"]).toBeDefined();
    expect(pkg.contributes.yamlValidation?.length).toBeGreaterThan(0);
    expect(pkg.contributes.chatParticipants?.[0].id).toBe("anilkumar4.intent");
    expect(pkg.contributes.languageModelTools?.map((t) => t.name)).toEqual([
      "intent_get_active_contract",
      "intent_verify_contract",
      "intent_get_remediation",
      "intent_revert_out_of_scope"
    ]);
  });
});
