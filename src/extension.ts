import * as vscode from "vscode";
import packageManifest from "../package.json";
import path from "node:path";
import fs from "node:fs/promises";
import { createDefaultContract } from "./contract/template";
import { discoverContracts, loadContract, loadEffectiveContractFromTree } from "./contract/loader";
import type { Contract } from "./contract/schema";
import { ContractEngine } from "./core/engine";
import { detectFindingsForWorkspaceDetailed } from "./detectors";
import { renderArchitectureDriftDiagram, type ArchitectureAnalysis } from "./detectors/architectureDrift";
import type { FileChange, Finding } from "./detectors/types";
import { diffTrees } from "./git/diff";
import { createWorkingTreeSnapshot, type SnapshotMode } from "./git/snapshot";
import { findRepositoryRoot, gitBuffer } from "./git/cli";
import { ensurePolicyBaselineRef, policyTreeHash, revertIntentFile, revertIntentHunk, revertIntentSymbol } from "./runtime/contracts";
import { saveCheckpoint, listCheckpoints, rollbackToCheckpoint } from "./git/checkpoints";
import { readSession, type ContractSession } from "./state/session";
import { extendWaiverTtl, filterActiveFindings, readCodeowners, readWaiversForContract, revokeWaiver, type Waiver } from "./state/waivers";
import { generatePrContractSummary } from "./state/prSummary";
import { writeViolationSummary } from "./state/violations";
import { copyFindingsForAgent, openFindingDiff, revertFindingFile, waiveFinding, type ActionContext } from "./ui/actions";
import { BaselineContentProvider } from "./ui/baselineContentProvider";
import { FindingDiagnostics } from "./ui/diagnostics";
import { ContractStatusBar } from "./ui/statusBar";
import { FindingsTreeProvider, type FindingsGroupMode } from "./ui/treeView";
import { PulseTreeProvider, SessionScopeTreeProvider, WaiversDebtTreeProvider } from "./ui/sidebarViews";
import { IntentFileDecorationProvider } from "./ui/fileDecorations";
import { IntentGutterDecorator } from "./ui/gutterDecorations";
import { IntentContractHoverProvider } from "./ui/hoverProvider";
import { registerChatAndLmIntegration } from "./ui/chatIntegration";
import { CONTRACT_PRESETS } from "./ui/presets";
import { VisualContractBuilderPanel } from "./ui/visualBuilder";
import { MissionControlDashboardPanel } from "./ui/dashboard";
import { ArchitectureInspectorPanel } from "./ui/architectureInspector";
import { addSymbolToScope, addFileToScope, markFileReadOnly } from "./ui/scopeHelpers";
import { IntentContractCodeLensProvider } from "./ui/codeLens";
import { IntentContractCodeActionProvider } from "./ui/quickFix";
import { createScopedWorkspaceWatcher } from "./ui/fileWatcher";
import { showStatusMenu } from "./ui/statusMenu";
import { generateComplianceReport } from "./state/report";
import { syncActiveContractToAgents, clearActiveContractFromAgents } from "./config/agentSync";
import { configureAgentIntegrations, type AgentIntegration } from "./config/agentConfig";

