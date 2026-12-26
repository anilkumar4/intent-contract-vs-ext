import * as vscode from "vscode";
import path from "node:path";
import fs from "node:fs/promises";
import packageManifest from "../../package.json";
import { configureAgentIntegrations, type AgentIntegration } from "../config/agentConfig";
import { loadEffectiveContractFromTree } from "../contract/loader";
import type { Contract } from "../contract/schema";
import type { ContractEngine } from "../core/engine";
import type { FileChange, Finding } from "../detectors/types";
import { findRepositoryRoot, gitBuffer } from "../git/cli";
import { policyTreeHash } from "../runtime/contracts";
import { generateComplianceReport } from "../state/report";
import type { ContractSession } from "../state/session";
import { readWaiversForContract, type CodeownersInput } from "../state/waivers";
import { CONTRACT_PRESETS } from "../ui/presets";

export async function workspaceRepositoryRoot(showError = true): Promise<string | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    if (showError) void vscode.window.showErrorMessage("Open a Git repository folder before starting an Intent Contract.");
    return undefined;
  }
  const activeUri = vscode.window.activeTextEditor?.document.uri;
  if (activeUri && activeUri.scheme === "file") {
    const activeFolder = vscode.workspace.getWorkspaceFolder(activeUri);
    if (activeFolder) {
      try {
        return await findRepositoryRoot(activeFolder.uri.fsPath);
      } catch {
        // Fall back to scanning folders
      }
    }
  }
  for (const folder of folders) {
    try {
      return await findRepositoryRoot(folder.uri.fsPath);
    } catch {
      continue;
    }
  }
  if (showError) void vscode.window.showErrorMessage("The current workspace is not inside a Git repository.");
  return undefined;
}

const IGNORED_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "build",
  "coverage",
  ".vscode-test",
  ".venv",
  "target",
  ".next",
  "vendor",
  "__pycache__",
  "bin",
  "obj"
]);

export function isIgnoredPath(root: string | undefined, uri: vscode.Uri): boolean {
  if (!root || uri.scheme !== "file") return true;
  const relative = path.relative(root, uri.fsPath).replace(/\\/g, "/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return true;
  if (
    relative === ".intent/.violations.md" ||
    relative === ".intent/.state.json" ||
    relative === ".intent/.architecture-drift.mmd" ||
    relative === ".intent/history.jsonl" ||
    relative.startsWith(".intent/reports/") ||
    relative.startsWith(".git/")
  ) {
    return true;
  }
  const segments = relative.split("/");
  return segments.some((part) => IGNORED_PATH_SEGMENTS.has(part));
}

export function unwrapFinding(value: unknown): Finding | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const finding = "finding" in candidate ? candidate.finding : candidate;
  if (typeof finding !== "object" || finding === null) return undefined;
  const fields = finding as Record<string, unknown>;
  if (typeof fields.id !== "string" || typeof fields.file !== "string" || typeof fields.message !== "string") return undefined;
  return finding as Finding;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function loadContractFromBaseline(repoRoot: string, savedSession: ContractSession): Promise<Contract> {
  const policyTree = policyTreeHash(savedSession);
  const buffer = await gitBuffer(repoRoot, [
    "cat-file", "blob", `${policyTree}:${savedSession.activeContract}`
  ]);
  const effective = await loadEffectiveContractFromTree(repoRoot, policyTree, savedSession.activeContract, buffer.toString("utf8"));
  return effective.contract;
}

export async function openVibeCodingGuide(context: vscode.ExtensionContext): Promise<void> {
  const guidePath = context.asAbsolutePath("docs/vibe-coding-guide.md");
  const uri = vscode.Uri.file(guidePath);
  try {
    await vscode.commands.executeCommand("markdown.showPreview", uri);
  } catch {
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc);
    } catch {
      void vscode.env.openExternal(vscode.Uri.parse("https://github.com/anilkumar4/intent-contract-vs-ext/blob/master/docs/vibe-coding-guide.md"));
    }
  }
}

export async function configureAgentsPrompt(context: vscode.ExtensionContext, repoRoot: string): Promise<void> {
  if (!vscode.workspace.isTrusted) {
    void vscode.window.showWarningMessage("Trust this workspace before writing AI agent MCP configs or Git hooks.");
    return;
  }
  const items: Array<vscode.QuickPickItem & { integration: AgentIntegration }> = [
    { label: "Cursor", description: ".cursor/mcp.json + .cursor/rules/intent-contract.mdc", picked: true, integration: "cursor" },
    { label: "Google Antigravity", description: ".agents/mcp_config.json + .agents/rules/intent-contract.md", picked: true, integration: "antigravity" },
    { label: "Claude Code", description: ".mcp.json + CLAUDE.md section", picked: true, integration: "claude" },
    { label: "GitHub Copilot", description: ".vscode/mcp.json + .github/copilot-instructions.md", picked: true, integration: "copilot" },
    { label: "OpenAI Codex CLI", description: "AGENTS.md rule section", picked: false, integration: "codex" },
    { label: "OpenCode", description: ".opencode/rules/intent-contract.md", picked: false, integration: "opencode" },
    { label: "Claude Code PreToolUse Advisory Hook", description: ".claude/settings.local.json (warns before editing read-only files)", picked: false, integration: "preedit" },
    { label: "Git Pre-Commit Hook", description: ".git/hooks/pre-commit (blocks commits on contract errors)", picked: true, integration: "precommit" },
    { label: "Git Pre-Push Hook", description: ".git/hooks/pre-push (blocks git push on contract errors)", picked: true, integration: "prepush" }
  ];
  const selected = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    placeHolder: "Choose the AI agents and Git hook to configure",
    ignoreFocusOut: true
  });
  if (!selected?.length) return;
  try {
    const configured = await configureAgentIntegrations(
      repoRoot,
      context.extensionPath,
      selected.map((item) => item.integration)
    );
    void vscode.window.showInformationMessage("Configured " + configured.join(", ") + ".");
  } catch (error) {
    void vscode.window.showErrorMessage("Could not configure AI agents: " + errorMessage(error));
  }
}

