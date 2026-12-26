import * as vscode from "vscode";
import path from "node:path";
import type { Finding } from "../detectors/types";

export interface DiagnosticsPolicyContext {
  contractFile?: string;
  diagramFile?: string;
}

export class FindingDiagnostics {
  private readonly collection = vscode.languages.createDiagnosticCollection("intent-contract");

  update(root: string | undefined, findings: Finding[], policyContext?: DiagnosticsPolicyContext): void {
    this.collection.clear();
    if (!root) return;
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const finding of findings) {
      const filePath = path.join(root, ...finding.file.split("/"));
      const lineIndex = Math.max(0, (finding.line ?? 1) - 1);
      const diagnostic = new vscode.Diagnostic(
        new vscode.Range(lineIndex, 0, lineIndex, Number.MAX_SAFE_INTEGER),
        `${finding.message}. Evidence: ${finding.evidence}`,
        finding.severity === "error" ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning
      );
      diagnostic.source = "Intent Contract";
      diagnostic.code = {
        value: finding.id,
        target: vscode.Uri.parse("https://github.com/anilkumar4/intent-contract-vs-ext/blob/master/docs/vibe-coding-guide.md")
      };

      // Link diagnostic directly to the enforcing diagram or contract/policy YAML when supported.
      const relatedRef = finding.detector === "architecture_drift" && policyContext?.diagramFile
        ? { file: policyContext.diagramFile, label: "Enforcing architecture diagram" }
        : policyContext?.contractFile
          ? { file: policyContext.contractFile, label: "Enforcing intent contract / policy" }
          : undefined;
      if (relatedRef && typeof vscode.DiagnosticRelatedInformation === "function" && typeof vscode.Location === "function") {
        const refUri = vscode.Uri.file(path.join(root, ...relatedRef.file.replace(/\\/g, "/").split("/")));
        diagnostic.relatedInformation = [
          new vscode.DiagnosticRelatedInformation(
            new vscode.Location(refUri, new vscode.Range(0, 0, 0, 0)),
            relatedRef.label
          )
        ];
      }

      const uri = vscode.Uri.file(filePath);
      const list = byFile.get(uri.toString()) ?? [];
      list.push(diagnostic);
      byFile.set(uri.toString(), list);
    }
    for (const [uri, diagnostics] of byFile) this.collection.set(vscode.Uri.parse(uri), diagnostics);
  }

  dispose(): void {
    this.collection.dispose();
  }
}
