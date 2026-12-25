import * as vscode from "vscode";
import path from "node:path";
import type { Contract } from "../contract/schema";
import type { Finding } from "../detectors/types";
import { matchesPatterns } from "../detectors/scope";
import { highRiskRule } from "../detectors/highRisk";

export interface FileDecorationState {
  root: string | undefined;
  contract: Contract | undefined;
  findings: Finding[];
}

export class IntentFileDecorationProvider implements vscode.FileDecorationProvider {
  private readonly emitter = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  public readonly onDidChangeFileDecorations = this.emitter.event;
  private state: FileDecorationState = { root: undefined, contract: undefined, findings: [] };

  public update(state: FileDecorationState): void {
    this.state = state;
    this.emitter.fire(undefined);
  }

  public provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const { root, contract, findings } = this.state;
    if (!root || !contract || uri.scheme !== "file") return undefined;
    const rel = path.relative(root, uri.fsPath).replace(/\\/g, "/");
    if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return undefined;

    const fileFindings = findings.filter((f) => f.file.replace(/\\/g, "/") === rel);
    const hasOutOfScope = fileFindings.some((f) => f.detector === "scope" && f.rule === "outside_modify");
    const hasReadOnlyViolation = fileFindings.some((f) => f.detector === "scope" && f.rule === "read_only");
    const isReadOnly = matchesPatterns(rel, contract.scope.read_only) || rel.startsWith(".intent/");
    const isHighRisk = Boolean(highRiskRule(rel, contract));
    const isInModify = matchesPatterns(rel, contract.scope.modify);

    if (hasReadOnlyViolation) {
      return {
        badge: "RO!",
        tooltip: "Intent Contract: Protected read-only file was modified!",
        color: new vscode.ThemeColor("list.errorForeground")
      };
    }
    if (hasOutOfScope) {
      return {
        badge: "OUT",
        tooltip: "Intent Contract: Modified outside permitted scope.modify",
        color: new vscode.ThemeColor("list.warningForeground")
      };
    }
    if (isReadOnly) {
      return {
        badge: "RO",
        tooltip: "Intent Contract: Protected read-only path",
        color: new vscode.ThemeColor("descriptionForeground")
      };
    }
    if (isHighRisk && contract.forbid.includes("high_risk_files")) {
      return {
        badge: "HR",
        tooltip: "Intent Contract: High-risk file",
        color: new vscode.ThemeColor("editorWarning.foreground")
      };
    }
    if (isInModify && fileFindings.length === 0) {
      return {
        badge: "MOD",
        tooltip: "Intent Contract: Within permitted scope.modify",
        color: new vscode.ThemeColor("testing.iconPassed")
      };
    }
    return undefined;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
