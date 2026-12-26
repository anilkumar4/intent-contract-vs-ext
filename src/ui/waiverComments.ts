import path from "node:path";
import * as vscode from "vscode";
import type { Finding } from "../detectors/types";

/**
 * Attaches inline PR-style waiver/review comment threads directly to offending lines
 * using the native VS Code Comments API (`vscode.comments.createCommentController`).
 */
export class WaiverCommentController implements vscode.Disposable {
  private readonly controller: vscode.CommentController | undefined;
  private threads: vscode.CommentThread[] = [];

  constructor() {
    if (typeof vscode.comments?.createCommentController === "function") {
      this.controller = vscode.comments.createCommentController(
        "intent-contract-waivers",
        "Intent Contract Findings & Waivers"
      );
    }
  }

  public update(root: string | undefined, findings: Finding[]): void {
    this.clearThreads();
    if (!this.controller || !root) return;
    // Cap inline threads to avoid visual clutter on large diffs.
    for (const finding of findings.slice(0, 25)) {
      const lineIdx = Math.max(0, (finding.line ?? 1) - 1);
      const uri = vscode.Uri.file(path.join(root, ...finding.file.replace(/\\/g, "/").split("/")));
      const range = new vscode.Range(lineIdx, 0, lineIdx, 0);
      const comment: vscode.Comment = {
        author: { name: "Intent Contract" },
        body: new vscode.MarkdownString(
          `**[${finding.severity.toUpperCase()}] ${finding.detector}/${finding.rule ?? "violation"}**\n\n${finding.message}` +
          (finding.remediation ? `\n\n_Remediation:_ ${finding.remediation}` : "")
        ),
        mode: vscode.CommentMode.Preview
      };
      const thread = this.controller.createCommentThread(uri, range, [comment]);
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      thread.canReply = false;
      thread.label = `Intent Contract (${finding.severity})`;
      thread.contextValue = "intentWaiverThread";
      this.threads.push(thread);
    }
  }

  private clearThreads(): void {
    for (const thread of this.threads) {
      thread.dispose();
    }
    this.threads = [];
  }

  public dispose(): void {
    this.clearThreads();
    this.controller?.dispose();
  }
}
