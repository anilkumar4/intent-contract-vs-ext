import fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import YAML from "yaml";
import { contractSchema, normalizeTaskContract, type Contract } from "../../contract/schema";
import { ensureIntentMetadataIgnored } from "../../contract/template";
import { findRepositoryRoot } from "../../git/cli";
import { calculateScopeImpact, suggestAutoScope } from "../presets";
import { renderVisualBuilderHtml } from "./html";
import { discoverDiagrams, discoverFolders, extractSymbolsFromText, generateAgentPrompt } from "./symbolExtractor";
import { sharedStylesheetUri } from "../webview/shared";

export interface VisualBuilderLiveContext {
  modifiedFiles: string[];
  currentScope?: { modify: string[]; read_only: string[] };
}

export class VisualContractBuilderPanel {
  public static currentPanel: VisualContractBuilderPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private disposables: vscode.Disposable[] = [];
  private onStartContract?: (name: string) => Promise<void>;
  private getLiveContext?: () => VisualBuilderLiveContext;
  private initialEditorText?: string;

  public static async createOrShow(
    extensionUri: vscode.Uri,
    onStartContract?: (name: string) => Promise<void>,
    getLiveContext?: () => VisualBuilderLiveContext
  ): Promise<VisualContractBuilderPanel> {
    const activeEditor = vscode.window.activeTextEditor;
    const initialEditorText = activeEditor?.document.getText();
    const column = activeEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (VisualContractBuilderPanel.currentPanel) {
      VisualContractBuilderPanel.currentPanel.getLiveContext = getLiveContext;
      VisualContractBuilderPanel.currentPanel.panel.reveal(column);
      return VisualContractBuilderPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "intentContractVisualBuilder",
      "Intent Contract: Visual Builder",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    VisualContractBuilderPanel.currentPanel = new VisualContractBuilderPanel(
      panel,
      extensionUri,
      onStartContract,
      getLiveContext,
      initialEditorText
    );
    await VisualContractBuilderPanel.currentPanel.update();
    return VisualContractBuilderPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    onStartContract?: (name: string) => Promise<void>,
    getLiveContext?: () => VisualBuilderLiveContext,
    initialEditorText?: string
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.onStartContract = onStartContract;
    this.getLiveContext = getLiveContext;
    this.initialEditorText = initialEditorText;

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      async (message: { command: string; payload?: unknown; proposedScope?: { modify: string[]; read_only: string[] } }) => {
        switch (message.command) {
          case "saveAndStart":
            await this.handleSaveAndStart(message.payload);
            break;
          case "saveOnly":
            await this.handleSaveOnly(message.payload);
            break;
          case "copyPrompt":
            await this.handleCopyPrompt(message.payload);
            break;
          case "autoScope":
            await this.handleAutoScope();
            break;
          case "previewImpact":
            await this.handlePreviewImpact(message.proposedScope);
            break;
          case "refreshContext":
            await this.update();
            break;
        }
      },
      null,
      this.disposables
    );
  }

