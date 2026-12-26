import * as vscode from "vscode";
import type { Contract } from "../contract/schema";
import type { ContractSession } from "../state/session";
import type { Finding } from "../detectors/types";
import type { ArchitectureAnalysis } from "../detectors/architectureDrift";
import { filterActiveFindings, isWaiverActive, type CodeownersInput, type Waiver } from "../state/waivers";

interface SimpleNode {
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  contextValue?: string;
  command?: vscode.Command;
  children?: SimpleNode[];
  waiverId?: string;
}

export interface SidebarSnapshot {
  root?: string;
  session?: ContractSession;
  contract?: Contract;
  findings: Finding[];
  waivers: Map<string, Waiver>;
  codeowners?: CodeownersInput;
  architectureAnalysis?: ArchitectureAnalysis;
}

class SimpleTreeProvider implements vscode.TreeDataProvider<SimpleNode> {
  private readonly emitter = new vscode.EventEmitter<SimpleNode | undefined | void>();
  public readonly onDidChangeTreeData = this.emitter.event;
  protected nodes: SimpleNode[] = [];

  public refresh(nodes: SimpleNode[]): void {
    this.nodes = nodes;
    this.emitter.fire();
  }

  public getTreeItem(element: SimpleNode): vscode.TreeItem {
    const state = element.children && element.children.length > 0
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, state);
    if (element.description) item.description = element.description;
    if (element.tooltip) item.tooltip = element.tooltip;
    if (element.icon) item.iconPath = new vscode.ThemeIcon(element.icon);
    if (element.contextValue) item.contextValue = element.contextValue;
    if (element.command) item.command = element.command;
    return item;
  }

  public getChildren(element?: SimpleNode): SimpleNode[] {
    return element ? (element.children ?? []) : this.nodes;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}

const tr = (text: string): string => (typeof vscode.l10n?.t === "function" ? vscode.l10n.t(text) : text);

export class SessionScopeTreeProvider extends SimpleTreeProvider {
  public update(snap: SidebarSnapshot): void {
    if (!snap.session || !snap.contract) {
      this.refresh([
        {
          label: "No active session",
          description: "Click to start",
          icon: "play",
          command: { command: "intentContract.start", title: tr("Start Contract") }
        }
      ]);
      return;
    }
    const elapsedMin = Math.max(0, Math.round((Date.now() - Date.parse(snap.session.startedAt)) / 60000));
    const baseSha = snap.session.baselineTreeHash.slice(0, 8);
    this.refresh([
      {
        label: snap.contract.name,
        description: `baseline ${baseSha} · ${elapsedMin}m`,
        tooltip: snap.contract.intent,
        icon: "shield"
      },
      {
        label: `Allowed modify (${snap.contract.scope.modify.length})`,
        icon: "edit",
        children: snap.contract.scope.modify.map((p) => ({ label: p, icon: "file-code" }))
      },
      {
        label: `Read-only (${snap.contract.scope.read_only.length})`,
        icon: "lock",
        children: snap.contract.scope.read_only.length
          ? snap.contract.scope.read_only.map((p) => ({ label: p, icon: "lock" }))
          : [{ label: "Implicit (.intent/** only)", icon: "info" }]
      },
      {
        label: "Save Checkpoint...",
        icon: "bookmark",
        command: { command: "intentContract.saveCheckpoint", title: "Save Checkpoint" }
      },
      {
        label: "Copy PR Summary",
        icon: "copy",
        command: { command: "intentContract.copyPrSummary", title: "Copy PR Contract Summary" }
      },
      {
        label: "Stop Session",
        icon: "debug-stop",
        command: { command: "intentContract.stop", title: "Stop Contract" }
      }
    ]);
  }
}

