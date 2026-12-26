import * as vscode from "vscode";
import path from "node:path";
import fs from "node:fs/promises";
import { clearActiveContractFromAgents, syncActiveContractToAgents } from "../config/agentSync";
import { discoverContracts, loadContract } from "../contract/loader";
import type { Contract } from "../contract/schema";
import { createDefaultContract } from "../contract/template";
import { ContractEngine } from "../core/engine";
import { detectFindingsForWorkspaceDetailed } from "../detectors";
import { renderArchitectureDriftDiagram, type ArchitectureAnalysis } from "../detectors/architectureDrift";
import type { FileChange, Finding } from "../detectors/types";
import { findRepositoryRoot } from "../git/cli";
import { diffTrees } from "../git/diff";
import { createWorkingTreeSnapshot, type SnapshotMode } from "../git/snapshot";
import { ensurePolicyBaselineRef, policyTreeHash } from "../runtime/contracts";
import { readSession, type ContractSession } from "../state/session";
import { writeViolationSummary } from "../state/violations";
import { filterActiveFindings, readCodeownersEntries, readWaiversForContract, type CodeownerRule, type Waiver } from "../state/waivers";
import { copyFindingsForAgent, type ActionContext } from "../ui/actions";
import { ArchitectureInspectorPanel } from "../ui/architectureInspector";
import { IntentContractCodeLensProvider } from "../ui/codeLens";
import { MissionControlDashboardPanel } from "../ui/dashboard";
import { FindingDiagnostics } from "../ui/diagnostics";
import { IntentFileDecorationProvider } from "../ui/fileDecorations";
import { IntentGutterDecorator } from "../ui/gutterDecorations";
import { PulseTreeProvider, SessionScopeTreeProvider, WaiversDebtTreeProvider } from "../ui/sidebarViews";
import { ContractStatusBar } from "../ui/statusBar";
import type { StatusMenuContext } from "../ui/statusMenu";
import { FindingsTreeProvider } from "../ui/treeView";
import { VisualContractBuilderPanel } from "../ui/visualBuilder";
import { WaiverCommentController } from "../ui/waiverComments";
import { confirmDestructiveAction, errorMessage, isIgnoredPath, loadContractFromBaseline, openVibeCodingGuide, workspaceRepositoryRoot } from "./helpers";

export interface RepoControllerState {
  root: string;
  session?: ContractSession;
  contract?: Contract;
  findings: Finding[];
  changes: FileChange[];
  waivers: Map<string, Waiver>;
  codeowners?: CodeownerRule[];
  architectureAnalysis?: ArchitectureAnalysis;
}

export class ExtensionController implements vscode.Disposable {
  readonly output: vscode.OutputChannel;
  readonly engine = new ContractEngine();
  readonly statusBar: ContractStatusBar;
  readonly treeProvider: FindingsTreeProvider;
  readonly sessionTreeProvider: SessionScopeTreeProvider;
  readonly waiversTreeProvider: WaiversDebtTreeProvider;
  readonly pulseTreeProvider: PulseTreeProvider;
  readonly fileDecorationProvider: IntentFileDecorationProvider;
  readonly gutterDecorator: IntentGutterDecorator;
  readonly diagnostics: FindingDiagnostics;
  readonly waiverComments: WaiverCommentController;
  readonly codeLensProvider: IntentContractCodeLensProvider;
  readonly architecturePreviewEmitter: vscode.EventEmitter<vscode.Uri>;
  readonly architecturePreviewUri: vscode.Uri;
  readonly repos = new Map<string, RepoControllerState>();

  private root: string | undefined;
  private session: ContractSession | undefined;
  private contract: Contract | undefined;
  private findings: Finding[] = [];
  private changes: FileChange[] = [];
  private waivers = new Map<string, Waiver>();
  private latestCodeowners: CodeownerRule[] | undefined;
  private latestArchitectureAnalysis: ArchitectureAnalysis | undefined;
  private checkRunning = false;
  private checkQueued = false;
  private queuedResolvers: Array<() => void> = [];
  private nextCheckMode: SnapshotMode = "strict";
  private checkTimer: ReturnType<typeof setTimeout> | undefined;
  private architecturePreviewText = "";
  private hasWarnedIgnoredOverrides = false;
  public onStateUpdated?: () => void;

