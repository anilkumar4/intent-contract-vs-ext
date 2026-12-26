import path from "node:path";
import * as vscode from "vscode";
import { filterActiveFindings } from "../../state/waivers";
import { sharedStylesheetUri } from "../webview/shared";
import { renderDashboardShellHtml } from "./html";
import { buildDashboardPayload, type DashboardContext } from "./payload";

export class MissionControlDashboardPanel {
  public static currentPanel: MissionControlDashboardPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private disposables: vscode.Disposable[] = [];
  private getContext: () => DashboardContext;
  private onRecheck: () => Promise<void>;
  private onRevertOutOfScope: () => Promise<void>;
  private onStopContract: () => Promise<void>;
  private initialized = false;
  private trendHistory: number[] = [];

  public static async createOrShow(
    extensionUri: vscode.Uri,
    getContext: () => DashboardContext,
    onRecheck: () => Promise<void>,
    onRevertOutOfScope: () => Promise<void>,
    onStopContract: () => Promise<void>
  ): Promise<MissionControlDashboardPanel> {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (MissionControlDashboardPanel.currentPanel) {
      MissionControlDashboardPanel.currentPanel.panel.reveal(column);
      await MissionControlDashboardPanel.currentPanel.refresh();
      return MissionControlDashboardPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "intentContractDashboard",
      "Intent Contract: Mission Control",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    MissionControlDashboardPanel.currentPanel = new MissionControlDashboardPanel(
      panel,
      extensionUri,
      getContext,
      onRecheck,
      onRevertOutOfScope,
      onStopContract
    );
    await MissionControlDashboardPanel.currentPanel.refresh();
    return MissionControlDashboardPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    getContext: () => DashboardContext,
    onRecheck: () => Promise<void>,
    onRevertOutOfScope: () => Promise<void>,
    onStopContract: () => Promise<void>
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.getContext = getContext;
    this.onRecheck = onRecheck;
    this.onRevertOutOfScope = onRevertOutOfScope;
    this.onStopContract = onStopContract;

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);
    this.panel.webview.onDidReceiveMessage(
      async (message: { command: string; file?: string; line?: number }) => {
        switch (message.command) {
          case "recheck":
            await this.onRecheck();
            await this.refresh();
            break;
          case "revertOutOfScope":
            await this.onRevertOutOfScope();
            await this.refresh();
            break;
          case "stopContract":
            await this.onStopContract();
            await this.refresh();
            break;
          case "copyAgentPrompt":
            await this.copyCorrectivePrompt();
            break;
          case "jumpToFile": {
            const ctx = this.getContext();
            if (ctx.root && message.file) {
              const uri = vscode.Uri.file(path.join(ctx.root, ...message.file.split("/")));
              try {
                const doc = await vscode.workspace.openTextDocument(uri);
                const pos = new vscode.Position(Math.max(0, (message.line ?? 1) - 1), 0);
                await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), viewColumn: vscode.ViewColumn.One });
              } catch (error) {
                void vscode.window.showErrorMessage(`Could not open ${message.file}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
            break;
          }
          case "openVisualBuilder":
            void vscode.commands.executeCommand("intentContract.visualBuilder");
            break;
          case "openGuide":
            void vscode.commands.executeCommand("intentContract.openGuide");
            break;
          case "waiveFinding": {
            const target = this.getContext().findings.find((f) => f.file === message.file && (message.line === undefined || (f.line ?? 1) === message.line));
            void vscode.commands.executeCommand("intentContract.waiveFinding", target ?? { file: message.file, line: message.line });
            break;
          }
          case "openFindingDiff": {
            const target = this.getContext().findings.find((f) => f.file === message.file && (message.line === undefined || (f.line ?? 1) === message.line));
            void vscode.commands.executeCommand("intentContract.openDiff", target ?? { file: message.file, line: message.line });
            break;
          }
          case "revertFindingFile": {
            const target = this.getContext().findings.find((f) => f.file === message.file);
            void vscode.commands.executeCommand("intentContract.revertFile", target ?? { file: message.file });
            break;
          }
          case "openWalkthrough":
            void vscode.commands.executeCommand("intentContract.openWalkthrough");
            break;
          case "exportReport":
            void vscode.commands.executeCommand("intentContract.exportReport");
            break;
          case "configureAgents":
            void vscode.commands.executeCommand("intentContract.configureAgents");
            break;
          case "copyPrSummary":
            void vscode.commands.executeCommand("intentContract.copyPrSummary");
            break;
          case "reportIssue":
            void vscode.commands.executeCommand("intentContract.reportIssue");
            break;
        }
      },
      null,
      this.disposables
    );
  }

  public async refresh(): Promise<void> {
    const payload = await buildDashboardPayload(this.getContext(), this.trendHistory);
    if (!this.initialized || typeof this.panel.webview.postMessage !== "function") {
      this.initialized = true;
      const cssUri = typeof this.panel.webview.asWebviewUri === "function"
        ? String(sharedStylesheetUri(this.panel.webview, this.extensionUri))
        : "";
      this.panel.webview.html = renderDashboardShellHtml(this.panel.webview.cspSource ?? "", cssUri, payload);
      return;
    }
    await this.panel.webview.postMessage({ type: "updateState", payload });
  }

  public dispose(): void {
    MissionControlDashboardPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }

  private async copyCorrectivePrompt(): Promise<void> {
    const ctx = this.getContext();
    if (!ctx.session || !ctx.contract) {
      void vscode.window.showWarningMessage("No active contract session.");
      return;
    }
    const activeFindings = filterActiveFindings(ctx.findings, ctx.waivers, Date.now(), ctx.contract, ctx.codeowners);
    if (activeFindings.length === 0) {
      void vscode.window.showInformationMessage("Workspace is 100% compliant! No corrective prompt needed.");
      return;
    }
    const lines = [
      `CORRECTIVE INSTRUCTIONS FOR AI AGENT:`,
      `The task "${ctx.contract.intent}" produced ${activeFindings.length} Intent Contract violation(s) that must be fixed:`,
      ""
    ];
    for (const finding of activeFindings) {
      lines.push(`- [${finding.severity.toUpperCase()}] ${finding.file}${finding.line ? `:${finding.line}` : ""}`);
      lines.push(`  Rule: [${finding.detector}/${finding.rule ?? "violation"}] ${finding.message}`);
      if (finding.remediation) lines.push(`  Remediation: ${finding.remediation}`);
    }
    lines.push(
      "",
      "Contract Constraints:",
      `- Allowed modify paths: ${ctx.contract.scope.modify.join(", ")}`,
      `- Read-only protected paths: ${ctx.contract.scope.read_only.join(", ") || "none"}`,
      `- Allowed symbols: ${ctx.contract.scope.modify_symbols?.join(", ") || "all within modify paths"}`,
      "",
      "Please adjust your changes to resolve these violations immediately."
    );
    await vscode.env.clipboard.writeText(lines.join("\n"));
    void vscode.window.showInformationMessage("Corrective prompt copied to clipboard! Paste it into your AI assistant.");
  }
}