export async function generateArchitectureDiagramPrompt(repoRoot: string, engine: ContractEngine): Promise<void> {
  const format = await vscode.window.showQuickPick(
    [
      { label: "Mermaid (.mmd)", description: "Inline [glob/**] node mappings", value: "mermaid" as const },
      { label: "Draw.io (.drawio)", description: "XML diagram editable in Draw.io", value: "drawio" as const }
    ],
    { placeHolder: "Select generated architecture diagram format" }
  );
  if (!format) return;
  try {
    const generated = await engine.generateArchitecture(repoRoot, { format: format.value, depth: 2 });
    const relOut = format.value === "drawio" ? "docs/architecture.drawio" : "docs/architecture.mmd";
    const absOut = path.join(repoRoot, relOut);
    if (!(await confirmOverwriteIfExists(absOut, relOut))) return;
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await fs.writeFile(absOut, generated.content, "utf8");
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absOut));
    await vscode.window.showTextDocument(doc);
    void vscode.window.showInformationMessage(
      `Generated ${relOut} with ${generated.nodes.length} module(s) and ${generated.edges.length} edge(s).`
    );
  } catch (error) {
    void vscode.window.showErrorMessage(`Could not generate architecture diagram: ${errorMessage(error)}`);
  }
}

export async function applyPresetTemplate(repoRoot: string): Promise<void> {
  const picked = await vscode.window.showQuickPick(
    CONTRACT_PRESETS.map((p) => ({ label: p.title, description: p.description, preset: p })),
    { placeHolder: "Choose a contract preset template" }
  );
  if (!picked) return;
  const { preset } = picked;
  const relPath = `.intent/${preset.id}.yaml`;
  const filePath = path.join(repoRoot, ".intent", `${preset.id}.yaml`);
  if (!(await confirmOverwriteIfExists(filePath, relPath))) return;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const yamlContent = [
    `name: ${preset.id}`,
    `intent: "${preset.title}"`,
    `scope:`,
    `  modify:`,
    ...preset.scope.modify.map((m) => `    - "${m}"`),
    `  read_only:`,
    ...preset.scope.read_only.map((r) => `    - "${r}"`),
    `forbid:`,
    ...preset.forbid.map((f) => `  - ${f}`),
    `allow_exceptions: false`,
    ""
  ].join("\n");
  await fs.writeFile(filePath, yamlContent, "utf8");
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  await vscode.window.showTextDocument(doc);
}

export async function confirmDestructiveAction(message: string, actionLabel: string): Promise<boolean> {
  const shouldConfirm = vscode.workspace.getConfiguration("intentContract").get<boolean>("confirmDestructiveActions", true);
  if (!shouldConfirm) return true;
  const answer = await vscode.window.showWarningMessage(message, { modal: true }, actionLabel);
  return answer === actionLabel;
}

async function confirmOverwriteIfExists(absPath: string, displayPath: string): Promise<boolean> {
  try {
    await fs.access(absPath);
  } catch {
    return true;
  }
  return confirmDestructiveAction(`"${displayPath}" already exists. Overwrite it?`, "Overwrite");
}

export async function exportComplianceReport(
  root: string,
  session: ContractSession,
  contract: Contract,
  changes: FileChange[],
  findings: Finding[],
  codeowners?: CodeownersInput
): Promise<void> {
  try {
    const allWaivers = await readWaiversForContract(root, contract.allow_exceptions, true);
    const reportPath = await generateComplianceReport({ root, session, contract, changes, findings, waivers: allWaivers, codeowners });
    const uri = vscode.Uri.file(reportPath);
    try {
      await vscode.commands.executeCommand("markdown.showPreview", uri);
    } catch {
      const doc = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(doc);
    }
    void vscode.window.showInformationMessage(`Exported session compliance report to ${path.relative(root, reportPath)}.`);
  } catch (err) {
    void vscode.window.showErrorMessage(`Could not generate compliance report: ${errorMessage(err)}`);
  }
}

export async function openReportIssueUrl(context: vscode.ExtensionContext): Promise<void> {
  const extVersion = (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? packageManifest.version;
  const vsVersion = vscode.version;
  const osPlatform = `${process.platform} ${process.arch}`;
  const title = encodeURIComponent("[Bug]: ");
  const body = encodeURIComponent(
    `### Description\n<!-- Describe the issue or question -->\n\n### Steps to Reproduce\n1. \n2. \n\n### Environment\n- **Intent Contract:** v${extVersion}\n- **VS Code:** ${vsVersion}\n- **OS:** ${osPlatform}\n`
  );
  const url = `https://github.com/anilkumar4/intent-contract-vs-ext/issues/new?title=${title}&body=${body}`;
  await vscode.env.openExternal(vscode.Uri.parse(url));
}
