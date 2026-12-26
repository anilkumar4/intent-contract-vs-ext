import * as vscode from "vscode";
import { listCheckpoints, rollbackToCheckpoint, saveCheckpoint } from "../git/checkpoints";
import { revertIntentFile, revertIntentHunk, revertIntentSymbol } from "../runtime/contracts";
import { generatePrContractSummary } from "../state/prSummary";
import { extendWaiverTtl, revokeWaiver } from "../state/waivers";
import { copyFindingsForAgent, openFindingDiff, revertFindingFile, waiveFinding } from "../ui/actions";
import { ArchitectureInspectorPanel } from "../ui/architectureInspector";
import { MissionControlDashboardPanel } from "../ui/dashboard";
import { addFileToScope, addSymbolToScope, markFileReadOnly } from "../ui/scopeHelpers";
import { showStatusMenu } from "../ui/statusMenu";
import type { FindingsGroupMode } from "../ui/treeView";
import { VisualContractBuilderPanel } from "../ui/visualBuilder";
import {
  applyPresetTemplate,
  configureAgentsPrompt,
  confirmDestructiveAction,
  errorMessage,
  exportComplianceReport,
  generateArchitectureDiagramPrompt,
  openReportIssueUrl,
  openVibeCodingGuide,
  unwrapFinding
} from "./helpers";
import type { ExtensionController } from "./sessionController";