let output: vscode.OutputChannel;
const engine = new ContractEngine();
let root: string | undefined;
let session: ContractSession | undefined;
let contract: Contract | undefined;
let findings: Finding[] = [];
let changes: FileChange[] = [];
let waivers = new Map<string, Waiver>();
let latestCodeowners: Set<string> | undefined;
let latestArchitectureAnalysis: ArchitectureAnalysis | undefined;
let checkRunning = false;
let checkQueued = false;
let queuedResolvers: Array<() => void> = [];
let checkTimer: ReturnType<typeof setTimeout> | undefined;
let statusBar: ContractStatusBar;
let treeProvider: FindingsTreeProvider;
let sessionTreeProvider: SessionScopeTreeProvider;
let waiversTreeProvider: WaiversDebtTreeProvider;
let pulseTreeProvider: PulseTreeProvider;
let fileDecorationProvider: IntentFileDecorationProvider;
let gutterDecorator: IntentGutterDecorator;
let diagnostics: FindingDiagnostics;
let codeLensProvider: IntentContractCodeLensProvider;
let architecturePreviewText = "";
let architecturePreviewEmitter: vscode.EventEmitter<vscode.Uri>;
let architecturePreviewUri: vscode.Uri;
let extensionContext: vscode.ExtensionContext | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  extensionContext = context;
  const configuredWasmDir = vscode.workspace.getConfiguration("intentContract").get<string>("treeSitterWasmDir", "");
  if (configuredWasmDir) {
    process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR = configuredWasmDir;
  }
  output = vscode.window.createOutputChannel("Intent Contract");
  statusBar = new ContractStatusBar();
  treeProvider = new FindingsTreeProvider();
  sessionTreeProvider = new SessionScopeTreeProvider();
  waiversTreeProvider = new WaiversDebtTreeProvider();
  pulseTreeProvider = new PulseTreeProvider();
  fileDecorationProvider = new IntentFileDecorationProvider();
  gutterDecorator = new IntentGutterDecorator();
  diagnostics = new FindingDiagnostics();
  context.subscriptions.push(
    output,
    statusBar,
    treeProvider,
    sessionTreeProvider,
    waiversTreeProvider,
    pulseTreeProvider,
    fileDecorationProvider,
    gutterDecorator,
    diagnostics
  );
  architecturePreviewEmitter = new vscode.EventEmitter<vscode.Uri>();
  architecturePreviewUri = vscode.Uri.parse("intent-contract-architecture:/architecture-drift-preview.md");
  context.subscriptions.push(
    architecturePreviewEmitter,
    vscode.workspace.registerTextDocumentContentProvider("intent-contract-architecture", {
      onDidChange: architecturePreviewEmitter.event,
      provideTextDocumentContent: () => architecturePreviewText
    })
  );

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider("intentContractSession", sessionTreeProvider),
    vscode.window.registerTreeDataProvider("intentContractFindings", treeProvider),
    vscode.window.registerTreeDataProvider("intentContractWaivers", waiversTreeProvider),
    vscode.window.registerTreeDataProvider("intentContractPulse", pulseTreeProvider),
    vscode.window.registerFileDecorationProvider(fileDecorationProvider),
    vscode.languages.registerHoverProvider(
      { scheme: "file" },
      new IntentContractHoverProvider(() => ({
        root,
        contract,
        findings: filterActiveFindings(findings, waivers, Date.now(), contract, latestCodeowners)
      }))
    )
  );
  registerChatAndLmIntegration(context, engine, () => root, () => runCheck("strict"));

  codeLensProvider = new IntentContractCodeLensProvider(() => ({
    root,
    session,
    contract,
    findings,
    waivers
  }));
  context.subscriptions.push(
    codeLensProvider,
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, codeLensProvider),
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file" },
      new IntentContractCodeActionProvider({
        getRoot: () => root,
        getFindings: () => findings
      }),
      {
        providedCodeActionKinds: IntentContractCodeActionProvider.providedCodeActionKinds
      }
    )
  );

  const provider = new BaselineContentProvider(
    () => root,
    () => session
  );
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider("intent-baseline", provider));

  const actionContext: ActionContext = {
    getRoot: () => root,
    getSession: () => session,
    getChanges: () => changes,
    getFindings: () => findings,
    getWaivers: () => waivers,
    getAllowExceptions: () => contract?.allow_exceptions ?? false,
    getContract: () => contract,
    refresh: () => runCheck()
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("intentContract.start", () => startContract()),
    vscode.commands.registerCommand("intentContract.stop", () => stopContract()),
    vscode.commands.registerCommand("intentContract.recheck", () => runCheck()),
    vscode.commands.registerCommand("intentContract.createTemplate", () => createTemplate()),
    vscode.commands.registerCommand("intentContract.copyViolations", () => copyFindingsForAgent(actionContext)),
    vscode.commands.registerCommand("intentContract.configureAgents", () => configureAgents(context)),
    vscode.commands.registerCommand("intentContract.exportArchitectureDrift", () => exportArchitectureDriftDiagram()),
    vscode.commands.registerCommand("intentContract.openDiff", async (value?: unknown) => openFindingDiff(unwrapFinding(value) ?? await chooseCurrentFinding(), actionContext)),
    vscode.commands.registerCommand("intentContract.openGuide", () => openVibeCodingGuide(context)),
    vscode.commands.registerCommand("intentContract.visualBuilder", () => {
      return VisualContractBuilderPanel.createOrShow(
        context.extensionUri,
        async (name) => {
          await startContractByName(name);
        },
        () => ({
          modifiedFiles: changes.map((c) => (c.newFile ?? c.file).replace(/\\/g, "/")),
          currentScope: contract ? { modify: contract.scope.modify, read_only: contract.scope.read_only } : undefined
        })
      );
    }),
    vscode.commands.registerCommand("intentContract.openWalkthrough", () => {
      return vscode.commands.executeCommand("workbench.action.openWalkthrough", "anilkumar4.intent-contract#intentContractWalkthrough", false);
    }),
    vscode.commands.registerCommand("intentContract.openDashboard", () => {
      return MissionControlDashboardPanel.createOrShow(
        context.extensionUri,
        () => ({
          root,
          session,
          contract,
          findings,
          changes,
          waivers
        }),
        async () => {
          await runCheck();
        },
        async () => {
          if (!root) return;
          const preview = await engine.previewRevertOutOfScope(root);
          if (preview.scopeFiles.length === 0) {
            void vscode.window.showInformationMessage(
              preview.skippedNonScopeFiles.length > 0
                ? `No out-of-scope files to revert. ${preview.skippedNonScopeFiles.length} in-scope file(s) have non-scope findings requiring targeted fixes.`
                : "No active out-of-scope files to revert."
            );
            return;
          }
          const listed = preview.scopeFiles.slice(0, 10).map((f) => `• ${f}`).join("\n");
          const overflow = preview.scopeFiles.length > 10 ? `\n…and ${preview.scopeFiles.length - 10} more file(s).` : "";
          const preservedNote = preview.skippedNonScopeFiles.length > 0
            ? `\n\nPreserved (not reverted): ${preview.skippedNonScopeFiles.length} in-scope file(s) with non-scope findings.`
            : "";
          const confirm = await vscode.window.showWarningMessage(
            `Revert ${preview.scopeFiles.length} out-of-scope file(s) to baseline?\n\n${listed}${overflow}${preservedNote}`,
            { modal: true },
            "Revert Files"
          );
          if (confirm !== "Revert Files") return;
          const result = await engine.revertOutOfScope(root, preview.scopeFiles);
          await runCheck("strict");
          void vscode.window.showInformationMessage(`Reverted ${result.reverted.length} out-of-scope file(s) to baseline.`);
        },
        async () => {
          await stopContract();
        }
      );
    }),
    vscode.commands.registerCommand("intentContract.archInit", async () => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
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
    }),
    vscode.commands.registerCommand("intentContract.visualizeArchitecture", async () => {
      if (!latestArchitectureAnalysis && root && session && contract?.architecture && contract.forbid.includes("architecture_drift")) {
        await runCheck("strict");
      }
      return ArchitectureInspectorPanel.createOrShow(
        context.extensionUri,
        () => ({
          root,
          session,
          contract,
          analysis: latestArchitectureAnalysis,
          diagramPath: contract?.architecture?.diagram
        }),
        async () => {
          await runCheck();
        },
        async (file: string) => {
          if (root) {
            await revertIntentFile(root, file);
            await runCheck();
          }
        }
      );
    }),
    vscode.commands.registerCommand("intentContract.addSymbolToScope", async (symbolArg?: string) => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
      await addSymbolToScope(repoRoot, () => session, async () => {
        await reloadActiveContractAndSync(repoRoot);
      }, typeof symbolArg === "string" ? symbolArg : undefined);
    }),
    vscode.commands.registerCommand("intentContract.addFileToScope", async (uriArg?: vscode.Uri) => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
      await addFileToScope(repoRoot, () => session, async () => {
        await reloadActiveContractAndSync(repoRoot);
      }, uriArg instanceof vscode.Uri ? uriArg : undefined);
    }),
    vscode.commands.registerCommand("intentContract.markFileReadOnly", async (uriArg?: vscode.Uri) => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
      await markFileReadOnly(repoRoot, () => session, async () => {
        await reloadActiveContractAndSync(repoRoot);
      }, uriArg instanceof vscode.Uri ? uriArg : undefined);
    }),
    vscode.commands.registerCommand("intentContract.revertFile", async (value?: unknown) => revertFindingFile(unwrapFinding(value) ?? await chooseCurrentFinding(), actionContext)),
    vscode.commands.registerCommand("intentContract.revertHunk", async (value?: unknown) => {
      const target = unwrapFinding(value) ?? await chooseCurrentFinding();
      if (!target || !root) return;
      try {
        const reverted = await revertIntentHunk(root, target.file, target.line ?? 1);
        if (!reverted) {
          void vscode.window.showWarningMessage(`No matching hunk found at ${target.file}:${target.line ?? 1}. Use Revert File if needed.`);
          return;
        }
        await runCheck("strict");
        void vscode.window.showInformationMessage(`Reverted hunk at ${target.file}:${target.line ?? 1} to baseline.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not revert hunk: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.restoreSymbol", async (value?: unknown) => {
      const target = unwrapFinding(value) ?? await chooseCurrentFinding();
      if (!target || !root) return;
      try {
        const res = await revertIntentSymbol(root, target.file, target.line ?? 1);
        if (!res.restored) {
          void vscode.window.showWarningMessage(`No AST symbol change found at ${target.file}:${target.line ?? 1}. Try Revert Hunk instead.`);
          return;
        }
        await runCheck("strict");
        void vscode.window.showInformationMessage(`Restored symbol "${res.symbolName ?? "symbol"}" (${res.action ?? "replaced"}) in ${target.file}.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not restore symbol: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.groupFindings", async () => {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "By File", mode: "file" as FindingsGroupMode },
          { label: "By Severity", mode: "severity" as FindingsGroupMode },
          { label: "By Detector", mode: "detector" as FindingsGroupMode },
          { label: "By Persona (Architect / QA / Dev)", mode: "persona" as FindingsGroupMode }
        ],
        { placeHolder: "Group Intent Contract Findings" }
      );
      if (choice) treeProvider.setGroupMode(choice.mode);
    }),
    vscode.commands.registerCommand("intentContract.filterFindings", async () => {
      const text = await vscode.window.showInputBox({
        prompt: "Filter findings by file, message, detector, or severity (leave empty to clear)",
        value: treeProvider.getFilterText()
      });
      if (text !== undefined) treeProvider.setFilterText(text);
    }),
    vscode.commands.registerCommand("intentContract.saveCheckpoint", async () => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
      const name = await vscode.window.showInputBox({
        prompt: "Enter a name for this baseline checkpoint (e.g., after-schema)",
        placeHolder: "step-1-complete"
      });
      if (!name) return;
      try {
        const info = await saveCheckpoint(repoRoot, name, contract?.scope.read_only ?? []);
        void vscode.window.showInformationMessage(`Saved checkpoint "${info.name}" (${info.treeHash.slice(0, 8)}).`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not save checkpoint: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.rollbackCheckpoint", async () => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
      const items = await listCheckpoints(repoRoot);
      if (items.length === 0) {
        void vscode.window.showInformationMessage("No saved Intent Contract checkpoints found.");
        return;
      }
      const picked = await vscode.window.showQuickPick(
        items.map((c) => ({ label: c.name, description: c.treeHash.slice(0, 12) })),
        { placeHolder: "Choose checkpoint to roll back to" }
      );
      if (!picked) return;
      try {
        const res = await rollbackToCheckpoint(repoRoot, picked.label, contract?.scope.read_only ?? []);
        await runCheck("strict");
        void vscode.window.showInformationMessage(`Rolled back ${res.reverted.length} file(s) to checkpoint "${picked.label}".`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Rollback failed: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.copyPrSummary", async () => {
      if (!session || !contract) {
        void vscode.window.showWarningMessage("Start an Intent Contract session first.");
        return;
      }
      const markdown = generatePrContractSummary(session, contract, findings, waivers);
      await vscode.env.clipboard.writeText(markdown);
      void vscode.window.showInformationMessage("PR Contract Summary copied to clipboard.");
    }),
    vscode.commands.registerCommand("intentContract.scmPreCommitCheck", async () => {
      if (!root || !session) {
        void vscode.window.showWarningMessage("No active Intent Contract session.");
        return;
      }
      try {
        const res = await engine.check(root, { index: true, snapshotMode: "strict" });
        if (res.passed) {
          void vscode.window.showInformationMessage(`Intent Contract pre-commit check PASSED (${res.warningCount} warning(s)).`);
        } else {
          void vscode.window.showErrorMessage(`Intent Contract pre-commit check FAILED: ${res.errorCount} error(s), ${res.warningCount} warning(s).`);
        }
      } catch (err) {
        void vscode.window.showErrorMessage(`Pre-commit check failed: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.revokeWaiver", async (item?: { waiverId?: string }) => {
      if (!root || !item?.waiverId) return;
      const removed = await revokeWaiver(root, item.waiverId);
      if (removed) {
        await runCheck("strict");
        void vscode.window.showInformationMessage(`Revoked waiver ${item.waiverId.slice(0, 8)}.`);
      }
    }),
    vscode.commands.registerCommand("intentContract.extendWaiver", async (item?: { waiverId?: string }) => {
      if (!root || !item?.waiverId) return;
      const updated = await extendWaiverTtl(root, item.waiverId, 24);
      if (updated) {
        await runCheck("strict");
        void vscode.window.showInformationMessage(`Extended waiver ${item.waiverId.slice(0, 8)} by 24 hours.`);
      }
    }),
    vscode.commands.registerCommand("intentContract.applyPreset", async () => {
      const repoRoot = root ?? await workspaceRepositoryRoot();
      if (!repoRoot) return;
      const picked = await vscode.window.showQuickPick(
        CONTRACT_PRESETS.map((p) => ({ label: p.title, description: p.description, preset: p })),
        { placeHolder: "Choose a contract preset template" }
      );
      if (!picked) return;
      const { preset } = picked;
      const filePath = path.join(repoRoot, ".intent", `${preset.id}.yaml`);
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
    }),
    vscode.commands.registerCommand("intentContract.waiveFinding", (value?: unknown) => waiveFinding(unwrapFinding(value), actionContext)),
    vscode.commands.registerCommand("intentContract.exportReport", async () => {
      if (!root || !session || !contract) {
        void vscode.window.showWarningMessage("Start an Intent Contract session before exporting a compliance report.");
        return;
      }
      try {
        const allWaivers = await readWaiversForContract(root, contract.allow_exceptions, true);
        const reportPath = await generateComplianceReport({
          root,
          session,
          contract,
          changes,
          findings,
          waivers: allWaivers
        });
        const uri = vscode.Uri.file(reportPath);
        try {
          await vscode.commands.executeCommand("markdown.showPreview", uri);
        } catch {
          const doc = await vscode.workspace.openTextDocument(uri);
          await vscode.window.showTextDocument(doc);
        }
        void vscode.window.showInformationMessage(`Exported session compliance report to ${path.relative(root, reportPath)}.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not generate compliance report: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.reportIssue", async () => {
      const extVersion = (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? packageManifest.version;
      const vsVersion = vscode.version;
      const osPlatform = `${process.platform} ${process.arch}`;
      const title = encodeURIComponent("[Bug]: ");
      const body = encodeURIComponent(
        `### Description\n<!-- Describe the issue or question -->\n\n### Steps to Reproduce\n1. \n2. \n\n### Environment\n- **Intent Contract:** v${extVersion}\n- **VS Code:** ${vsVersion}\n- **OS:** ${osPlatform}\n`
      );
      const url = `https://github.com/anilkumar4/intent-contract-vs-ext/issues/new?title=${title}&body=${body}`;
      await vscode.env.openExternal(vscode.Uri.parse(url));
    }),
    vscode.commands.registerCommand("intentContract.statusClick", () => showStatusMenu({
      session,
      contract,
      findings,
      waivers,
      onStart: () => startContract(),
      onStop: () => stopContract(),
      onRecheck: () => runCheck("strict"),
      onCopyViolations: () => copyFindingsForAgent(actionContext),
      onOpenVisualBuilder: () => {
        if (extensionContext) {
          void VisualContractBuilderPanel.createOrShow(extensionContext.extensionUri, async (name) => {
            await startContractByName(name);
          });
        }
      },
      onOpenGuide: () => extensionContext ? openVibeCodingGuide(extensionContext) : Promise.resolve()
    }))
  );

  const scheduleCheck = (): void => {
    const config = vscode.workspace.getConfiguration("intentContract");
    if (config.get<boolean>("autoCheck", true) === false) return;
    const debounceMs = config.get<number>("debounce", 300);
    if (checkTimer) clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      checkTimer = undefined;
      void runCheck("fast");
    }, debounceMs);
  };
  const scopedWatcher = createScopedWorkspaceWatcher({
    isIgnored,
    onEvent: scheduleCheck
  });
  context.subscriptions.push(
    scopedWatcher,
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (!isIgnored(document.uri)) scheduleCheck();
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!editor || editor.document.uri.scheme !== "file") return;
      gutterDecorator.applyToEditor(editor);
      void syncActiveWorkspaceFolder(editor.document.uri);
    }),
    new vscode.Disposable(() => {
      if (checkTimer) clearTimeout(checkTimer);
    })
  );

  await restoreSession();

  const extensionVersion = (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? packageManifest.version;
  const lastSeenVersion = context.globalState.get<string>("lastSeenGuideVersion");
  if (lastSeenVersion !== extensionVersion) {
    void context.globalState.update("lastSeenGuideVersion", extensionVersion);
    void vscode.window.showInformationMessage(
      `Welcome to Intent Contract v${extensionVersion}! Guard your workspace during vibe coding with autonomous agents.`,
      "Open Walkthrough",
      "Visual Contract Builder",
      "Open Guide"
    ).then(async (action) => {
      if (action === "Open Walkthrough") {
        await vscode.commands.executeCommand("workbench.action.openWalkthrough", "anilkumar4.intent-contract#intentContractWalkthrough", false);
      } else if (action === "Visual Contract Builder") {
        await VisualContractBuilderPanel.createOrShow(context.extensionUri, async (name) => {
          await startContractByName(name);
        });
      } else if (action === "Open Guide") {
        await openVibeCodingGuide(context);
      }
    });
  }
}