  constructor(readonly context: vscode.ExtensionContext) {
    this.output = vscode.window.createOutputChannel("Intent Contract");
    this.statusBar = new ContractStatusBar();
    this.treeProvider = new FindingsTreeProvider();
    this.sessionTreeProvider = new SessionScopeTreeProvider();
    this.waiversTreeProvider = new WaiversDebtTreeProvider();
    this.pulseTreeProvider = new PulseTreeProvider();
    this.fileDecorationProvider = new IntentFileDecorationProvider();
    this.gutterDecorator = new IntentGutterDecorator();
    this.diagnostics = new FindingDiagnostics();
    this.waiverComments = new WaiverCommentController();
    this.architecturePreviewEmitter = new vscode.EventEmitter<vscode.Uri>();
    this.architecturePreviewUri = vscode.Uri.parse("intent-contract-architecture:/architecture-drift-preview.md");
    this.codeLensProvider = new IntentContractCodeLensProvider(() => ({
      root: this.root,
      session: this.session,
      contract: this.contract,
      findings: this.findings,
      waivers: this.waivers,
      codeowners: this.latestCodeowners
    }));
  }

  getDisposables(): vscode.Disposable[] {
    return [
      this.output,
      this.statusBar,
      this.treeProvider,
      this.sessionTreeProvider,
      this.waiversTreeProvider,
      this.pulseTreeProvider,
      this.fileDecorationProvider,
      this.gutterDecorator,
      this.diagnostics,
      this.waiverComments,
      this.architecturePreviewEmitter,
      this.codeLensProvider,
      this
    ];
  }

  getRoot(): string | undefined { return this.root; }
  getSession(): ContractSession | undefined { return this.session; }
  getContract(): Contract | undefined { return this.contract; }
  getFindings(): Finding[] { return this.findings; }
  getChanges(): FileChange[] { return this.changes; }
  getWaivers(): Map<string, Waiver> { return this.waivers; }
  getCodeowners(): CodeownerRule[] | undefined { return this.latestCodeowners; }
  getLatestArchitectureAnalysis(): ArchitectureAnalysis | undefined { return this.latestArchitectureAnalysis; }
  getArchitecturePreviewText(): string { return this.architecturePreviewText; }

  getActionContext(): ActionContext {
    return {
      getRoot: () => this.root,
      getSession: () => this.session,
      getChanges: () => this.changes,
      getFindings: () => this.findings,
      getWaivers: () => this.waivers,
      getAllowExceptions: () => this.contract?.allow_exceptions ?? false,
      getContract: () => this.contract,
      getCodeowners: () => this.latestCodeowners,
      refresh: () => this.runCheck()
    };
  }

  getHoverState(): { root: string | undefined; contract: Contract | undefined; findings: Finding[] } {
    return {
      root: this.root,
      contract: this.contract,
      findings: filterActiveFindings(this.findings, this.waivers, Date.now(), this.contract, this.latestCodeowners)
    };
  }

  getStatusMenuContext(): StatusMenuContext {
    return {
      session: this.session,
      contract: this.contract,
      findings: this.findings,
      waivers: this.waivers,
      codeowners: this.latestCodeowners,
      onStart: () => this.startContract(),
      onStop: () => this.stopContract(),
      onRecheck: () => this.runCheck("strict"),
      onCopyViolations: () => copyFindingsForAgent(this.getActionContext()),
      onOpenVisualBuilder: () => {
        void VisualContractBuilderPanel.createOrShow(this.context.extensionUri, async (name) => {
          await this.startContractByName(name);
        });
      },
      onOpenGuide: () => openVibeCodingGuide(this.context)
    };
  }

  isIgnored(uri: vscode.Uri): boolean {
    return isIgnoredPath(this.root, uri);
  }

  async resolveRepositoryRoot(showError = true): Promise<string | undefined> {
    return this.root ?? await workspaceRepositoryRoot(showError);
  }

