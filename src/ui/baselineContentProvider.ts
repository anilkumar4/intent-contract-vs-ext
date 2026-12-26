import * as vscode from "vscode";
import { gitBuffer } from "../git/cli";
import { policyTreeHash } from "../runtime/contracts";
import type { ContractSession } from "../state/session";

const HEX_OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export class BaselineContentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this.changeEmitter.event;

  constructor(
    private readonly getRoot: () => string | undefined,
    private readonly getSession: () => ContractSession | undefined
  ) {}

  public refresh(uri: vscode.Uri): void {
    this.changeEmitter.fire(uri);
  }

  public dispose(): void {
    this.changeEmitter.dispose();
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const root = this.getRoot();
    const session = this.getSession();
    if (!root || !session) return "No active Intent Contract baseline.";
    const repoPath = uri.path.replace(/^\//, "");
    const params = new URLSearchParams(uri.query);
    const requestedTree = params.get("tree");
    const targetTree = requestedTree && HEX_OBJECT_ID.test(requestedTree)
      ? requestedTree
      : policyTreeHash(session);
    try {
      const buffer = await gitBuffer(root, ["cat-file", "blob", `${targetTree}:${repoPath}`]);
      return buffer.includes(0) ? "[Binary file in baseline]" : buffer.toString("utf8");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/does not exist in|Not a valid object name|exists on disk, but not in|fatal: Path '.*' does not exist/i.test(msg)) {
        return "[File did not exist in the baseline]";
      }
      return `[Could not load baseline blob: ${msg}]`;
    }
  }
}