export function deactivate(): void {
  if (checkTimer) clearTimeout(checkTimer);
}

async function openVibeCodingGuide(context: vscode.ExtensionContext): Promise<void> {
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

async function startContract(): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
  if (await readSession(repoRoot)) {
    void vscode.window.showWarningMessage("A contract session is already active. Stop it before starting a replacement baseline.");
    return;
  }
  const files = await discoverContracts(repoRoot);
  if (files.length === 0) {
    const choice = await vscode.window.showInformationMessage(
      "No contract YAML files were found in .intent/.",
      "Visual Contract Builder",
      "Create Contract From Template",
      "Open Vibe Coding Guide"
    );
    if (choice === "Visual Contract Builder" && extensionContext) {
      await VisualContractBuilderPanel.createOrShow(extensionContext.extensionUri, async (name) => {
        await startContractByName(name);
      });
    } else if (choice === "Create Contract From Template") {
      await createTemplate();
    } else if (choice === "Open Vibe Coding Guide" && extensionContext) {
      await openVibeCodingGuide(extensionContext);
    }
    return;
  }
  let selected = files[0];
  if (files.length > 1) {
    const options = await Promise.all(files.map(async (filePath) => {
      try {
        const loaded = await loadContract(filePath);
        return { label: loaded.name, description: path.relative(repoRoot, filePath).replace(/\\/g, "/"), filePath };
      } catch {
        return { label: path.basename(filePath), description: "Invalid contract", filePath };
      }
    }));
    const choice = await vscode.window.showQuickPick(options, { placeHolder: "Choose the contract to start" });
    if (!choice) return;
    selected = choice.filePath;
  }

  let selectedContract: Contract;
  try {
    selectedContract = await loadContract(selected);
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
    return;
  }

  let started;
  try {
    started = await engine.startSession(repoRoot, selectedContract.name);
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
    return;
  }

  root = repoRoot;
  session = started.session;
  contract = started.contract;
  await syncActiveContractToAgents(repoRoot, started.contract);
  void vscode.window.showInformationMessage(`Started contract "${started.contract.name}" from the current working tree.`);
  await runCheck("strict");
  codeLensProvider?.refresh();
}

