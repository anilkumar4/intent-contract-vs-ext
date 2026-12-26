import path from "node:path";
import { END_MARKER, START_MARKER, appendRuleFile, mergeMcpConfig, upsertMarkedRule, writeMcpConfig, writeRuleFile } from "./fsHelpers";
import { installPreCommitHook, installPreEditAdvisoryHook, installPrePushHook } from "./hooks";
import { compareSemverDirNames, ensureStableCliLauncher, ensureStableMcpLauncher, resolveStableCliPath, serverConfig } from "./launchers";

export type AgentIntegration = "cursor" | "antigravity" | "claude" | "copilot" | "codex" | "opencode" | "preedit" | "precommit" | "prepush";

const agentRule = "When an Intent Contract is active (.intent/.state.json exists), you MUST call get_active_contract before editing files and verify_intent_contract before finishing your task. Do not finish with unresolved error findings.";
const cursorRule = "---\ndescription: Check Intent Contract boundaries before and after changes\nalwaysApply: true\n---\n\n" +
  START_MARKER + "\n" + agentRule + "\n" + END_MARKER + "\n";

export {
  appendRuleFile,
  compareSemverDirNames,
  ensureStableCliLauncher,
  ensureStableMcpLauncher,
  installPreCommitHook,
  installPreEditAdvisoryHook,
  installPrePushHook,
  mergeMcpConfig,
  resolveStableCliPath,
  serverConfig,
  upsertMarkedRule,
  writeMcpConfig,
  writeRuleFile
};

export async function configureAgentIntegrations(
  root: string,
  extensionPath: string,
  integrations: AgentIntegration[]
): Promise<string[]> {
  const configured: string[] = [];
  for (const integration of integrations) {
    if (integration === "cursor") {
      await writeMcpConfig(path.join(root, ".cursor", "mcp.json"), serverConfig(extensionPath, root));
      await writeRuleFile(path.join(root, ".cursor", "rules", "intent-contract.mdc"), cursorRule);
      configured.push("Cursor");
    } else if (integration === "antigravity") {
      await writeMcpConfig(path.join(root, ".agents", "mcp_config.json"), serverConfig(extensionPath, root));
      await writeRuleFile(path.join(root, ".agents", "rules", "intent-contract.md"), agentRule);
      configured.push("Google Antigravity");
    } else if (integration === "claude") {
      await writeMcpConfig(path.join(root, ".mcp.json"), serverConfig(extensionPath, root));
      await appendRuleFile(path.join(root, "CLAUDE.md"), agentRule);
      configured.push("Claude Code");
    } else if (integration === "copilot") {
      await writeMcpConfig(path.join(root, ".vscode", "mcp.json"), serverConfig(extensionPath, root), "servers");
      await appendRuleFile(path.join(root, ".github", "copilot-instructions.md"), agentRule);
      configured.push("GitHub Copilot");
    } else if (integration === "codex") {
      await appendRuleFile(path.join(root, "AGENTS.md"), agentRule);
      configured.push("OpenAI Codex CLI (AGENTS.md)");
    } else if (integration === "opencode") {
      await writeRuleFile(path.join(root, ".opencode", "rules", "intent-contract.md"), agentRule);
      configured.push("OpenCode");
    } else if (integration === "preedit") {
      const cliEntry = resolveStableCliPath(extensionPath);
      await installPreEditAdvisoryHook(root, cliEntry);
      configured.push("Claude Code PreToolUse advisory hook");
    } else if (integration === "precommit") {
      const cliEntry = resolveStableCliPath(extensionPath);
      await installPreCommitHook(root, cliEntry);
      configured.push("Git pre-commit hook");
    } else if (integration === "prepush") {
      const cliEntry = resolveStableCliPath(extensionPath);
      await installPrePushHook(root, cliEntry);
      configured.push("Git pre-push hook (blocks git push on contract violations)");
    }
  }
  return configured;
}