export class WaiversDebtTreeProvider extends SimpleTreeProvider {
  public update(snap: SidebarSnapshot): void {
    const now = Date.now();
    const soonCutoff = now + 24 * 3600_000;
    const active: SimpleNode[] = [];
    const expiring: SimpleNode[] = [];
    const expired: SimpleNode[] = [];

    for (const waiver of snap.waivers.values()) {
      const node: SimpleNode = {
        label: waiver.reason,
        description: `${waiver.id.slice(0, 8)}${waiver.ticket ? ` · ${waiver.ticket}` : ""}`,
        tooltip: `ID: ${waiver.id}\nSource: ${waiver.source ?? "local"}${waiver.expires_at ? `\nExpires: ${waiver.expires_at}` : ""}`,
        icon: "pass",
        contextValue: "intentWaiverItem",
        waiverId: waiver.id
      };
      if (!isWaiverActive(waiver, now)) {
        node.icon = "history";
        expired.push(node);
      } else if (waiver.expires_at && Date.parse(waiver.expires_at) <= soonCutoff) {
        node.icon = "clock";
        expiring.push(node);
      } else {
        active.push(node);
      }
    }

    const frozen = snap.architectureAnalysis?.frozenViolations ?? [];
    const debtNodes: SimpleNode[] = frozen.map((v) => ({
      label: `${v.sourceNode} → ${v.targetNode}`,
      description: `${v.sourceFile}:${v.line}`,
      icon: "archive"
    }));

    const roots: SimpleNode[] = [];
    if (active.length) roots.push({ label: `Active (${active.length})`, icon: "check", children: active });
    if (expiring.length) roots.push({ label: `Expiring <24h (${expiring.length})`, icon: "clock", children: expiring });
    if (expired.length) roots.push({ label: `Expired (${expired.length})`, icon: "history", children: expired });
    if (debtNodes.length) roots.push({ label: `Legacy Arch Debt (${debtNodes.length})`, icon: "archive", children: debtNodes });

    if (roots.length === 0) {
      roots.push({ label: "No waivers or frozen debt", icon: "pass-filled" });
    }
    this.refresh(roots);
  }
}

export class PulseTreeProvider extends SimpleTreeProvider {
  public update(snap: SidebarSnapshot): void {
    const activeFindings = filterActiveFindings(snap.findings, snap.waivers, Date.now(), snap.contract, snap.codeowners);
    const archCount = snap.architectureAnalysis?.violations.length ?? 0;
    const cycleCount = snap.architectureAnalysis?.cycles?.length ?? 0;
    const frozenCount = snap.architectureAnalysis?.frozenViolations?.length ?? 0;
    const resolvedCount = snap.architectureAnalysis?.resolvedDebt?.length ?? 0;
    const qaCount = activeFindings.filter((f) => f.detector === "test_weakening" || f.detector === "tautological_tests" || f.detector === "test_impact").length;
    const apiCount = activeFindings.filter((f) => f.detector === "api_contract").length;
    const migCount = activeFindings.filter((f) => f.detector === "migrations").length;

    this.refresh([
      {
        label: `Architecture Drift: ${archCount}`,
        description: `${cycleCount} cycle(s) · ${frozenCount} frozen`,
        icon: archCount > 0 ? "error" : "pass-filled",
        command: { command: "intentContract.visualizeArchitecture", title: "Open Architecture Inspector" }
      },
      {
        label: `Debt Resolved: ${resolvedCount}`,
        icon: resolvedCount > 0 ? "sparkle" : "circle-outline"
      },
      {
        label: `QA / Test Integrity Findings: ${qaCount}`,
        icon: qaCount > 0 ? "warning" : "beaker",
        command: { command: "intentContract.openDashboard", title: `Open ${tr("Mission Control")}` }
      },
      {
        label: `API Breaking Changes: ${apiCount}`,
        icon: apiCount > 0 ? "error" : "symbol-interface"
      },
      {
        label: `Migration Warnings/Errors: ${migCount}`,
        icon: migCount > 0 ? "warning" : "database"
      }
    ]);
  }
}
