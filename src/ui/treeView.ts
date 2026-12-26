import * as vscode from "vscode";
import type { Contract, Finding } from "../detectors/types";
import { filterActiveFindings, findWaiverForFinding, type CodeownersInput, type Waiver } from "../state/waivers";

export type FindingsGroupMode = "file" | "severity" | "detector" | "persona";

type TreeNode = GroupNode | WaivedGroupNode | FindingNode | EmptyNode;

interface GroupNode {
  kind: "group";
  label: string;
  icon: string;
  findings: Finding[];
}

interface WaivedGroupNode {
  kind: "waivedGroup";
  findings: Finding[];
  waivers: Map<string, Waiver>;
}

interface FindingNode {
  kind: "finding";
  finding: Finding;
  waiver?: Waiver;
}

interface EmptyNode {
  kind: "empty";
  message: string;
  command?: vscode.Command;
  icon?: vscode.ThemeIcon;
}

export function personaForFinding(finding: Finding): "Architect" | "QA / Tester" | "Developer" {
  if (finding.detector === "architecture_drift" || finding.detector === "api_contract" || finding.detector === "migrations") {
    return "Architect";
  }
  if (finding.detector === "test_weakening" || finding.detector === "tautological_tests" || finding.detector === "test_impact") {
    return "QA / Tester";
  }
  return "Developer";
}

export class FindingsTreeProvider implements vscode.TreeDataProvider<TreeNode> {
  private readonly changed = new vscode.EventEmitter<TreeNode | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private findings: Finding[] = [];
  private waivers = new Map<string, Waiver>();
  private contract: Contract | undefined;
  private codeowners: CodeownersInput | undefined;
  private active = false;
  private groupMode: FindingsGroupMode = "file";
  private filterText = "";

  setState(active: boolean, findings: Finding[], waivers: Map<string, Waiver>, contract?: Contract, codeowners?: CodeownersInput): void {
    this.active = active;
    this.findings = findings;
    this.waivers = waivers;
    this.contract = contract;
    this.codeowners = codeowners;
    this.changed.fire();
  }

  setGroupMode(mode: FindingsGroupMode): void {
    this.groupMode = mode;
    this.changed.fire();
  }

  getGroupMode(): FindingsGroupMode {
    return this.groupMode;
  }

  setFilterText(text: string): void {
    this.filterText = text.trim().toLowerCase();
    this.changed.fire();
  }