export function registerExtensionCommands(context: vscode.ExtensionContext, controller: ExtensionController): void {
  const actionContext = controller.getActionContext();

  const revertOutOfScopeWithConfirm = async (): Promise<void> => {
    const repoRoot = controller.getRoot();
    if (!repoRoot) return;
    const preview = await controller.engine.previewRevertOutOfScope(repoRoot);
    if (preview.scopeFiles.length === 0) {
      void vscode.window.showInformationMessage(
        preview.skippedNonScopeFiles.length > 0
          ? `No out-of-scope files to revert. ${preview.skippedNonScopeFiles.length} in-scope file(s) have non-scope findings requiring targeted fixes.`
          : "No active out-of-scope files to revert."
      );
      return;
    }
    const listed = preview.scopeFiles.slice(0, 10).map((f) => `• ${f}`).join("\n");
    const overflow = preview.scopeFiles.length > 10 ? `\n…and ${preview.scopeFiles.length - 10} more file(s).` : "";
    const preservedNote = preview.skippedNonScopeFiles.length > 0
      ? `\n\nPreserved (not reverted): ${preview.skippedNonScopeFiles.length} in-scope file(s) with non-scope findings.`
      : "";
    const confirm = await vscode.window.showWarningMessage(
      `Revert ${preview.scopeFiles.length} out-of-scope file(s) to baseline?\n\n${listed}${overflow}${preservedNote}`,
      { modal: true },
      "Revert Files"
    );
    if (confirm !== "Revert Files") return;
    const result = await controller.engine.revertOutOfScope(repoRoot, preview.scopeFiles);
    await controller.runCheck("strict");
    void vscode.window.showInformationMessage(`Reverted ${result.reverted.length} out-of-scope file(s) to baseline.`);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("intentContract.start", () => controller.startContract()),
    vscode.commands.registerCommand("intentContract.stop", () => controller.stopContract()),
    vscode.commands.registerCommand("intentContract.recheck", () => controller.runCheck()),
    vscode.commands.registerCommand("intentContract.createTemplate", () => controller.createTemplate()),
    vscode.commands.registerCommand("intentContract.copyViolations", () => copyFindingsForAgent(actionContext)),
    vscode.commands.registerCommand("intentContract.configureAgents", async () => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (repoRoot) await configureAgentsPrompt(context, repoRoot);
    }),
    vscode.commands.registerCommand("intentContract.exportArchitectureDrift", () => controller.exportArchitectureDriftDiagram()),
    vscode.commands.registerCommand("intentContract.openDiff", async (value?: unknown) => {
      return openFindingDiff(unwrapFinding(value) ?? await controller.chooseCurrentFinding(), actionContext);
    }),
    vscode.commands.registerCommand("intentContract.openGuide", () => openVibeCodingGuide(context)),
    vscode.commands.registerCommand("intentContract.visualBuilder", () => {
      return VisualContractBuilderPanel.createOrShow(
        context.extensionUri,
        async (name) => {
          await controller.startContractByName(name);
        },
        () => {
          const currentContract = controller.getContract();
          return {
            modifiedFiles: controller.getChanges().map((c) => (c.newFile ?? c.file).replace(/\\/g, "/")),
            currentScope: currentContract ? { modify: currentContract.scope.modify, read_only: currentContract.scope.read_only } : undefined
          };
        }
      );
    }),
    vscode.commands.registerCommand("intentContract.openWalkthrough", () => {
      return vscode.commands.executeCommand("workbench.action.openWalkthrough", "anilkumar4.intent-contract#intentContractWalkthrough", false);
    }),
    vscode.commands.registerCommand("intentContract.openDashboard", () => {
      return MissionControlDashboardPanel.createOrShow(
        context.extensionUri,
        () => ({
          root: controller.getRoot(),
          session: controller.getSession(),
          contract: controller.getContract(),
          findings: controller.getFindings(),
          changes: controller.getChanges(),
          waivers: controller.getWaivers(),
          codeowners: controller.getCodeowners(),
          architectureAnalysis: controller.getLatestArchitectureAnalysis()
        }),
        () => controller.runCheck(),
        revertOutOfScopeWithConfirm,
        () => controller.stopContract()
      );
    }),
    vscode.commands.registerCommand("intentContract.archInit", async () => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (repoRoot) await generateArchitectureDiagramPrompt(repoRoot, controller.engine);
    }),
    vscode.commands.registerCommand("intentContract.visualizeArchitecture", async () => {
      const repoRoot = controller.getRoot();
      const activeContract = controller.getContract();
      if (!controller.getLatestArchitectureAnalysis() && repoRoot && controller.getSession() && activeContract?.architecture && activeContract.forbid.includes("architecture_drift")) {
        await controller.runCheck("strict");
      }
      return ArchitectureInspectorPanel.createOrShow(
        context.extensionUri,
        () => ({
          root: controller.getRoot(),
          session: controller.getSession(),
          contract: controller.getContract(),
          analysis: controller.getLatestArchitectureAnalysis(),
          diagramPath: controller.getContract()?.architecture?.diagram
        }),
        () => controller.runCheck(),
        async (file: string) => {
          const currentRoot = controller.getRoot();
          if (!currentRoot) return;
          const ok = await confirmDestructiveAction(
            `Revert "${file}" to the captured Intent Contract baseline?`,
            "Revert File"
          );
          if (!ok) return;
          await revertIntentFile(currentRoot, file);
          await controller.runCheck();
        }
      );
    }),
    vscode.commands.registerCommand("intentContract.addSymbolToScope", async (symbolArg?: string) => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (!repoRoot) return;
      await addSymbolToScope(repoRoot, () => controller.getSession(), async () => {
        await controller.reloadActiveContractAndSync(repoRoot);
      }, typeof symbolArg === "string" ? symbolArg : undefined);
    }),
    vscode.commands.registerCommand("intentContract.addFileToScope", async (uriArg?: vscode.Uri) => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (!repoRoot) return;
      await addFileToScope(repoRoot, () => controller.getSession(), async () => {
        await controller.reloadActiveContractAndSync(repoRoot);
      }, uriArg instanceof vscode.Uri ? uriArg : undefined);
    }),
    vscode.commands.registerCommand("intentContract.markFileReadOnly", async (uriArg?: vscode.Uri) => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (!repoRoot) return;
      await markFileReadOnly(repoRoot, () => controller.getSession(), async () => {
        await controller.reloadActiveContractAndSync(repoRoot);
      }, uriArg instanceof vscode.Uri ? uriArg : undefined);
    }),
    vscode.commands.registerCommand("intentContract.revertFile", async (value?: unknown) => {
      return revertFindingFile(unwrapFinding(value) ?? await controller.chooseCurrentFinding(), actionContext);
    }),
    vscode.commands.registerCommand("intentContract.revertHunk", async (value?: unknown) => {
      const target = unwrapFinding(value) ?? await controller.chooseCurrentFinding();
      const repoRoot = controller.getRoot();
      if (!target || !repoRoot) return;
      const ok = await confirmDestructiveAction(
        `Revert hunk at ${target.file}:${target.line ?? 1} to the captured baseline?`,
        "Revert Hunk"
      );
      if (!ok) return;
      try {
        const reverted = await revertIntentHunk(repoRoot, target.file, target.line ?? 1);
        if (!reverted) {
          void vscode.window.showWarningMessage(`No matching hunk found at ${target.file}:${target.line ?? 1}. Use Revert File if needed.`);
          return;
        }
        await controller.runCheck("strict");
        void vscode.window.showInformationMessage(`Reverted hunk at ${target.file}:${target.line ?? 1} to baseline.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not revert hunk: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.restoreSymbol", async (value?: unknown) => {
      const target = unwrapFinding(value) ?? await controller.chooseCurrentFinding();
      const repoRoot = controller.getRoot();
      if (!target || !repoRoot) return;
      const ok = await confirmDestructiveAction(
        `Restore AST symbol at ${target.file}:${target.line ?? 1} to its baseline version?`,
        "Restore Symbol"
      );
      if (!ok) return;
      try {
        const res = await revertIntentSymbol(repoRoot, target.file, target.line ?? 1);
        if (!res.restored) {
          void vscode.window.showWarningMessage(`No AST symbol change found at ${target.file}:${target.line ?? 1}. Try Revert Hunk instead.`);
          return;
        }
        await controller.runCheck("strict");
        void vscode.window.showInformationMessage(`Restored symbol "${res.symbolName ?? "symbol"}" (${res.action ?? "replaced"}) in ${target.file}.`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not restore symbol: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.groupFindings", async () => {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "By File", mode: "file" as FindingsGroupMode },
          { label: "By Severity", mode: "severity" as FindingsGroupMode },
          { label: "By Detector", mode: "detector" as FindingsGroupMode },
          { label: "By Persona (Architect / QA / Dev)", mode: "persona" as FindingsGroupMode }
        ],
        { placeHolder: "Group Intent Contract Findings" }
      );
      if (choice) controller.treeProvider.setGroupMode(choice.mode);
    }),
    vscode.commands.registerCommand("intentContract.filterFindings", async () => {
      const text = await vscode.window.showInputBox({
        prompt: "Filter findings by file, message, detector, or severity (leave empty to clear)",
        value: controller.treeProvider.getFilterText()
      });
      if (text !== undefined) controller.treeProvider.setFilterText(text);
    }),
    vscode.commands.registerCommand("intentContract.saveCheckpoint", async () => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (!repoRoot) return;
      const name = await vscode.window.showInputBox({
        prompt: "Enter a name for this baseline checkpoint (e.g., after-schema)",
        placeHolder: "step-1-complete"
      });
      if (!name) return;
      try {
        const info = await saveCheckpoint(repoRoot, name, controller.getContract()?.scope.read_only ?? []);
        void vscode.window.showInformationMessage(`Saved checkpoint "${info.name}" (${info.treeHash.slice(0, 8)}).`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not save checkpoint: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.rollbackCheckpoint", async () => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (!repoRoot) return;
      const items = await listCheckpoints(repoRoot);
      if (items.length === 0) {
        void vscode.window.showInformationMessage("No saved Intent Contract checkpoints found.");
        return;
      }
      const picked = await vscode.window.showQuickPick(
        items.map((c) => ({ label: c.name, description: c.treeHash.slice(0, 12) })),
        { placeHolder: "Choose checkpoint to roll back to" }
      );
      if (!picked) return;
      try {
        const res = await rollbackToCheckpoint(repoRoot, picked.label, controller.getContract()?.scope.read_only ?? []);
        await controller.runCheck("strict");
        void vscode.window.showInformationMessage(`Rolled back ${res.reverted.length} file(s) to checkpoint "${picked.label}".`);
      } catch (err) {
        void vscode.window.showErrorMessage(`Rollback failed: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.copyPrSummary", async () => {
      const activeSession = controller.getSession();
      const activeContract = controller.getContract();
      if (!activeSession || !activeContract) {
        void vscode.window.showWarningMessage("Start an Intent Contract session first.");
        return;
      }
      const markdown = generatePrContractSummary(
        activeSession,
        activeContract,
        controller.getFindings(),
        controller.getWaivers(),
        controller.getCodeowners()
      );
      await vscode.env.clipboard.writeText(markdown);
      void vscode.window.showInformationMessage("PR Contract Summary copied to clipboard.");
    }),
    vscode.commands.registerCommand("intentContract.scmPreCommitCheck", async () => {
      const repoRoot = controller.getRoot();
      if (!repoRoot || !controller.getSession()) {
        void vscode.window.showWarningMessage("No active Intent Contract session.");
        return;
      }
      try {
        const res = await controller.engine.check(repoRoot, { index: true, snapshotMode: "strict" });
        if (res.passed) {
          void vscode.window.showInformationMessage(`Intent Contract pre-commit check PASSED (${res.warningCount} warning(s)).`);
        } else {
          void vscode.window.showErrorMessage(`Intent Contract pre-commit check FAILED: ${res.errorCount} error(s), ${res.warningCount} warning(s).`);
        }
      } catch (err) {
        void vscode.window.showErrorMessage(`Pre-commit check failed: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.revokeWaiver", async (item?: { waiverId?: string }) => {
      const repoRoot = controller.getRoot();
      if (!repoRoot || !item?.waiverId) return;
      if (await revokeWaiver(repoRoot, item.waiverId)) {
        await controller.runCheck("strict");
        void vscode.window.showInformationMessage(`Revoked waiver ${item.waiverId.slice(0, 8)}.`);
      }
    }),
    vscode.commands.registerCommand("intentContract.extendWaiver", async (item?: { waiverId?: string }) => {
      const repoRoot = controller.getRoot();
      if (!repoRoot || !item?.waiverId) return;
      try {
        const maxTtlHours = controller.getContract()?.exceptions?.max_waiver_ttl_hours;
        if (await extendWaiverTtl(repoRoot, item.waiverId, 24, maxTtlHours)) {
          await controller.runCheck("strict");
          void vscode.window.showInformationMessage(`Extended waiver ${item.waiverId.slice(0, 8)} by 24 hours.`);
        }
      } catch (err) {
        void vscode.window.showErrorMessage(`Could not extend waiver: ${errorMessage(err)}`);
      }
    }),
    vscode.commands.registerCommand("intentContract.applyPreset", async () => {
      const repoRoot = await controller.resolveRepositoryRoot();
      if (repoRoot) await applyPresetTemplate(repoRoot);
    }),
    vscode.commands.registerCommand("intentContract.waiveFinding", (value?: unknown) => waiveFinding(unwrapFinding(value), actionContext)),
    vscode.commands.registerCommand("intentContract.exportReport", async () => {
      const repoRoot = controller.getRoot();
      const activeSession = controller.getSession();
      const activeContract = controller.getContract();
      if (!repoRoot || !activeSession || !activeContract) {
        void vscode.window.showWarningMessage("Start an Intent Contract session before exporting a compliance report.");
        return;
      }
      await exportComplianceReport(
        repoRoot,
        activeSession,
        activeContract,
        controller.getChanges(),
        controller.getFindings(),
        controller.getCodeowners()
      );
    }),
    vscode.commands.registerCommand("intentContract.reportIssue", () => openReportIssueUrl(context)),
    vscode.commands.registerCommand("intentContract.statusClick", () => showStatusMenu(controller.getStatusMenuContext()))
  );
}