async function startContractByName(name: string): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
  if (await readSession(repoRoot)) {
    void vscode.window.showWarningMessage("A contract session is already active. Stop it before starting a replacement baseline.");
    return;
  }
  const files = await discoverContracts(repoRoot);
  const sanitized = name.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  const matched = files.find((f) => {
    const base = path.basename(f, path.extname(f)).toLowerCase();
    return base === name.toLowerCase() || base === sanitized;
  });
  if (!matched) {
    void vscode.window.showErrorMessage(`Contract "${name}" was not found in .intent/.`);
    return;
  }

  let selectedContract: Contract;
  try {
    selectedContract = await loadContract(matched);
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
    return;
  }

  let started;
  try {
    started = await engine.startSession(repoRoot, selectedContract.name);
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
    return;
  }

  root = repoRoot;
  session = started.session;
  contract = started.contract;
  await syncActiveContractToAgents(repoRoot, started.contract);
  void vscode.window.showInformationMessage(`Started contract "${started.contract.name}" from the current working tree.`);
  await runCheck("strict");
  codeLensProvider?.refresh();
}

async function reloadActiveContractAndSync(repoRoot: string): Promise<void> {
  const savedSession = await readSession(repoRoot);
  if (savedSession) {
    session = await ensurePolicyBaselineRef(repoRoot, savedSession);
    contract = await loadContractFromBaseline(repoRoot, session);
    await syncActiveContractToAgents(repoRoot, contract);
  }
  await runCheck();
  codeLensProvider?.refresh();
}

