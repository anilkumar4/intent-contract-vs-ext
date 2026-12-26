import path from "node:path";
import * as vscode from "vscode";
import { freezeDebtEntry } from "../../architecture/graphAnalysis";
import type { ArchitectureViolation } from "../../detectors/architectureDrift";
import { addPathPatternToScope } from "../scopeHelpers";
import { sharedStylesheetUri } from "../webview/shared";
import { renderInspectorShellHtml } from "./html";
import { buildInspectorPayload, type ArchitectureInspectorContext } from "./payload";

export class ArchitectureInspectorPanel {
  public static currentPanel: ArchitectureInspectorPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private disposables: vscode.Disposable[] = [];
  private getContext: () => ArchitectureInspectorContext;
  private onRecheck: () => Promise<void>;
  private onRevertFile: (file: string) => Promise<void>;
  private initialized = false;

  public static async createOrShow(
    extensionUri: vscode.Uri,
    getContext: () => ArchitectureInspectorContext,
    onRecheck: () => Promise<void>,
    onRevertFile: (file: string) => Promise<void>
  ): Promise<ArchitectureInspectorPanel> {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (ArchitectureInspectorPanel.currentPanel) {
      ArchitectureInspectorPanel.currentPanel.panel.reveal(column);
      await ArchitectureInspectorPanel.currentPanel.refresh();
      return ArchitectureInspectorPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "intentContractArchitectureInspector",
      "Intent Contract: Architecture Drift Inspector",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    ArchitectureInspectorPanel.currentPanel = new ArchitectureInspectorPanel(
      panel,
      extensionUri,
      getContext,
      onRecheck,
      onRevertFile
    );
    await ArchitectureInspectorPanel.currentPanel.refresh();
    return ArchitectureInspectorPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    getContext: () => ArchitectureInspectorContext,
    onRecheck: () => Promise<void>,
    onRevertFile: (file: string) => Promise<void>
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.getContext = getContext;
    this.onRecheck = onRecheck;
    this.onRevertFile = onRevertFile;

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    if (typeof vscode.window.onDidChangeActiveColorTheme === "function") {
      this.disposables.push(
        vscode.window.onDidChangeActiveColorTheme((theme) => {
          const isDark = theme.kind === vscode.ColorThemeKind.Dark || theme.kind === vscode.ColorThemeKind.HighContrast;
          void this.panel.webview.postMessage?.({ type: "setTheme", theme: isDark ? "dark" : "default" });
        })
      );
    }

    this.panel.webview.onDidReceiveMessage(
      async (message: {
        command: string;
        file?: string;
        line?: number;
        node?: string;
        mode?: "modify" | "read_only";
        violation?: ArchitectureViolation;
        from?: string;
        to?: string;
      }) => {
        switch (message.command) {
          case "recheck":
            await this.onRecheck();
            await this.refresh();
            break;
          case "jumpToLine":
            if (message.file) await this.jumpToLine(message.file, message.line ?? 1);
            break;
          case "revertFile":
            if (message.file) {
              await this.onRevertFile(message.file);
              await this.refresh();
            }
            break;
          case "openContract": {
            const ctx = this.getContext();
            if (ctx.root && ctx.session?.activeContract) {
              await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(path.join(ctx.root, ctx.session.activeContract)));
            }
            break;
          }
          case "openDiagram": {
            const ctx = this.getContext();
            if (ctx.root && ctx.diagramPath) {
              await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(path.join(ctx.root, ctx.diagramPath)));
            }
            break;
          }
          case "exportDiagram":
            void vscode.commands.executeCommand("intentContract.exportArchitectureDrift");
            break;
          case "scopeNode": {
            if (message.node) {
              const ctx = this.getContext();
              if (ctx.root && ctx.contract) {
                const paths = ctx.contract.architecture?.node_mappings?.[message.node] ?? [`src/${message.node.toLowerCase()}/**`];
                for (const p of paths) {
                  await addPathPatternToScope(ctx.root, ctx.session, this.onRecheck, p, message.mode ?? "modify");
                }
                await this.refresh();
                void vscode.window.showInformationMessage(
                  `Updated contract baseline: Node "${message.node}" mapped to ${message.mode === "modify" ? "modify scope" : "read-only"}.`
                );
              }
            }
            break;
          }
          case "freezeDebt": {
            const ctx = this.getContext();
            const v = message.violation;
            if (ctx.root && v) {
              const debtPath = ctx.contract?.architecture?.debt_baseline ?? ".intent/arch-debt.json";
              await freezeDebtEntry(ctx.root, debtPath, {
                rule: v.rule ?? "unlisted_edge",
                sourceNode: v.sourceNode,
                targetNode: v.targetNode,
                sourceFile: v.sourceFile,
                targetFile: v.targetFile
              });
              void vscode.window.showInformationMessage(`Frozen legacy debt entry (${v.sourceNode} → ${v.targetNode}) in ${debtPath}.`);
              await this.onRecheck();
              await this.refresh();
            }
            break;
          }
          case "copyAllowedEdge": {
            if (message.from && message.to) {
              const snippet = `${message.from} --> ${message.to}`;
              await vscode.env.clipboard.writeText(snippet);
              void vscode.window.showInformationMessage(`Copied Mermaid edge "${snippet}" to clipboard for your draft policy diagram.`);
            }
            break;
          }
        }
      },
      null,
      this.disposables
    );
  }

  public async refresh(): Promise<void> {
    const payload = buildInspectorPayload(this.getContext());
    if (!this.initialized || typeof this.panel.webview.postMessage !== "function") {
      this.initialized = true;
      const mermaidUri = this.panel.webview.asWebviewUri(
        vscode.Uri.joinPath(this.extensionUri, "media", "mermaid.min.js")
      );
      const cssUri = typeof this.panel.webview.asWebviewUri === "function"
        ? String(sharedStylesheetUri(this.panel.webview, this.extensionUri))
        : "";
      this.panel.webview.html = renderInspectorShellHtml(this.panel.webview.cspSource ?? "", cssUri, String(mermaidUri), payload);
      return;
    }
    await this.panel.webview.postMessage({ type: "updateState", payload });
  }

  public dispose(): void {
    ArchitectureInspectorPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const item = this.disposables.pop();
      if (item) item.dispose();
    }
  }

  private async jumpToLine(repoFile: string, line: number): Promise<void> {
    const ctx = this.getContext();
    if (!ctx.root) return;
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(ctx.root, repoFile)));
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), viewColumn: vscode.ViewColumn.One });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not open ${repoFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
