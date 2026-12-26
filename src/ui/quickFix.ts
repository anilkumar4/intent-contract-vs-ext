import * as vscode from "vscode";
import path from "node:path";
import type { Finding } from "../detectors/types";
import { toRepoPath } from "../util/paths";

export interface QuickFixContext {
  getRoot: () => string | undefined;
  getFindings: () => Finding[];
}

export class IntentContractCodeActionProvider implements vscode.CodeActionProvider {
  public static readonly providedCodeActionKinds = [
    vscode.CodeActionKind.QuickFix
  ];

  private readonly context: QuickFixContext;

  constructor(context: QuickFixContext) {
    this.context = context;
  }

  public provideCodeActions(
    document: vscode.TextDocument,
    range: vscode.Range | vscode.Selection,
    context: vscode.CodeActionContext
  ): vscode.CodeAction[] {
    const root = this.context.getRoot();
    if (!root || document.uri.scheme !== "file") return [];

    const relative = toRepoPath(path.relative(root, document.uri.fsPath));
    const intentDiagnostics = context.diagnostics.filter(
      (diag) => diag.source === "Intent Contract" || diag.source === "intent-contract"
    );

    if (intentDiagnostics.length === 0) return [];

    const actions: vscode.CodeAction[] = [];
    const allFindings = this.context.getFindings();
    const fileFindings = allFindings.filter((f) => f.file === relative);

    for (const diag of intentDiagnostics) {
      const codeValue = typeof diag.code === "object" && diag.code !== null ? String(diag.code.value) : diag.code !== undefined ? String(diag.code) : undefined;
      const matched = codeValue
        ? fileFindings.find((f) => f.id === codeValue)
        : fileFindings.find((f) => diag.message === f.message || diag.message.startsWith(`${f.message}.`));

      if (!matched || matched.detector === "scope") {
        const isProtectedScope = matched?.rule === "read_only" || matched?.rule === "outside_max_modify";
        const revertAction = new vscode.CodeAction(
          `Intent Contract: Revert "${relative}" to baseline snapshot`,
          vscode.CodeActionKind.QuickFix
        );
        revertAction.command = {
          command: "intentContract.revertFile",
          title: "Revert File",
          arguments: [matched ?? { file: relative }]
        };
        revertAction.isPreferred = isProtectedScope;
        revertAction.diagnostics = [diag];

        const addFileAction = new vscode.CodeAction(
          `Intent Contract: Add "${relative}" to allowed scope (modify)`,
          vscode.CodeActionKind.QuickFix
        );
        addFileAction.command = {
          command: "intentContract.addFileToScope",
          title: "Add File to Scope",
          arguments: [document.uri]
        };
        addFileAction.isPreferred = !isProtectedScope;
        addFileAction.diagnostics = [diag];

        actions.push(...(isProtectedScope ? [revertAction, addFileAction] : [addFileAction, revertAction]));
      }

      if (matched?.detector === "symbol_scope") {
        const messageSymbolMatch = /Changed symbol "([^"]+)"/.exec(matched.message);
        const extractedSymbol = messageSymbolMatch?.[1]?.trim();
        const wordRange = document.getWordRangeAtPosition(range.start);
        const cursorWord = wordRange ? document.getText(wordRange).trim() : undefined;
        const symbol = extractedSymbol && extractedSymbol !== "<top_level>" ? extractedSymbol : cursorWord;
        const addSymbolAction = new vscode.CodeAction(
          symbol
            ? `Intent Contract: Add symbol "${symbol}" to scope.modify_symbols`
            : "Intent Contract: Add active symbol to scope.modify_symbols",
          vscode.CodeActionKind.QuickFix
        );
        addSymbolAction.command = {
          command: "intentContract.addSymbolToScope",
          title: "Add Symbol to Scope",
          arguments: [symbol]
        };
        addSymbolAction.isPreferred = matched.rule !== "read_only_symbol";
        addSymbolAction.diagnostics = [diag];
        actions.push(addSymbolAction);
      }

      if (matched?.detector === "architecture_drift") {
        const archAction = new vscode.CodeAction(
          "Intent Contract: Inspect boundary breach in Architecture Inspector",
          vscode.CodeActionKind.QuickFix
        );
        archAction.command = {
          command: "intentContract.visualizeArchitecture",
          title: "Inspect in Architecture Inspector"
        };
        archAction.isPreferred = true;
        archAction.diagnostics = [diag];
        actions.push(archAction);
      }

      if (
        matched?.rule === "snapshot_modified" ||
        matched?.rule === "snapshot_deleted" ||
        matched?.rule === "inline_snapshot_changed"
      ) {
        const reviewSnapAction = new vscode.CodeAction(
          `Intent Contract: Review snapshot diff vs baseline`,
          vscode.CodeActionKind.QuickFix
        );
        reviewSnapAction.command = { command: "intentContract.openDiff", title: "Review Snapshot Diff", arguments: [matched] };
        reviewSnapAction.isPreferred = true;
        reviewSnapAction.diagnostics = [diag];

        const approveSnapAction = new vscode.CodeAction(
          `Intent Contract: Approve snapshot update (waive finding)`,
          vscode.CodeActionKind.QuickFix
        );
        approveSnapAction.command = { command: "intentContract.waiveFinding", title: "Approve Snapshot", arguments: [matched] };
        approveSnapAction.diagnostics = [diag];
        actions.push(reviewSnapAction, approveSnapAction);
      }

      if (matched) {
        const diffAction = new vscode.CodeAction(
          `Intent Contract: Open baseline diff for "${relative}"`,
          vscode.CodeActionKind.QuickFix
        );
        diffAction.command = { command: "intentContract.openDiff", title: "Open Diff", arguments: [matched] };
        diffAction.diagnostics = [diag];
        actions.push(diffAction);

        const revertHunkAction = new vscode.CodeAction(
          `Intent Contract: Revert hunk at line ${matched.line ?? 1}`,
          vscode.CodeActionKind.QuickFix
        );
        revertHunkAction.command = { command: "intentContract.revertHunk", title: "Revert Hunk", arguments: [matched] };
        revertHunkAction.diagnostics = [diag];
        actions.push(revertHunkAction);

        if (/\.(?:[mc]?[jt]sx?)$/i.test(relative)) {
          const restoreSymAction = new vscode.CodeAction(
            `Intent Contract: Restore symbol at line ${matched.line ?? 1}`,
            vscode.CodeActionKind.QuickFix
          );
          restoreSymAction.command = { command: "intentContract.restoreSymbol", title: "Restore Symbol", arguments: [matched] };
          restoreSymAction.diagnostics = [diag];
          actions.push(restoreSymAction);
        }

        const waiveAction = new vscode.CodeAction(
          `Intent Contract: Request waiver for finding`,
          vscode.CodeActionKind.QuickFix
        );
        waiveAction.command = { command: "intentContract.waiveFinding", title: "Waive Finding", arguments: [matched] };
        waiveAction.diagnostics = [diag];
        actions.push(waiveAction);
      }
    }

    return actions;
  }
}