  scheduleCheck(): void {
    const config = vscode.workspace.getConfiguration("intentContract");
    if (config.get<boolean>("autoCheck", true) === false) return;
    const rawDebounce = config.get<number>("debounce", 300);
    const debounceMs = Math.max(0, Number.isFinite(rawDebounce) ? rawDebounce : 300);
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => {
      this.checkTimer = undefined;
      void this.runCheck("fast");
    }, debounceMs);
  }

  public resetIgnoredOverridesWarning(): void {
    this.hasWarnedIgnoredOverrides = false;
  }

  dispose(): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
  }

  async startContract(): Promise<void> {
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
      if (choice === "Visual Contract Builder") {
        await VisualContractBuilderPanel.createOrShow(this.context.extensionUri, async (name) => {
          await this.startContractByName(name);
        });
      } else if (choice === "Create Contract From Template") {
        await this.createTemplate();
      } else if (choice === "Open Vibe Coding Guide") {
        await openVibeCodingGuide(this.context);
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
    await this.activateSelectedContract(repoRoot, selected);
  }

  async startContractByName(name: string): Promise<void> {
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
    await this.activateSelectedContract(repoRoot, matched);
  }

  private async activateSelectedContract(repoRoot: string, filePath: string): Promise<void> {
    let selectedContract: Contract;
    try {
      selectedContract = await loadContract(filePath);
    } catch (error) {
      void vscode.window.showErrorMessage(errorMessage(error));
      return;
    }
    let started;
    try {
      started = await this.engine.startSession(repoRoot, selectedContract.name);
    } catch (error) {
      void vscode.window.showErrorMessage(errorMessage(error));
      return;
    }
    this.root = repoRoot;
    this.session = started.session;
    this.contract = started.contract;
    await syncActiveContractToAgents(repoRoot, started.contract);
    void vscode.window.showInformationMessage(`Started contract "${started.contract.name}" from the current working tree.`);
    await this.runCheck("strict");
    this.codeLensProvider.refresh();
  }

  async reloadActiveContractAndSync(repoRoot: string): Promise<void> {
    const savedSession = await readSession(repoRoot);
    if (savedSession) {
      this.session = await ensurePolicyBaselineRef(repoRoot, savedSession);
      this.contract = await loadContractFromBaseline(repoRoot, this.session);
      await syncActiveContractToAgents(repoRoot, this.contract);
    }
    await this.runCheck();
    this.codeLensProvider.refresh();
  }

  async stopContract(): Promise<void> {
    if (!this.root || !this.session) {
      this.statusBar.update(undefined, []);
      return;
    }
    const label = this.contract?.name ?? this.session.activeContract;
    const confirmed = await confirmDestructiveAction(
      `Stop the active Intent Contract session "${label}"? This releases the current baseline snapshot.`,
      "Stop Session"
    );
    if (!confirmed) return;
    const activeRoot = this.root;
    await this.engine.stopSession(activeRoot);
    await clearActiveContractFromAgents(activeRoot);
    this.clearSessionStateAndUi(true);
    void vscode.window.showInformationMessage("Stopped the active Intent Contract.");
  }

  async createTemplate(): Promise<void> {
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

  async runCheck(mode: SnapshotMode = "strict"): Promise<void> {
    if (mode === "strict") this.nextCheckMode = "strict";
    else if (!this.checkQueued) this.nextCheckMode = "fast";
    this.checkQueued = true;
    if (this.checkRunning) {
      return new Promise<void>((resolve) => {
        this.queuedResolvers.push(resolve);
      });
    }
    this.checkRunning = true;
    try {
      while (this.checkQueued) {
        this.checkQueued = false;
        const runMode = this.nextCheckMode;
        this.nextCheckMode = "strict";
        const currentResolvers = this.queuedResolvers;
        this.queuedResolvers = [];
        await this.performCheck(runMode);
        for (const resolve of currentResolvers) resolve();
      }
    } finally {
      this.checkRunning = false;
      const remaining = this.queuedResolvers;
      this.queuedResolvers = [];
      for (const resolve of remaining) resolve();
    }
  }

  private async performCheck(snapshotMode: SnapshotMode = "strict"): Promise<void> {
    if (!this.root) {
      this.treeProvider.setState(false, [], new Map());
      this.statusBar.update(undefined, []);
      return;
    }
    const repoRoot = this.root;
    const savedSession = await readSession(repoRoot);
    if (!savedSession) {
      if (this.session) {
        this.engine.sessions.clear(repoRoot);
        this.clearSessionStateAndUi(true);
      }
      return;
    }
    const pinnedSession = (
      this.session &&
      this.session.baselineTreeHash === savedSession.baselineTreeHash &&
      this.session.originalBaselineRef === savedSession.originalBaselineRef
    )
      ? this.session
      : await ensurePolicyBaselineRef(repoRoot, savedSession);
    if (
      !this.session || !this.contract || policyTreeHash(this.session) !== policyTreeHash(pinnedSession) ||
      this.session.activeContract !== pinnedSession.activeContract
    ) {
      this.session = pinnedSession;
      this.contract = await loadContractFromBaseline(repoRoot, pinnedSession);
    } else {
      this.session = pinnedSession;
    }
    try {
      this.statusBar.setChecking(this.contract?.name ?? this.session?.activeContract);
      const totalStart = Date.now();
      const activePolicyTree = policyTreeHash(this.session);
      const snapshotStart = Date.now();
      const currentTreeHash = await createWorkingTreeSnapshot(repoRoot, this.contract.scope.read_only, { mode: snapshotMode });
      const snapshotMs = Date.now() - snapshotStart;

      const diffStart = Date.now();
      const diff = await diffTrees(repoRoot, activePolicyTree, currentTreeHash);
      const diffMs = Date.now() - diffStart;

      const detectStart = Date.now();
      const detailed = await detectFindingsForWorkspaceDetailed(repoRoot, activePolicyTree, diff, this.contract, this.session.activeContract);
      const detectMs = Date.now() - detectStart;

      this.warnOnIgnoredWorkspaceOverrides();
      const filteredFindings = detailed.findings;
      const nextWaivers = await readWaiversForContract(repoRoot, this.contract.allow_exceptions);
      const nextCodeowners = this.contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(repoRoot) : undefined;
      const active = filterActiveFindings(filteredFindings, nextWaivers, Date.now(), this.contract, nextCodeowners);
      const totalMs = Date.now() - totalStart;

      this.changes = diff.changes;
      this.findings = filteredFindings;
      this.waivers = nextWaivers;
      this.latestCodeowners = nextCodeowners;
      this.latestArchitectureAnalysis = (this.contract.architecture && this.contract.forbid.includes("architecture_drift"))
        ? detailed.architectureAnalysis
        : undefined;
      this.engine.sessions.update(repoRoot, {
        session: this.session,
        contract: this.contract,
        findings: filteredFindings,
        changes: diff.changes,
        waivers: nextWaivers,
        architectureAnalysis: this.latestArchitectureAnalysis,
        lastCheckedTree: currentTreeHash,
        lastTimings: { snapshotMs, diffMs, detectMs, totalMs }
      });
      this.applyActiveUi(repoRoot, this.session, this.contract, active);
      await writeViolationSummary(repoRoot, filteredFindings, nextWaivers, this.contract, nextCodeowners);

      if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
      if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
      this.codeLensProvider.refresh();
      this.onStateUpdated?.();

      this.output.appendLine(
        `[${new Date().toISOString()}] Checked ${diff.changes.length} changed file(s); ${active.length} active finding(s) ` +
        `(mode=${snapshotMode}, snapshot=${snapshotMs}ms, diff=${diffMs}ms, detect=${detectMs}ms, total=${totalMs}ms).`
      );
    } catch (error) {
      const message = `Intent Contract check failed: ${errorMessage(error)}`;
      this.statusBar.setError(message);
      this.output.appendLine(message);
      void vscode.window.showErrorMessage(message);
    }
  }

  private warnOnIgnoredWorkspaceOverrides(): void {
    const config = vscode.workspace.getConfiguration("intentContract");
    const localIgnored = config.get<string[]>("ignoredPaths", []);
    const localSeverityOverrides = config.get<Record<string, "error" | "warning">>("severityOverrides", {});
    const hasOverrides = (localIgnored && localIgnored.length > 0) || (localSeverityOverrides && Object.keys(localSeverityOverrides).length > 0);
    if (!hasOverrides) {
      this.hasWarnedIgnoredOverrides = false;
      return;
    }
    if (this.hasWarnedIgnoredOverrides) return;
    this.hasWarnedIgnoredOverrides = true;
    this.output.appendLine(
      "[Policy Parity Notice] Workspace settings intentContract.ignoredPaths / intentContract.severityOverrides " +
      "do not override baseline contract enforcement (to keep VS Code, CLI, MCP, and Git hooks aligned). " +
      "Configure 'ignore' or 'severity_overrides' inside the contract YAML instead."
    );
  }

  private applyActiveUi(repoRoot: string, activeSession: ContractSession, activeContract: Contract, active: Finding[]): void {
    const key = this.engine.sessions.normalizeKey(repoRoot);
    this.repos.set(key, {
      root: repoRoot,
      session: activeSession,
      contract: activeContract,
      findings: this.findings,
      changes: this.changes,
      waivers: this.waivers,
      codeowners: this.latestCodeowners,
      architectureAnalysis: this.latestArchitectureAnalysis
    });
    this.diagnostics.update(repoRoot, active, {
      contractFile: activeSession.activeContract,
      diagramFile: activeContract.architecture?.diagram
    });
    this.waiverComments.update(repoRoot, active);
    this.fileDecorationProvider.update({ root: repoRoot, contract: activeContract, findings: active });
    this.gutterDecorator.update({ root: repoRoot, findings: active, changes: this.changes });
    this.treeProvider.setState(true, this.findings, this.waivers, activeContract, this.latestCodeowners);
    this.sessionTreeProvider.update({ root: repoRoot, session: activeSession, contract: activeContract, findings: this.findings, waivers: this.waivers, codeowners: this.latestCodeowners, architectureAnalysis: this.latestArchitectureAnalysis });
    this.waiversTreeProvider.update({ root: repoRoot, session: activeSession, contract: activeContract, findings: this.findings, waivers: this.waivers, codeowners: this.latestCodeowners, architectureAnalysis: this.latestArchitectureAnalysis });
    this.pulseTreeProvider.update({ root: repoRoot, session: activeSession, contract: activeContract, findings: this.findings, waivers: this.waivers, codeowners: this.latestCodeowners, architectureAnalysis: this.latestArchitectureAnalysis });
    const activeRepoCount = [...this.repos.values()].filter((r) => Boolean(r.session)).length;
    this.statusBar.update(activeContract.name, active, Math.max(1, activeRepoCount));
    void vscode.commands.executeCommand("setContext", "intentContract.sessionActive", true);
  }

  private clearSessionStateAndUi(refreshPanels: boolean): void {
    if (this.root) {
      this.repos.delete(this.engine.sessions.normalizeKey(this.root));
    }
    this.session = undefined;
    this.contract = undefined;
    this.changes = [];
    this.findings = [];
    this.waivers = new Map();
    this.latestCodeowners = undefined;
    this.latestArchitectureAnalysis = undefined;
    void vscode.commands.executeCommand("setContext", "intentContract.sessionActive", false);
    this.diagnostics.update(undefined, []);
    this.waiverComments.update(undefined, []);
    this.fileDecorationProvider.update({ root: undefined, contract: undefined, findings: [] });
    this.gutterDecorator.update({ root: undefined, findings: [], changes: [] });
    this.treeProvider.setState(false, [], this.waivers);
    this.sessionTreeProvider.update({ findings: [], waivers: new Map() });
    this.waiversTreeProvider.update({ findings: [], waivers: new Map() });
    this.pulseTreeProvider.update({ findings: [], waivers: new Map() });
    this.statusBar.update(undefined, []);
    if (refreshPanels) {
      if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
      if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
      this.codeLensProvider.refresh();
      this.onStateUpdated?.();
    }
  }

  async exportArchitectureDriftDiagram(): Promise<void> {
    if (!this.root || !this.session || !this.contract) {
      void vscode.window.showWarningMessage("Start an Intent Contract before exporting its architecture drift diagram.");
      return;
    }
    if (!this.contract.architecture || !this.contract.forbid.includes("architecture_drift")) {
      void vscode.window.showWarningMessage("The active contract does not enable architecture_drift.");
      return;
    }
    await this.runCheck("strict");
    try {
      const analysis = this.latestArchitectureAnalysis;
      if (!analysis || !analysis.graph.nodes.size) {
        throw new Error(analysis?.findings[0]?.message ?? "The architecture diagram contains no recognized nodes.");
      }
      const policyRef = this.contract.architecture.diagram ?? this.session.activeContract;
      const diagram = renderArchitectureDriftDiagram(analysis.graph, analysis.violations, policyRef);
      const outputPath = path.join(this.root, ".intent", ".architecture-drift.mmd");
      await fs.mkdir(path.dirname(outputPath), { recursive: true });
      await fs.writeFile(outputPath, diagram, "utf8");

      const fence = String.fromCharCode(96).repeat(3);
      this.architecturePreviewText = "# Architecture drift report\n\nOfficial policy: " + policyRef +
        "\n\n" + fence + "mermaid\n" + diagram + fence + "\n";
      this.architecturePreviewEmitter.fire(this.architecturePreviewUri);
      try {
        await vscode.commands.executeCommand("markdown.showPreview", this.architecturePreviewUri, vscode.ViewColumn.Beside);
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

  async syncActiveWorkspaceFolder(uri: vscode.Uri): Promise<void> {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return;
    let repoRoot: string;
    try {
      repoRoot = await findRepositoryRoot(folder.uri.fsPath);
    } catch {
      return;
    }
    if (this.root && this.engine.sessions.normalizeKey(repoRoot) === this.engine.sessions.normalizeKey(this.root)) return;
    this.root = repoRoot;
    this.engine.sessions.setActiveRoot(repoRoot);
    const cached = this.engine.sessions.get(repoRoot);
    if (cached?.session && cached.contract) {
      const nextCodeowners = cached.contract.exceptions?.require_approver_codeowners
        ? await readCodeownersEntries(repoRoot)
        : undefined;
      if (this.engine.sessions.normalizeKey(this.root) !== this.engine.sessions.normalizeKey(repoRoot)) return;
      this.session = cached.session;
      this.contract = cached.contract;
      this.findings = cached.findings;
      this.changes = cached.changes;
      this.waivers = cached.waivers;
      this.latestCodeowners = nextCodeowners;
      this.latestArchitectureAnalysis = cached.architectureAnalysis;
      const active = filterActiveFindings(this.findings, this.waivers, Date.now(), this.contract, this.latestCodeowners);
      this.applyActiveUi(repoRoot, this.session, this.contract, active);
      this.codeLensProvider.refresh();
      return;
    }
    await this.restoreSession();
  }

  async syncWorkspaceFolders(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const activeKeys = new Set<string>();
    for (const folder of folders) {
      try {
        const repoRoot = await findRepositoryRoot(folder.uri.fsPath);
        const key = this.engine.sessions.normalizeKey(repoRoot);
        activeKeys.add(key);
        if (!this.repos.has(key)) {
          const existingSession = await readSession(repoRoot).catch(() => undefined);
          if (existingSession) {
            const pinned = await ensurePolicyBaselineRef(repoRoot, existingSession).catch(() => undefined);
            if (pinned) {
              const contract = await loadContractFromBaseline(repoRoot, pinned).catch(() => undefined);
              if (contract) {
                this.repos.set(key, {
                  root: repoRoot,
                  session: pinned,
                  contract,
                  findings: [],
                  changes: [],
                  waivers: new Map()
                });
              }
            }
          }
        }
      } catch {
        continue;
      }
    }
    for (const key of [...this.repos.keys()]) {
      if (!activeKeys.has(key)) this.repos.delete(key);
    }
  }

  async restoreSession(): Promise<void> {
    await this.syncWorkspaceFolders();
    const repoRoot = this.root ?? await workspaceRepositoryRoot(false);
    if (!repoRoot) return;
    this.root = repoRoot;
    this.engine.sessions.setActiveRoot(repoRoot);
    try {
      const existingSession = await readSession(repoRoot);
      const savedSession = existingSession ? await ensurePolicyBaselineRef(repoRoot, existingSession) : undefined;
      if (!savedSession) {
        this.clearSessionStateAndUi(false);
        return;
      }
      this.session = savedSession;
      this.contract = await loadContractFromBaseline(repoRoot, savedSession);
      await this.runCheck("strict");
    } catch (error) {
      this.output.appendLine(`Could not restore the saved contract session: ${errorMessage(error)}`);
      void vscode.window.showWarningMessage(`Could not restore the saved Intent Contract: ${errorMessage(error)}`);
    }
  }

  async chooseCurrentFinding(): Promise<Finding | undefined> {
    const active = filterActiveFindings(this.findings, this.waivers, Date.now(), this.contract, this.latestCodeowners);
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
}