  public dispose(): void {
    VisualContractBuilderPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const disposable = this.disposables.pop();
      if (disposable) disposable.dispose();
    }
  }

  private async handleAutoScope(): Promise<void> {
    const root = await this.resolveRoot();
    const modifiedFiles = this.getLiveContext?.().modifiedFiles ?? [];
    const openTabs: string[] = [];
    if (root && vscode.window.tabGroups?.all) {
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          const input = tab.input as { uri?: vscode.Uri } | undefined;
          if (input?.uri?.scheme === "file") {
            const rel = path.relative(root, input.uri.fsPath).replace(/\\/g, "/");
            if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) openTabs.push(rel);
          }
        }
      }
    }
    const paths = suggestAutoScope(modifiedFiles, openTabs);
    await this.panel.webview.postMessage?.({ type: "autoScopeResult", paths });
  }

  private async handlePreviewImpact(proposedScope?: { modify: string[]; read_only: string[] }): Promise<void> {
    if (!proposedScope) return;
    const live = this.getLiveContext?.();
    const modifiedFiles = live?.modifiedFiles ?? [];
    const currentScope = live?.currentScope ?? { modify: [], read_only: [] };
    const preview = calculateScopeImpact(modifiedFiles, currentScope, proposedScope);
    await this.panel.webview.postMessage?.({ type: "impactResult", modifiedCount: modifiedFiles.length, preview });
  }

  private async update(): Promise<void> {
    const root = await this.resolveRoot();
    const diagrams = root ? await discoverDiagrams(root) : [];
    const activeSymbols = extractSymbolsFromText(this.initialEditorText ?? vscode.window.activeTextEditor?.document.getText());
    const detectedFolders = root ? await discoverFolders(root) : ["src/**", "test/**"];
    const cssUri = typeof this.panel.webview.asWebviewUri === "function"
      ? String(sharedStylesheetUri(this.panel.webview, this.extensionUri))
      : "";
    this.panel.webview.html = renderVisualBuilderHtml(this.panel.webview.cspSource ?? "", cssUri, {
      diagrams,
      activeSymbols,
      detectedFolders
    });
  }

  private async resolveRoot(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) return undefined;
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (activeUri && activeUri.scheme === "file") {
      const activeFolder = vscode.workspace.getWorkspaceFolder(activeUri);
      if (activeFolder) {
        try {
          return await findRepositoryRoot(activeFolder.uri.fsPath);
        } catch {
          // Fall back to scanning folders
        }
      }
    }
    for (const folder of folders) {
      try {
        return await findRepositoryRoot(folder.uri.fsPath);
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private async handleSaveAndStart(payload: unknown): Promise<void> {
    const contract = this.validatePayload(payload);
    if (!contract) return;
    const root = await this.resolveRoot();
    if (!root) {
      void vscode.window.showErrorMessage("No Git repository root found for active workspace.");
      return;
    }
    const filePath = await this.saveContract(root, contract);
    if (!filePath) return;
    void vscode.window.showInformationMessage(`Saved contract "${contract.name}". Starting session...`);
    if (this.onStartContract) {
      await this.onStartContract(path.basename(filePath, path.extname(filePath)));
    }
    this.panel.dispose();
  }

  private async handleSaveOnly(payload: unknown): Promise<void> {
    const contract = this.validatePayload(payload);
    if (!contract) return;
    const root = await this.resolveRoot();
    if (!root) {
      void vscode.window.showErrorMessage("No Git repository root found for active workspace.");
      return;
    }
    const filePath = await this.saveContract(root, contract);
    if (!filePath) return;
    void vscode.window.showInformationMessage(`Saved contract template to .intent/${contract.name}.yaml`);
    const doc = await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(doc);
  }

  private async handleCopyPrompt(payload: unknown): Promise<void> {
    const contract = this.validatePayload(payload);
    if (!contract) return;
    await vscode.env.clipboard.writeText(generateAgentPrompt(contract));
    void vscode.window.showInformationMessage("AI Task Prompt copied to clipboard! Paste it into Cursor, Claude Code, Copilot, or Antigravity.");
  }

  private validatePayload(payload: unknown): Contract | undefined {
    if (!payload || typeof payload !== "object") {
      void vscode.window.showErrorMessage("Invalid contract data provided.");
      return undefined;
    }
    try {
      return normalizeTaskContract(contractSchema.parse(payload));
    } catch (error) {
      void vscode.window.showErrorMessage(`Validation failed: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  private async saveContract(root: string, contract: Contract): Promise<string | undefined> {
    const intentDir = path.join(root, ".intent");
    await fs.mkdir(intentDir, { recursive: true });
    await ensureIntentMetadataIgnored(root);
    const fileName = `${contract.name.toLowerCase().replace(/[^a-z0-9_-]/g, "-")}.yaml`;
    const filePath = path.join(intentDir, fileName);

    let fileExists = false;
    try {
      await fs.access(filePath);
      fileExists = true;
    } catch {
      fileExists = false;
    }
    if (fileExists) {
      let answer: string | undefined;
      try {
        answer = await vscode.window.showWarningMessage(
          `Contract template "${fileName}" already exists in .intent/. Do you want to overwrite it?`,
          { modal: true },
          "Overwrite"
        );
      } catch {
        // In environments where modal dialogs cannot be displayed (e.g. automated test windows),
        // safely abort rather than overwriting existing contract files (D12).
        return undefined;
      }
      if (answer !== "Overwrite") return undefined;
    }

    await fs.writeFile(filePath, YAML.stringify(contract, { indent: 2 }), "utf8");
    return filePath;
  }
}
