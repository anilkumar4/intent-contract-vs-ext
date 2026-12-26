import * as vscode from "vscode";
import type { Finding } from "../detectors/types";

const tr = (text: string): string => (typeof vscode.l10n?.t === "function" ? vscode.l10n.t(text) : text);

export class ContractStatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor() {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1);
    this.item.command = "intentContract.statusClick";
    this.item.show();
  }

  setChecking(contractName: string | undefined): void {
    this.item.text = `$(sync~spin) Contract: ${contractName ?? "checking..."}`;
    this.item.backgroundColor = undefined;
    this.item.tooltip = "Verifying Intent Contract against the pinned baseline...";
  }

  setError(message: string): void {
    this.item.text = "$(shield) Intent: Check Error";
    this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
    this.item.tooltip = message;
  }

  update(contractName: string | undefined, findings: Finding[], repoCount = 1): void {
    if (!contractName) {
      this.item.text = `$(shield) ${tr("Intent: Off")}`;
      this.item.backgroundColor = undefined;
      this.item.tooltip = "Start a local Intent Contract to detect changes against a baseline.";
      return;
    }
    const errors = findings.filter((finding) => finding.severity === "error").length;
    const warnings = findings.filter((finding) => finding.severity === "warning").length;
    const summary = findings.length === 0
      ? "0 violations"
      : `${errors}E ${warnings}W`;
    const multiSuffix = repoCount > 1 ? ` · ${repoCount} repos` : "";
    this.item.text = `$(shield) Contract: ${contractName} · ${summary}${multiSuffix}`;
    this.item.backgroundColor = findings.length === 0
      ? undefined
      : new vscode.ThemeColor(errors > 0 ? "statusBarItem.errorBackground" : "statusBarItem.warningBackground");
    this.item.tooltip = findings.length === 0
      ? `No active findings across ${repoCount} tracked repo(s). Intent Contract detects changes after they are written.`
      : `${errors} error(s), ${warnings} warning(s)${multiSuffix}. Click to view findings or open Mission Control.`;
  }

  dispose(): void {
    this.item.dispose();
  }
}
