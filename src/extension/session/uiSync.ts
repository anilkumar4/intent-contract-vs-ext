import fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import type { Contract } from "../../contract/schema";
import { renderArchitectureDriftDiagram, type ArchitectureAnalysis } from "../../detectors/architectureDrift";
import type { FileChange, Finding } from "../../detectors/types";
import type { ContractSession } from "../../state/session";
import type { CodeownerRule, Waiver } from "../../state/waivers";
import { ArchitectureInspectorPanel } from "../../ui/architectureInspector";
import type { IntentContractCodeLensProvider } from "../../ui/codeLens";
import { MissionControlDashboardPanel } from "../../ui/dashboard";
import type { FindingDiagnostics } from "../../ui/diagnostics";
import type { IntentFileDecorationProvider } from "../../ui/fileDecorations";
import type { IntentGutterDecorator } from "../../ui/gutterDecorations";
import type { PulseTreeProvider, SessionScopeTreeProvider, WaiversDebtTreeProvider } from "../../ui/sidebarViews";
import type { ContractStatusBar } from "../../ui/statusBar";
import type { FindingsTreeProvider } from "../../ui/treeView";
import type { WaiverCommentController } from "../../ui/waiverComments";
import { errorMessage } from "../helpers";
import type { RepoControllerState } from "./types";

export interface UiSyncTargets {
  statusBar: ContractStatusBar;
  treeProvider: FindingsTreeProvider;
  sessionTreeProvider: SessionScopeTreeProvider;
  waiversTreeProvider: WaiversDebtTreeProvider;
  pulseTreeProvider: PulseTreeProvider;
  fileDecorationProvider: IntentFileDecorationProvider;
  gutterDecorator: IntentGutterDecorator;
  diagnostics: FindingDiagnostics;
  waiverComments: WaiverCommentController;
  codeLensProvider: IntentContractCodeLensProvider;
  output: vscode.OutputChannel;
  repos: Map<string, RepoControllerState>;
  normalizeKey: (repoRoot: string) => string;
  onStateUpdated?: () => void;
}

export function applyActiveSessionUi(
  targets: UiSyncTargets,
  repoRoot: string,
  state: {
    session: ContractSession;
    contract: Contract;
    findings: Finding[];
    changes: FileChange[];
    waivers: Map<string, Waiver>;
    codeowners?: CodeownerRule[];
    architectureAnalysis?: ArchitectureAnalysis;
  },
  active: Finding[]
): void {
  targets.repos.set(targets.normalizeKey(repoRoot), {
    root: repoRoot,
    session: state.session,
    contract: state.contract,
    findings: state.findings,
    changes: state.changes,
    waivers: state.waivers,
    codeowners: state.codeowners,
    architectureAnalysis: state.architectureAnalysis
  });
  targets.diagnostics.update(repoRoot, active, {
    contractFile: state.session.activeContract,
    diagramFile: state.contract.architecture?.diagram
  });
  targets.waiverComments.update(repoRoot, active);
  targets.fileDecorationProvider.update({ root: repoRoot, contract: state.contract, findings: active });
  targets.gutterDecorator.update({ root: repoRoot, findings: active, changes: state.changes });
  targets.treeProvider.setState(true, state.findings, state.waivers, state.contract, state.codeowners);
  const snap = {
    root: repoRoot,
    session: state.session,
    contract: state.contract,
    findings: state.findings,
    waivers: state.waivers,
    codeowners: state.codeowners,
    architectureAnalysis: state.architectureAnalysis
  };
  targets.sessionTreeProvider.update(snap);
  targets.waiversTreeProvider.update(snap);
  targets.pulseTreeProvider.update(snap);
  const activeCount = Math.max(1, [...targets.repos.values()].filter((r) => Boolean(r.session)).length);
  targets.statusBar.update(state.contract.name, active, activeCount);
  void vscode.commands.executeCommand("setContext", "intentContract.sessionActive", true);
}