async function stopContract(): Promise<void> {
  if (!root || !session) {
    statusBar.update(undefined, []);
    return;
  }
  const activeRoot = root;
  await engine.stopSession(activeRoot);
  await clearActiveContractFromAgents(activeRoot);
  session = undefined;
  contract = undefined;
  changes = [];
  findings = [];
  waivers = new Map();
  latestArchitectureAnalysis = undefined;
  diagnostics.update(undefined, []);
  fileDecorationProvider.update({ root: undefined, contract: undefined, findings: [] });
  gutterDecorator.update({ root: undefined, findings: [], changes: [] });
  treeProvider.setState(false, [], waivers);
  sessionTreeProvider.update({ findings: [], waivers: new Map() });
  waiversTreeProvider.update({ findings: [], waivers: new Map() });
  pulseTreeProvider.update({ findings: [], waivers: new Map() });
  statusBar.update(undefined, []);
  if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
  if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
  codeLensProvider?.refresh();
  void vscode.window.showInformationMessage("Stopped the active Intent Contract.");
}

async function createTemplate(): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
  try {
    const filePath = await createDefaultContract(repoRoot);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(document);
    void vscode.window.showInformationMessage("Created .intent/default.yaml. Edit it, then start the contract.");
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
  }
}

async function configureAgents(context: vscode.ExtensionContext): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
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