  getFilterText(): string {
    return this.filterText;
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    if (element.kind === "group") {
      const item = new vscode.TreeItem(`${element.label} (${element.findings.length})`, vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = "intentFileGroup";
      item.iconPath = new vscode.ThemeIcon(element.icon);
      return item;
    }
    if (element.kind === "waivedGroup") {
      const item = new vscode.TreeItem(`Waived Findings (${element.findings.length})`, vscode.TreeItemCollapsibleState.Collapsed);
      item.contextValue = "intentWaivedGroup";
      item.iconPath = new vscode.ThemeIcon("shield");
      return item;
    }
    if (element.kind === "empty") {
      const item = new vscode.TreeItem(element.message, vscode.TreeItemCollapsibleState.None);
      if (element.command) item.command = element.command;
      if (element.icon) item.iconPath = element.icon;
      return item;
    }
    const { finding, waiver } = element;
    const item = new vscode.TreeItem(finding.message, vscode.TreeItemCollapsibleState.None);
    item.description = `${finding.file}${finding.line ? `:${finding.line}` : ""} · ${finding.detector} · ${finding.severity}`;
    item.tooltip = `${finding.file}${finding.line ? `:${finding.line}` : ""}\n${finding.evidence}${waiver ? `\nReason: ${waiver.reason}` : ""}`;
    item.contextValue = waiver ? "intentWaivedFinding" : "intentFinding";
    item.iconPath = waiver
      ? new vscode.ThemeIcon("check")
      : new vscode.ThemeIcon(finding.severity === "error" ? "error" : "warning");
    if (!waiver) {
      item.command = {
        command: "intentContract.openDiff",
        title: "Open Diff vs Baseline",
        arguments: [finding]
      };
    }
    return item;
  }

  getChildren(element?: TreeNode): TreeNode[] {
    if (element?.kind === "group") {
      return element.findings.map((finding) => ({ kind: "finding", finding }));
    }
    if (element?.kind === "waivedGroup") {
      return element.findings.map((finding) => ({ kind: "finding", finding, waiver: findWaiverForFinding(finding, this.waivers) }));
    }
    if (element) return [];

    const filteredAll = this.filterText
      ? this.findings.filter((f) =>
        `${f.file} ${f.message} ${f.detector} ${f.rule ?? ""} ${f.severity}`.toLowerCase().includes(this.filterText)
      )
      : this.findings;

    const activeFindings = filterActiveFindings(filteredAll, this.waivers, Date.now(), this.contract, this.codeowners);
    const activeIds = new Set(activeFindings.map((finding) => finding.id));
    const waivedFindings = filteredAll.filter((finding) => !activeIds.has(finding.id));

    const groups = new Map<string, { icon: string; items: Finding[] }>();
    for (const finding of activeFindings) {
      const { key, icon } = this.groupKeyFor(finding);
      const bucket = groups.get(key) ?? { icon, items: [] };
      bucket.items.push(finding);
      groups.set(key, bucket);
    }

    const roots: TreeNode[] = [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([label, bucket]) => ({ kind: "group", label, icon: bucket.icon, findings: bucket.items }));
    if (waivedFindings.length > 0) roots.push({ kind: "waivedGroup", findings: waivedFindings, waivers: this.waivers });
    if (roots.length === 0) {
      if (this.active) {
        roots.push(
          {
            kind: "empty",
            message: this.filterText ? `No findings match filter "${this.filterText}"` : "No active findings (100% compliant)",
            icon: new vscode.ThemeIcon(this.filterText ? "filter" : "pass-filled")
          },
          {
            kind: "empty",
            message: "Open Mission Control Dashboard...",
            icon: new vscode.ThemeIcon("dashboard"),
            command: { command: "intentContract.openDashboard", title: "Open Mission Control Dashboard" }
          },
          {
            kind: "empty",
            message: "Open Architecture Drift Inspector...",
            icon: new vscode.ThemeIcon("graph"),
            command: { command: "intentContract.visualizeArchitecture", title: "Open Architecture Drift Inspector" }
          }
        );
      } else {
        roots.push(
          {
            kind: "empty",
            message: "Start a Contract Session...",
            icon: new vscode.ThemeIcon("play"),
            command: { command: "intentContract.start", title: typeof vscode.l10n?.t === "function" ? vscode.l10n.t("Start Contract") : "Start Contract" }
          },
          {
            kind: "empty",
            message: "Visual Contract Builder...",
            icon: new vscode.ThemeIcon("symbol-event"),
            command: { command: "intentContract.visualBuilder", title: typeof vscode.l10n?.t === "function" ? vscode.l10n.t("Visual Contract Builder") : "Visual Contract Builder" }
          },
          {
            kind: "empty",
            message: "Configure AI Agents & MCP...",
            icon: new vscode.ThemeIcon("hubot"),
            command: { command: "intentContract.configureAgents", title: "Configure AI Agents" }
          },
          {
            kind: "empty",
            message: "Getting Started Walkthrough...",
            icon: new vscode.ThemeIcon("rocket"),
            command: { command: "intentContract.openWalkthrough", title: "Open Walkthrough" }
          },
          {
            kind: "empty",
            message: "Open Vibe Coding Guide...",
            icon: new vscode.ThemeIcon("book"),
            command: { command: "intentContract.openGuide", title: "Open Vibe Coding Guide" }
          }
        );
      }
    }
    return roots;
  }

  private groupKeyFor(finding: Finding): { key: string; icon: string } {
    switch (this.groupMode) {
      case "severity":
        return {
          key: finding.severity === "error" ? "Errors" : "Warnings",
          icon: finding.severity === "error" ? "error" : "warning"
        };
      case "detector":
        return { key: finding.detector, icon: "symbol-ruler" };
      case "persona": {
        const persona = personaForFinding(finding);
        return {
          key: persona,
          icon: persona === "Architect" ? "type-hierarchy" : persona === "QA / Tester" ? "beaker" : "code"
        };
      }
      case "file":
      default:
        return { key: finding.file, icon: "file" };
    }
  }

  dispose(): void {
    this.changed.dispose();
  }
}