export function clearSessionUi(targets: UiSyncTargets, repoRoot: string | undefined, refreshPanels: boolean): void {
  if (repoRoot) targets.repos.delete(targets.normalizeKey(repoRoot));
  void vscode.commands.executeCommand("setContext", "intentContract.sessionActive", false);
  targets.diagnostics.update(undefined, []);
  targets.waiverComments.update(undefined, []);
  targets.fileDecorationProvider.update({ root: undefined, contract: undefined, findings: [] });
  targets.gutterDecorator.update({ root: undefined, findings: [], changes: [] });
  targets.treeProvider.setState(false, [], new Map());
  targets.sessionTreeProvider.update({ findings: [], waivers: new Map() });
  targets.waiversTreeProvider.update({ findings: [], waivers: new Map() });
  targets.pulseTreeProvider.update({ findings: [], waivers: new Map() });
  targets.statusBar.update(undefined, []);
  if (refreshPanels) {
    if (MissionControlDashboardPanel.currentPanel) void MissionControlDashboardPanel.currentPanel.refresh();
    if (ArchitectureInspectorPanel.currentPanel) void ArchitectureInspectorPanel.currentPanel.refresh();
    targets.codeLensProvider.refresh();
    targets.onStateUpdated?.();
  }
}

export function checkIgnoredWorkspaceOverrides(output: vscode.OutputChannel, warned: boolean): boolean {
  const config = vscode.workspace.getConfiguration("intentContract");
  const hasOverrides = (config.get<string[]>("ignoredPaths", []).length > 0)
    || (Object.keys(config.get<Record<string, "error" | "warning">>("severityOverrides", {})).length > 0);
  if (!hasOverrides) return false;
  if (warned) return true;
  output.appendLine("[Policy Parity Notice] Workspace settings intentContract.ignoredPaths / intentContract.severityOverrides do not override baseline contract enforcement. Configure 'ignore' or 'severity_overrides' inside the contract YAML instead.");
  return true;
}

export async function exportArchitectureDriftReport(
  root: string | undefined,
  session: ContractSession | undefined,
  contract: Contract | undefined,
  analysis: ArchitectureAnalysis | undefined,
  runStrictCheck: () => Promise<void>,
  getLatestAnalysis: () => ArchitectureAnalysis | undefined,
  setPreviewText: (text: string) => void,
  emitter: vscode.EventEmitter<vscode.Uri>,
  previewUri: vscode.Uri
): Promise<void> {
  if (!root || !session || !contract) {
    void vscode.window.showWarningMessage("Start an Intent Contract before exporting its architecture drift diagram.");
    return;
  }
  if (!contract.architecture || !contract.forbid.includes("architecture_drift")) {
    void vscode.window.showWarningMessage("The active contract does not enable architecture_drift.");
    return;
  }
  await runStrictCheck();
  try {
    const resolved = getLatestAnalysis() ?? analysis;
    if (!resolved || !resolved.graph.nodes.size) {
      throw new Error(resolved?.findings[0]?.message ?? "The architecture diagram contains no recognized nodes.");
    }
    const policyRef = contract.architecture.diagram ?? session.activeContract;
    const diagram = renderArchitectureDriftDiagram(resolved.graph, resolved.violations, policyRef);
    const outputPath = path.join(root, ".intent", ".architecture-drift.mmd");
    await fs.mkdir(path.dirname(outputPath), { recursive: true });
    await fs.writeFile(outputPath, diagram, "utf8");
    const fence = String.fromCharCode(96).repeat(3);
    setPreviewText(`# Architecture drift report\n\nOfficial policy: ${policyRef}\n\n${fence}mermaid\n${diagram}${fence}\n`);
    emitter.fire(previewUri);
    try {
      await vscode.commands.executeCommand("markdown.showPreview", previewUri, vscode.ViewColumn.Beside);
    } catch {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(outputPath)), vscode.ViewColumn.Beside);
    }
    void vscode.window.showInformationMessage(`Exported ${resolved.violations.length} architecture violation(s) to .intent/.architecture-drift.mmd.`);
  } catch (error) {
    void vscode.window.showErrorMessage("Could not export the architecture drift diagram: " + errorMessage(error));
  }
}