let nextCheckMode: SnapshotMode = "strict";

async function runCheck(mode: SnapshotMode = "strict"): Promise<void> {
  if (mode === "strict") nextCheckMode = "strict";
  else if (!checkQueued) nextCheckMode = "fast";
  checkQueued = true;
  if (checkRunning) {
    return new Promise<void>((resolve) => {
      queuedResolvers.push(resolve);
    });
  }
  checkRunning = true;
  try {
    while (checkQueued) {
      checkQueued = false;
      const runMode = nextCheckMode;
      nextCheckMode = "strict";
      const currentResolvers = queuedResolvers;
      queuedResolvers = [];
      await performCheck(runMode);
      for (const resolve of currentResolvers) resolve();
    }
  } finally {
    checkRunning = false;
    const remaining = queuedResolvers;
    queuedResolvers = [];
    for (const resolve of remaining) resolve();
  }
}

async function performCheck(snapshotMode: SnapshotMode = "strict"): Promise<void> {
  if (!root) {
    treeProvider?.setState(false, [], new Map());
    statusBar?.update(undefined, []);
    return;
  }
  const savedSession = await readSession(root);
  if (!savedSession) {
    if (session) {
      engine.sessions.clear(root);
      session = undefined;
      contract = undefined;
      changes = [];
      findings = [];
      waivers = new Map();
      latestArchitectureAnalysis = undefined;
          diagnostics.update(undefined, []);
      treeProvider?.setState(false, [], new Map());
      statusBar?.update(undefined, []);
      if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
      if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
      codeLensProvider?.refresh();
    }
    return;
  }
  const pinnedSession = (session && session.baselineTreeHash === savedSession.baselineTreeHash && session.originalBaselineRef === savedSession.originalBaselineRef)
    ? session
    : await ensurePolicyBaselineRef(root, savedSession);
  if (
    !session || !contract || policyTreeHash(session) !== policyTreeHash(pinnedSession) ||
    session.activeContract !== pinnedSession.activeContract
  ) {
    session = pinnedSession;
    contract = await loadContractFromBaseline(root, pinnedSession);
  } else {
    session = pinnedSession;
  }
  try {
    const totalStart = Date.now();
    const activePolicyTree = policyTreeHash(session);
    const snapshotStart = Date.now();
    const currentTreeHash = await createWorkingTreeSnapshot(root, contract.scope.read_only, { mode: snapshotMode });
    const snapshotMs = Date.now() - snapshotStart;

    const diffStart = Date.now();
    const diff = await diffTrees(root, activePolicyTree, currentTreeHash);
    const diffMs = Date.now() - diffStart;

    const detectStart = Date.now();
    const detailed = await detectFindingsForWorkspaceDetailed(root, activePolicyTree, diff, contract, session.activeContract);
    const detectMs = Date.now() - detectStart;

    const config = vscode.workspace.getConfiguration("intentContract");
    const localIgnored = config.get<string[]>("ignoredPaths", []);
    const localSeverityOverrides = config.get<Record<string, "error" | "warning">>("severityOverrides", {});
    if ((localIgnored && localIgnored.length > 0) || (localSeverityOverrides && Object.keys(localSeverityOverrides).length > 0)) {
      output.appendLine(
        "[Policy Parity Notice] Workspace settings intentContract.ignoredPaths / intentContract.severityOverrides " +
        "do not override baseline contract enforcement (to keep VS Code, CLI, MCP, and Git hooks aligned). " +
        "Configure 'ignore' or 'severity_overrides' inside the contract YAML instead."
      );
    }
    const filteredFindings = detailed.findings;
    const nextWaivers = await readWaiversForContract(root, contract.allow_exceptions);
    const nextCodeowners = contract.exceptions?.require_approver_codeowners ? await readCodeowners(root) : undefined;
    const active = filterActiveFindings(filteredFindings, nextWaivers, Date.now(), contract, nextCodeowners);
    const totalMs = Date.now() - totalStart;
    changes = diff.changes;
    findings = filteredFindings;
    waivers = nextWaivers;
    latestCodeowners = nextCodeowners;
    latestArchitectureAnalysis = (contract.architecture && contract.forbid.includes("architecture_drift"))
      ? detailed.architectureAnalysis
      : undefined;
    engine.sessions.update(root, {
      session,
      contract,
      findings: filteredFindings,
      changes: diff.changes,
      waivers: nextWaivers,
      architectureAnalysis: latestArchitectureAnalysis,
      lastCheckedTree: currentTreeHash,
      lastTimings: { snapshotMs, diffMs, detectMs, totalMs }
    });
    diagnostics.update(root, active, {
      contractFile: session.activeContract,
      diagramFile: contract.architecture?.diagram
    });
    fileDecorationProvider.update({ root, contract, findings: active });
    gutterDecorator.update({ root, findings: active, changes: diff.changes });
    treeProvider.setState(true, filteredFindings, nextWaivers, contract, nextCodeowners);
    sessionTreeProvider.update({ root, session, contract, findings: filteredFindings, waivers: nextWaivers, architectureAnalysis: latestArchitectureAnalysis });
    waiversTreeProvider.update({ root, session, contract, findings: filteredFindings, waivers: nextWaivers, architectureAnalysis: latestArchitectureAnalysis });
    pulseTreeProvider.update({ root, session, contract, findings: filteredFindings, waivers: nextWaivers, architectureAnalysis: latestArchitectureAnalysis });
    statusBar.update(contract.name, active);
    await writeViolationSummary(root, filteredFindings, nextWaivers, contract, nextCodeowners);

    if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
    if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
    codeLensProvider?.refresh();

    output.appendLine(
      `[${new Date().toISOString()}] Checked ${diff.changes.length} changed file(s); ${active.length} active finding(s) ` +
      `(mode=${snapshotMode}, snapshot=${snapshotMs}ms, diff=${diffMs}ms, detect=${detectMs}ms, total=${totalMs}ms).`
    );
  } catch (error) {
    const message = `Intent Contract check failed: ${errorMessage(error)}`;
    output.appendLine(message);
    void vscode.window.showErrorMessage(message);
  }
}

