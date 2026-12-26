import * as vscode from "vscode";
import { syncActiveContractToAgents } from "../../config/agentSync";
import type { Contract } from "../../contract/schema";
import { ContractEngine } from "../../core/engine";
import { detectFindingsForWorkspaceDetailed } from "../../detectors";
import type { ArchitectureAnalysis } from "../../detectors/architectureDrift";
import type { FileChange, Finding } from "../../detectors/types";
import { findRepositoryRoot } from "../../git/cli";
import { diffTrees } from "../../git/diff";
import { createWorkingTreeSnapshot, type SnapshotMode } from "../../git/snapshot";
import { ensurePolicyBaselineRef, policyTreeHash } from "../../runtime/contracts";
import { readSession, type ContractSession } from "../../state/session";
import { writeViolationSummary } from "../../state/violations";
import { filterActiveFindings, readCodeownersEntries, readWaiversForContract, type CodeownerRule, type Waiver } from "../../state/waivers";
import { copyFindingsForAgent, type ActionContext } from "../../ui/actions";
import { ArchitectureInspectorPanel } from "../../ui/architectureInspector";
import { IntentContractCodeLensProvider } from "../../ui/codeLens";
import { MissionControlDashboardPanel } from "../../ui/dashboard";
import { FindingDiagnostics } from "../../ui/diagnostics";
import { IntentFileDecorationProvider } from "../../ui/fileDecorations";
import { IntentGutterDecorator } from "../../ui/gutterDecorations";
import { PulseTreeProvider, SessionScopeTreeProvider, WaiversDebtTreeProvider } from "../../ui/sidebarViews";
import { ContractStatusBar } from "../../ui/statusBar";
import type { StatusMenuContext } from "../../ui/statusMenu";
import { FindingsTreeProvider } from "../../ui/treeView";
import { VisualContractBuilderPanel } from "../../ui/visualBuilder";
import { WaiverCommentController } from "../../ui/waiverComments";
import { errorMessage, isIgnoredPath, loadContractFromBaseline, openVibeCodingGuide, workspaceRepositoryRoot } from "../helpers";
import { chooseCurrentFindingInteractive, createTemplateInteractive, startContractByNameImpl, startContractInteractive, stopContractInteractive, type SessionLifecycleHost } from "./activation";
import { checkSingleRepoState } from "./multiRoot";
import type { RepoControllerState } from "./types";
import { applyActiveSessionUi, checkIgnoredWorkspaceOverrides, clearSessionUi, exportArchitectureDriftReport, type UiSyncTargets } from "./uiSync";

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
      root: this.root, session: this.session, contract: this.contract, findings: this.findings, waivers: this.waivers, codeowners: this.latestCodeowners
    }));
  }

  private uiTargets(): UiSyncTargets {
    return {
      statusBar: this.statusBar, treeProvider: this.treeProvider, sessionTreeProvider: this.sessionTreeProvider,
      waiversTreeProvider: this.waiversTreeProvider, pulseTreeProvider: this.pulseTreeProvider,
      fileDecorationProvider: this.fileDecorationProvider, gutterDecorator: this.gutterDecorator,
      diagnostics: this.diagnostics, waiverComments: this.waiverComments, codeLensProvider: this.codeLensProvider,
      output: this.output, repos: this.repos, normalizeKey: (r) => this.engine.sessions.normalizeKey(r),
      onStateUpdated: this.onStateUpdated
    };
  }

  private lifecycleHost(): SessionLifecycleHost {
    return {
      context: this.context,
      engine: this.engine,
      onActivated: async (repoRoot, session, contract) => {
        this.root = repoRoot; this.session = session; this.contract = contract;
        await this.runCheck("strict");
        this.codeLensProvider.refresh();
      },
      onStartByName: (name) => this.startContractByName(name),
      onStopped: () => this.clearState(true)
    };
  }

  getDisposables(): vscode.Disposable[] {
    return [
      this.output, this.statusBar, this.treeProvider, this.sessionTreeProvider, this.waiversTreeProvider,
      this.pulseTreeProvider, this.fileDecorationProvider, this.gutterDecorator, this.diagnostics,
      this.waiverComments, this.architecturePreviewEmitter, this.codeLensProvider, this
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
      getRoot: () => this.root, getSession: () => this.session, getChanges: () => this.changes,
      getFindings: () => this.findings, getWaivers: () => this.waivers,
      getAllowExceptions: () => this.contract?.allow_exceptions ?? false,
      getContract: () => this.contract, getCodeowners: () => this.latestCodeowners, refresh: () => this.runCheck()
    };
  }

  getHoverState(): { root: string | undefined; contract: Contract | undefined; findings: Finding[] } {
    return { root: this.root, contract: this.contract, findings: filterActiveFindings(this.findings, this.waivers, Date.now(), this.contract, this.latestCodeowners) };
  }

  getStatusMenuContext(): StatusMenuContext {
    return {
      session: this.session, contract: this.contract, findings: this.findings, waivers: this.waivers, codeowners: this.latestCodeowners,
      onStart: () => this.startContract(), onStop: () => this.stopContract(), onRecheck: () => this.runCheck("strict"),
      onCopyViolations: () => copyFindingsForAgent(this.getActionContext()),
      onOpenVisualBuilder: () => { void VisualContractBuilderPanel.createOrShow(this.context.extensionUri, async (name) => { await this.startContractByName(name); }); },
      onOpenGuide: () => openVibeCodingGuide(this.context)
    };
  }

  isIgnored(uri: vscode.Uri): boolean { return isIgnoredPath(this.root, uri); }
  async resolveRepositoryRoot(showError = true): Promise<string | undefined> { return this.root ?? await workspaceRepositoryRoot(showError); }
  public resetIgnoredOverridesWarning(): void { this.hasWarnedIgnoredOverrides = false; }

  scheduleCheck(): void {
    const config = vscode.workspace.getConfiguration("intentContract");
    if (config.get<boolean>("autoCheck", true) === false) return;
    const rawDebounce = config.get<number>("debounce", 300);
    const debounceMs = Math.max(0, Number.isFinite(rawDebounce) ? rawDebounce : 300);
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = setTimeout(() => { this.checkTimer = undefined; void this.runCheck("fast"); }, debounceMs);
  }

  dispose(): void {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = undefined;
  }

  startContract(): Promise<void> { return startContractInteractive(this.lifecycleHost()); }
  startContractByName(name: string): Promise<void> { return startContractByNameImpl(this.lifecycleHost(), name); }
  createTemplate(): Promise<void> { return createTemplateInteractive(); }

  async stopContract(): Promise<void> {
    if (!this.root || !this.session) { this.statusBar.update(undefined, []); return; }
    await stopContractInteractive(this.lifecycleHost(), this.root, this.session, this.contract);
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

  async runCheck(mode: SnapshotMode = "strict"): Promise<void> {
    if (mode === "strict") this.nextCheckMode = "strict";
    else if (!this.checkQueued) this.nextCheckMode = "fast";
    this.checkQueued = true;
    if (this.checkRunning) return new Promise<void>((resolve) => { this.queuedResolvers.push(resolve); });
    this.checkRunning = true;
    try {
      while (this.checkQueued) {
        this.checkQueued = false;
        const runMode = this.nextCheckMode;
        this.nextCheckMode = "strict";
        const currentResolvers = this.queuedResolvers;
        this.queuedResolvers = [];
        await this.performCheck(runMode);
        await this.refreshBackgroundRepos(runMode);
        for (const resolve of currentResolvers) resolve();
      }
    } finally {
      this.checkRunning = false;
      for (const resolve of this.queuedResolvers.splice(0)) resolve();
    }
  }

  private async refreshBackgroundRepos(mode: SnapshotMode): Promise<void> {
    const activeKey = this.root ? this.engine.sessions.normalizeKey(this.root) : undefined;
    for (const [key, state] of [...this.repos.entries()]) {
      if (key === activeKey) continue;
      try {
        const updated = await checkSingleRepoState(state.root, state, mode);
        if (updated) this.repos.set(key, updated);
        else this.repos.delete(key);
      } catch { continue; }
    }
    if (this.contract) {
      const active = filterActiveFindings(this.findings, this.waivers, Date.now(), this.contract, this.latestCodeowners);
      this.statusBar.update(this.contract.name, active, Math.max(1, [...this.repos.values()].filter((r) => Boolean(r.session)).length));
    }
  }

  private async performCheck(snapshotMode: SnapshotMode = "strict"): Promise<void> {
    if (!this.root) { this.treeProvider.setState(false, [], new Map()); this.statusBar.update(undefined, []); return; }
    const repoRoot = this.root;
    const savedSession = await readSession(repoRoot);
    if (!savedSession) {
      if (this.session) { this.engine.sessions.clear(repoRoot); this.clearState(true); }
      return;
    }
    const pinnedSession = (this.session && this.session.baselineTreeHash === savedSession.baselineTreeHash && this.session.originalBaselineRef === savedSession.originalBaselineRef)
      ? this.session
      : await ensurePolicyBaselineRef(repoRoot, savedSession);
    if (!this.session || !this.contract || policyTreeHash(this.session) !== policyTreeHash(pinnedSession) || this.session.activeContract !== pinnedSession.activeContract) {
      this.session = pinnedSession;
      this.contract = await loadContractFromBaseline(repoRoot, pinnedSession);
    } else {
      this.session = pinnedSession;
    }
    try {
      this.statusBar.setChecking(this.contract?.name ?? this.session?.activeContract);
      const totalStart = Date.now();
      const activePolicyTree = policyTreeHash(this.session);
      const s0 = Date.now();
      const currentTreeHash = await createWorkingTreeSnapshot(repoRoot, this.contract.scope.read_only, { mode: snapshotMode });
      const snapshotMs = Date.now() - s0;
      const d0 = Date.now();
      const diff = await diffTrees(repoRoot, activePolicyTree, currentTreeHash);
      const diffMs = Date.now() - d0;
      const f0 = Date.now();
      const detailed = await detectFindingsForWorkspaceDetailed(repoRoot, activePolicyTree, diff, this.contract, this.session.activeContract);
      const detectMs = Date.now() - f0;
      this.hasWarnedIgnoredOverrides = checkIgnoredWorkspaceOverrides(this.output, this.hasWarnedIgnoredOverrides);
      const nextWaivers = await readWaiversForContract(repoRoot, this.contract.allow_exceptions);
      const nextCodeowners = this.contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(repoRoot) : undefined;
      const active = filterActiveFindings(detailed.findings, nextWaivers, Date.now(), this.contract, nextCodeowners);
      const totalMs = Date.now() - totalStart;
      this.changes = diff.changes; this.findings = detailed.findings; this.waivers = nextWaivers; this.latestCodeowners = nextCodeowners;
      this.latestArchitectureAnalysis = (this.contract.architecture && this.contract.forbid.includes("architecture_drift")) ? detailed.architectureAnalysis : undefined;
      this.engine.sessions.update(repoRoot, { session: this.session, contract: this.contract, findings: detailed.findings, changes: diff.changes, waivers: nextWaivers, architectureAnalysis: this.latestArchitectureAnalysis, lastCheckedTree: currentTreeHash, lastTimings: { snapshotMs, diffMs, detectMs, totalMs } });
      applyActiveSessionUi(this.uiTargets(), repoRoot, { session: this.session, contract: this.contract, findings: this.findings, changes: this.changes, waivers: this.waivers, codeowners: this.latestCodeowners, architectureAnalysis: this.latestArchitectureAnalysis }, active);
      await writeViolationSummary(repoRoot, detailed.findings, nextWaivers, this.contract, nextCodeowners);
      if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
      if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
      this.codeLensProvider.refresh();
      this.onStateUpdated?.();
      this.output.appendLine(`[${new Date().toISOString()}] Checked ${diff.changes.length} changed file(s); ${active.length} active finding(s) (mode=${snapshotMode}, snapshot=${snapshotMs}ms, diff=${diffMs}ms, detect=${detectMs}ms, total=${totalMs}ms).`);
    } catch (error) {
      const message = `Intent Contract check failed: ${errorMessage(error)}`;
      this.statusBar.setError(message); this.output.appendLine(message); void vscode.window.showErrorMessage(message);
    }
  }

  private clearState(refreshPanels: boolean): void {
    this.session = undefined; this.contract = undefined; this.changes = []; this.findings = [];
    this.waivers = new Map(); this.latestCodeowners = undefined; this.latestArchitectureAnalysis = undefined;
    clearSessionUi(this.uiTargets(), this.root, refreshPanels);
  }

  exportArchitectureDriftDiagram(): Promise<void> {
    return exportArchitectureDriftReport(
      this.root, this.session, this.contract, this.latestArchitectureAnalysis,
      () => this.runCheck("strict"), () => this.latestArchitectureAnalysis,
      (text) => { this.architecturePreviewText = text; },
      this.architecturePreviewEmitter, this.architecturePreviewUri
    );
  }

  async syncActiveWorkspaceFolder(uri: vscode.Uri): Promise<void> {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return;
    let repoRoot: string;
    try { repoRoot = await findRepositoryRoot(folder.uri.fsPath); } catch { return; }
    if (this.root && this.engine.sessions.normalizeKey(repoRoot) === this.engine.sessions.normalizeKey(this.root)) return;
    this.root = repoRoot; this.engine.sessions.setActiveRoot(repoRoot);
    const cached = this.engine.sessions.get(repoRoot);
    if (cached?.session && cached.contract) {
      const nextCodeowners = cached.contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(repoRoot) : undefined;
      if (this.engine.sessions.normalizeKey(this.root) !== this.engine.sessions.normalizeKey(repoRoot)) return;
      this.session = cached.session; this.contract = cached.contract; this.findings = cached.findings; this.changes = cached.changes;
      this.waivers = cached.waivers; this.latestCodeowners = nextCodeowners; this.latestArchitectureAnalysis = cached.architectureAnalysis;
      applyActiveSessionUi(this.uiTargets(), repoRoot, { session: this.session, contract: this.contract, findings: this.findings, changes: this.changes, waivers: this.waivers, codeowners: this.latestCodeowners, architectureAnalysis: this.latestArchitectureAnalysis }, filterActiveFindings(this.findings, this.waivers, Date.now(), this.contract, this.latestCodeowners));
      this.codeLensProvider.refresh();
      return;
    }
    await this.restoreSession();
  }

  async syncWorkspaceFolders(): Promise<void> {
    const activeKeys = new Set<string>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        const repoRoot = await findRepositoryRoot(folder.uri.fsPath);
        const key = this.engine.sessions.normalizeKey(repoRoot);
        activeKeys.add(key);
        const updated = await checkSingleRepoState(repoRoot, this.repos.get(key), "fast");
        if (updated) this.repos.set(key, updated);
      } catch { continue; }
    }
    for (const key of [...this.repos.keys()]) { if (!activeKeys.has(key)) this.repos.delete(key); }
  }

  async restoreSession(): Promise<void> {
    await this.syncWorkspaceFolders();
    const repoRoot = this.root ?? await workspaceRepositoryRoot(false);
    if (!repoRoot) return;
    this.root = repoRoot; this.engine.sessions.setActiveRoot(repoRoot);
    try {
      const existingSession = await readSession(repoRoot);
      const savedSession = existingSession ? await ensurePolicyBaselineRef(repoRoot, existingSession) : undefined;
      if (!savedSession) { this.clearState(false); return; }
      this.session = savedSession; this.contract = await loadContractFromBaseline(repoRoot, savedSession);
      await this.runCheck("strict");
    } catch (error) {
      this.output.appendLine(`Could not restore the saved contract session: ${errorMessage(error)}`);
      void vscode.window.showWarningMessage(`Could not restore the saved Intent Contract: ${errorMessage(error)}`);
    }
  }

  chooseCurrentFinding(): Promise<Finding | undefined> {
    return chooseCurrentFindingInteractive(this.findings, this.waivers, this.contract, this.latestCodeowners);
  }
}
