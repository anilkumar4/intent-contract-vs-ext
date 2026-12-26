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
    const prevRoot = this.state.root;
    const prevFiles = new Set(this.state.findings.map((f) => f.file.replace(/\\/g, "/")));
    const nextFiles = new Set(state.findings.map((f) => f.file.replace(/\\/g, "/")));
    const contractChanged = this.state.contract?.name !== state.contract?.name;
    this.state = state;
    if (!prevRoot || !state.root || prevRoot !== state.root || contractChanged) {
      this.emitter.fire(undefined);
      return;
    }
    const changed = new Set<string>([...prevFiles, ...nextFiles]);
    if (changed.size === 0) return;
    this.emitter.fire([...changed].map((rel) => vscode.Uri.file(path.join(state.root!, ...rel.split("/")))));
  }

  public provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const { root, contract, findings } = this.state;
    if (!root || !contract || uri.scheme !== "file") return undefined;
    const rel = path.relative(root, uri.fsPath).replace(/\\/g, "/");
    if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return undefined;

    const fileFindings = findings.filter((f) => f.file.replace(/\\/g, "/") === rel);
    const hasOutOfScope = fileFindings.some((f) => f.detector === "scope" && f.rule === "outside_modify");
    const hasReadOnlyViolation = fileFindings.some((f) => f.detector === "scope" && f.rule === "read_only");
    const isEditableContractDraft = /^\.intent\/[^/]+\.ya?ml$/i.test(rel);
    const isReadOnly = matchesPatterns(rel, contract.scope.read_only) || (rel.startsWith(".intent/") && !isEditableContractDraft);
    const isHighRisk = Boolean(highRiskRule(rel, contract));
    const isInModify = matchesPatterns(rel, contract.scope.modify);

    if (hasReadOnlyViolation) {
      return { badge: "RO!", tooltip: "Intent Contract: Protected read-only file was modified!", color: new vscode.ThemeColor("list.errorForeground") };
    }
    if (fileFindings.some((f) => f.detector === "architecture_drift")) {
      return { badge: "AR", tooltip: "Intent Contract: Architecture drift violation", color: new vscode.ThemeColor("list.errorForeground") };
    }
    if (fileFindings.some((f) => f.detector === "api_contract")) {
      return { badge: "AP", tooltip: "Intent Contract: Public API breaking change", color: new vscode.ThemeColor("list.errorForeground") };
    }
    if (fileFindings.some((f) => f.detector === "migrations")) {
      return { badge: "MG", tooltip: "Intent Contract: Destructive migration detected", color: new vscode.ThemeColor("list.errorForeground") };
    }
    if (fileFindings.some((f) => f.detector === "test_weakening" || f.detector === "tautological_tests")) {
      return { badge: "TW", tooltip: "Intent Contract: Test integrity violation", color: new vscode.ThemeColor("list.errorForeground") };
    }
    if (fileFindings.some((f) => f.detector === "test_impact")) {
      return { badge: "TI", tooltip: "Intent Contract: Test impact / coverage / quarantine finding", color: new vscode.ThemeColor("list.warningForeground") };
    }
    if (fileFindings.some((f) => f.detector === "dependencies")) {
      return { badge: "DP", tooltip: "Intent Contract: Dependency policy violation", color: new vscode.ThemeColor("list.warningForeground") };
    }
    if (hasOutOfScope) {
      return { badge: "OUT", tooltip: "Intent Contract: Modified outside permitted scope.modify", color: new vscode.ThemeColor("list.warningForeground") };
    }
    if (isReadOnly) {
      return { badge: "RO", tooltip: "Intent Contract: Protected read-only path", color: new vscode.ThemeColor("descriptionForeground") };
    }
    if (isHighRisk && contract.forbid.includes("high_risk_files")) {
      return { badge: "HR", tooltip: "Intent Contract: High-risk file", color: new vscode.ThemeColor("editorWarning.foreground") };
    }
    if (isInModify && fileFindings.length === 0) {
      return { badge: "MOD", tooltip: "Intent Contract: Within permitted scope.modify", color: new vscode.ThemeColor("testing.iconPassed") };
    }
    return undefined;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