async function exportArchitectureDriftDiagram(): Promise<void> {
  if (!root || !session || !contract) {
    void vscode.window.showWarningMessage("Start an Intent Contract before exporting its architecture drift diagram.");
    return;
  }
  if (!contract.architecture || !contract.forbid.includes("architecture_drift")) {
    void vscode.window.showWarningMessage("The active contract does not enable architecture_drift.");
    return;
  }
  await runCheck("strict");
  try {
    const analysis = latestArchitectureAnalysis;
    if (!analysis || !analysis.graph.nodes.size) {
      throw new Error(analysis?.findings[0]?.message ?? "The architecture diagram contains no recognized nodes.");
    }
    const policyRef = contract.architecture.diagram ?? session.activeContract;
    const diagram = renderArchitectureDriftDiagram(analysis.graph, analysis.violations, policyRef);
    const outputPath = path.join(root, ".intent", ".architecture-drift.mmd");
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, diagram, "utf8");

    const fence = String.fromCharCode(96).repeat(3);
    architecturePreviewText = "# Architecture drift report\n\nOfficial policy: " + policyRef +
      "\n\n" + fence + "mermaid\n" + diagram + fence + "\n";
    architecturePreviewEmitter.fire(architecturePreviewUri);
    try {
      await vscode.commands.executeCommand("markdown.showPreview", architecturePreviewUri, vscode.ViewColumn.Beside);
    } catch {
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(outputPath));
      await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
    }
    void vscode.window.showInformationMessage(
      "Exported " + analysis.violations.length + " architecture violation(s) to .intent/.architecture-drift.mmd."
    );
  } catch (error) {
    void vscode.window.showErrorMessage("Could not export the architecture drift diagram: " + errorMessage(error));
  }
}

