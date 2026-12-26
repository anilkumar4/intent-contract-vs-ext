import * as vscode from "vscode";
import packageManifest from "../package.json";
import { invalidateAstAdapterCache } from "./ast/adapter";
import { BaselineContentProvider } from "./ui/baselineContentProvider";
import { registerChatAndLmIntegration } from "./ui/chatIntegration";
import { ContractCustomEditorProvider } from "./ui/contractCustomEditor";
import { createScopedWorkspaceWatcher } from "./ui/fileWatcher";
import { IntentContractHoverProvider } from "./ui/hoverProvider";
import { IntentContractCodeActionProvider } from "./ui/quickFix";
import { IntentTestingController } from "./ui/testingController";
import { VisualContractBuilderPanel } from "./ui/visualBuilder";
import { registerContractYamlIntelligence } from "./ui/yamlIntelligence";
import { registerExtensionCommands } from "./extension/commands";
import { openVibeCodingGuide } from "./extension/helpers";
import { ExtensionController } from "./extension/sessionController";

let activeController: ExtensionController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  if (vscode.workspace.isTrusted) {
    const configuredWasmDir = vscode.workspace.getConfiguration("intentContract").get<string>("treeSitterWasmDir", "");
    if (configuredWasmDir) {
      process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR = configuredWasmDir;
    }
  }

  const controller = new ExtensionController(context);
  activeController = controller;
  context.subscriptions.push(...controller.getDisposables());

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider("intent-contract-architecture", {
      onDidChange: controller.architecturePreviewEmitter.event,
      provideTextDocumentContent: () => controller.getArchitecturePreviewText()
    }),
    vscode.window.registerTreeDataProvider("intentContractSession", controller.sessionTreeProvider),
    vscode.window.registerTreeDataProvider("intentContractFindings", controller.treeProvider),
    vscode.window.registerTreeDataProvider("intentContractWaivers", controller.waiversTreeProvider),
    vscode.window.registerTreeDataProvider("intentContractPulse", controller.pulseTreeProvider),
    vscode.window.registerFileDecorationProvider(controller.fileDecorationProvider),
    vscode.languages.registerHoverProvider(
      { scheme: "file" },
      new IntentContractHoverProvider(() => controller.getHoverState())
    ),
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, controller.codeLensProvider),
    vscode.languages.registerCodeActionsProvider(
      { scheme: "file" },
      new IntentContractCodeActionProvider({
        getRoot: () => controller.getRoot(),
        getFindings: () => controller.getFindings()
      }),
      { providedCodeActionKinds: IntentContractCodeActionProvider.providedCodeActionKinds }
    )
  );
  const baselineProvider = new BaselineContentProvider(
    () => controller.getRoot(),
    () => controller.getSession()
  );
  context.subscriptions.push(
    baselineProvider,
    vscode.workspace.registerTextDocumentContentProvider("intent-baseline", baselineProvider)
  );

  registerChatAndLmIntegration(
    context,
    controller.engine,
    () => controller.getRoot(),
    () => controller.runCheck("strict")
  );
  registerContractYamlIntelligence(context);
  if (typeof vscode.window.registerCustomEditorProvider === "function") {
    context.subscriptions.push(
      vscode.window.registerCustomEditorProvider(
        ContractCustomEditorProvider.viewType,
        new ContractCustomEditorProvider(context.extensionUri)
      )
    );
  }
  if (typeof vscode.window.registerWebviewPanelSerializer === "function") {
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer("intentContractDashboard", {
        async deserializeWebviewPanel(panel) {
          panel.dispose();
          await vscode.commands.executeCommand("intentContract.openDashboard");
        }
      }),
      vscode.window.registerWebviewPanelSerializer("intentContractArchitectureInspector", {
        async deserializeWebviewPanel(panel) {
          panel.dispose();
          await vscode.commands.executeCommand("intentContract.visualizeArchitecture");
        }
      }),
      vscode.window.registerWebviewPanelSerializer("intentContractVisualBuilder", {
        async deserializeWebviewPanel(panel) {
          panel.dispose();
          await vscode.commands.executeCommand("intentContract.visualBuilder");
        }
      })
    );
  }
  registerExtensionCommands(context, controller);

  const testingController = new IntentTestingController({
    getRoot: () => controller.getRoot(),
    getContract: () => controller.getContract(),
    getChanges: () => controller.getChanges(),
    getArchitectureAnalysis: () => controller.getLatestArchitectureAnalysis()
  });
  context.subscriptions.push(testingController);
  controller.onStateUpdated = () => {
    void testingController.refresh();
  };
  void testingController.refresh();

  let scopedWatcher = createScopedWorkspaceWatcher({
    isIgnored: (uri) => controller.isIgnored(uri),
    onEvent: () => controller.scheduleCheck()
  });
  context.subscriptions.push(
    { dispose: () => scopedWatcher.dispose() },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("intentContract.treeSitterWasmDir")) {
        invalidateAstAdapterCache();
        if (!vscode.workspace.isTrusted) {
          delete process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR;
          return;
        }
        const nextDir = vscode.workspace.getConfiguration("intentContract").get<string>("treeSitterWasmDir", "");
        if (nextDir) process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR = nextDir;
        else delete process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR;
      }
      if (event.affectsConfiguration("files.watcherExclude")) {
        scopedWatcher.dispose();
        scopedWatcher = createScopedWorkspaceWatcher({
          isIgnored: (uri) => controller.isIgnored(uri),
          onEvent: () => controller.scheduleCheck()
        });
      }
      if (event.affectsConfiguration("intentContract.ignoredPaths") || event.affectsConfiguration("intentContract.severityOverrides")) {
        controller.resetIgnoredOverridesWarning();
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (!controller.isIgnored(document.uri)) controller.scheduleCheck();
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void controller.syncWorkspaceFolders();
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (!editor || editor.document.uri.scheme !== "file") return;
      controller.gutterDecorator.applyToEditor(editor);
      void controller.syncActiveWorkspaceFolder(editor.document.uri);
    })
  );

  await controller.restoreSession();

  const extensionVersion = (context.extension?.packageJSON as { version?: string } | undefined)?.version ?? packageManifest.version;
  const lastSeenVersion = context.globalState.get<string>("lastSeenGuideVersion");
  const versionLine = (v: string | undefined): string => {
    const match = /^(\d+\.\d+)/.exec(v ?? "");
    return match ? match[1] : "";
  };
  if (versionLine(lastSeenVersion) !== versionLine(extensionVersion)) {
    void context.globalState.update("lastSeenGuideVersion", extensionVersion);
    void vscode.window.showInformationMessage(
      `Welcome to Intent Contract v${extensionVersion}! Guard your workspace during vibe coding with autonomous agents.`,
      "Open Walkthrough",
      "Visual Contract Builder",
      "Open Guide"
    ).then(async (action) => {
      if (action === "Open Walkthrough") {
        await vscode.commands.executeCommand("workbench.action.openWalkthrough", "anilkumar4.intent-contract#intentContractWalkthrough", false);
      } else if (action === "Visual Contract Builder") {
        await VisualContractBuilderPanel.createOrShow(context.extensionUri, async (name) => {
          await controller.startContractByName(name);
        });
      } else if (action === "Open Guide") {
        await openVibeCodingGuide(context);
      }
    });
  }
}

export function deactivate(): void {
  activeController?.dispose();
  activeController = undefined;
}
