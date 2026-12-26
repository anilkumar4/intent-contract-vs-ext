import * as vscode from "vscode";
import path from "node:path";
import type { Contract } from "../contract/schema";
import type { Finding } from "../detectors/types";

export interface HoverContext {
  root: string | undefined;
  contract: Contract | undefined;
  findings: Finding[];
}

export class IntentContractHoverProvider implements vscode.HoverProvider {
  constructor(private readonly getContext: () => HoverContext) {}

  public provideHover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
    const ctx = this.getContext();
    if (!ctx.root || !ctx.contract || document.uri.scheme !== "file") return undefined;
    const rel = path.relative(ctx.root, document.uri.fsPath).replace(/\\/g, "/");
    const lineNum = position.line + 1;
    const matches = ctx.findings.filter((f) => {
      if (f.file.replace(/\\/g, "/") !== rel) return false;
      return (f.line ?? 1) === lineNum;
    });
    if (matches.length === 0) return undefined;

    const tierLabel = ctx.contract.tier === "policy"
      ? "Tier 1 Policy"
      : ctx.contract.tier === "qa"
        ? "Tier 2 QA Gate"
        : ctx.contract.schema_version === 2
          ? "3-Tier Effective Policy"
          : `Contract "${ctx.contract.name}"`;

    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = {
      enabledCommands: [
        "intentContract.revertHunk",
        "intentContract.restoreSymbol",
        "intentContract.openDiff",
        "intentContract.addFileToScope",
        "intentContract.waiveFinding",
        "intentContract.revertFile"
      ]
    };
    md.supportHtml = false;
    md.appendMarkdown(`**Intent Contract** (${escapeMarkdownText(tierLabel)})\n\n`);

    const fileArgs = encodeURIComponent(JSON.stringify([document.uri]));
    for (const f of matches) {
      const icon = f.severity === "error" ? "$(error)" : "$(warning)";
      md.appendMarkdown(`${icon} **${escapeMarkdownText(f.detector)}${f.rule ? ` / ${escapeMarkdownText(f.rule)}` : ""}**: ${escapeMarkdownText(f.message)}\n\n`);
      const compactFinding = {
        id: f.id,
        file: f.file,
        ...(f.line !== undefined ? { line: f.line } : {}),
        detector: f.detector,
        ...(f.rule ? { rule: f.rule } : {}),
        severity: f.severity,
        message: f.message.slice(0, 240)
      };
      const args = encodeURIComponent(JSON.stringify([compactFinding]));
      const actions: string[] = [
        `[Revert Hunk](command:intentContract.revertHunk?${args})`,
        ...(/\.(?:[mc]?[jt]sx?)$/i.test(f.file) ? [`[Restore Symbol](command:intentContract.restoreSymbol?${args})`] : []),
        `[Open Diff](command:intentContract.openDiff?${args})`,
        `[Add to Scope](command:intentContract.addFileToScope?${fileArgs})`,
        `[Waive](command:intentContract.waiveFinding?${args})`,
        `[Revert File](command:intentContract.revertFile?${args})`
      ];
      md.appendMarkdown(`${actions.join(" · ")}\n\n`);
    }
    return new vscode.Hover(md);
  }
}

function escapeMarkdownText(value: string): string {
  return value.replace(/[\\`*_{}[\]()#+\-.!|>]/g, "\\$&");
}