async function syncActiveWorkspaceFolder(uri: vscode.Uri): Promise<void> {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) return;
  let repoRoot: string;
  try {
    repoRoot = await findRepositoryRoot(folder.uri.fsPath);
  } catch {
    return;
  }
  if (root && engine.sessions.normalizeKey(repoRoot) === engine.sessions.normalizeKey(root)) return;
  root = repoRoot;
  engine.sessions.setActiveRoot(repoRoot);
  const cached = engine.sessions.get(repoRoot);
  if (cached?.session && cached.contract) {
    const nextCodeowners = cached.contract.exceptions?.require_approver_codeowners
      ? await readCodeowners(repoRoot)
      : undefined;
    if (engine.sessions.normalizeKey(root) !== engine.sessions.normalizeKey(repoRoot)) return;
    session = cached.session;
    contract = cached.contract;
    findings = cached.findings;
    changes = cached.changes;
    waivers = cached.waivers;
    latestCodeowners = nextCodeowners;
    latestArchitectureAnalysis = cached.architectureAnalysis;
    const active = filterActiveFindings(findings, waivers, Date.now(), contract, latestCodeowners);
    diagnostics.update(root, active, {
      contractFile: session.activeContract,
      diagramFile: contract.architecture?.diagram
    });
    fileDecorationProvider.update({ root, contract, findings: active });
    gutterDecorator.update({ root, findings: active, changes });
    treeProvider.setState(true, findings, waivers, contract, latestCodeowners);
    sessionTreeProvider.update({ root, session, contract, findings, waivers, architectureAnalysis: latestArchitectureAnalysis });
    waiversTreeProvider.update({ root, session, contract, findings, waivers, architectureAnalysis: latestArchitectureAnalysis });
    pulseTreeProvider.update({ root, session, contract, findings, waivers, architectureAnalysis: latestArchitectureAnalysis });
    statusBar.update(contract.name, active);
    codeLensProvider?.refresh();
    return;
  }
  await restoreSession();
}

async function restoreSession(): Promise<void> {
  const repoRoot = root ?? await workspaceRepositoryRoot(false);
  if (!repoRoot) return;
  root = repoRoot;
  engine.sessions.setActiveRoot(repoRoot);
  try {
    const existingSession = await readSession(repoRoot);
    const savedSession = existingSession ? await ensurePolicyBaselineRef(repoRoot, existingSession) : undefined;
    if (!savedSession) {
      session = undefined;
      contract = undefined;
      findings = [];
      changes = [];
      waivers = new Map();
      latestArchitectureAnalysis = undefined;
          diagnostics.update(undefined, []);
      statusBar.update(undefined, []);
      treeProvider.setState(false, [], new Map());
      return;
    }
    session = savedSession;
    contract = await loadContractFromBaseline(repoRoot, savedSession);
    await runCheck("strict");
  } catch (error) {
    output.appendLine(`Could not restore the saved contract session: ${errorMessage(error)}`);
    void vscode.window.showWarningMessage(`Could not restore the saved Intent Contract: ${errorMessage(error)}`);
  }
}

async function workspaceRepositoryRoot(showError = true): Promise<string | undefined> {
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

function isIgnored(uri: vscode.Uri): boolean {
  if (!root || uri.scheme !== "file") return true;
  const relative = path.relative(root, uri.fsPath).replace(/\\/g, "/");
  if (!relative || relative === ".." || relative.startsWith("../") || path.isAbsolute(relative)) return true;
  if (relative === ".intent/.violations.md" || relative === ".intent/.state.json" || relative.startsWith(".git/")) return true;
  const segments = relative.split("/");
  if (segments.some((part) => part === ".git" || part === "node_modules" || part === "dist" || part === "out" || part === "build")) {
    return true;
  }
  return false;
}

async function chooseCurrentFinding(): Promise<Finding | undefined> {
  const active = filterActiveFindings(findings, waivers, Date.now(), contract, latestCodeowners);
  if (active.length === 1) return active[0];
  if (active.length === 0) {
    void vscode.window.showInformationMessage("There are no active findings to open or revert.");
    return undefined;
  }
  const items = active.map((finding) => ({
    label: finding.file,
    description: `${finding.severity} · ${finding.detector} · ${finding.message}`,
    finding
  }));
  return (await vscode.window.showQuickPick(items, { placeHolder: "Choose a finding" }))?.finding;
}

function unwrapFinding(value: unknown): Finding | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const finding = "finding" in candidate ? candidate.finding : candidate;
  if (typeof finding !== "object" || finding === null) return undefined;
  const fields = finding as Record<string, unknown>;
  if (typeof fields.id !== "string" || typeof fields.file !== "string" || typeof fields.message !== "string") return undefined;
  return finding as Finding;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function loadContractFromBaseline(repoRoot: string, savedSession: ContractSession): Promise<Contract> {
  const policyTree = policyTreeHash(savedSession);
  const buffer = await gitBuffer(repoRoot, [
    "cat-file", "blob", `${policyTree}:${savedSession.activeContract}`
  ]);
  const effective = await loadEffectiveContractFromTree(repoRoot, policyTree, savedSession.activeContract, buffer.toString("utf8"));
  return effective.contract;
}

