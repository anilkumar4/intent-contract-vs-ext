import path from "node:path";
import * as vscode from "vscode";
import type { ContractSession } from "../state/session";
import { toRepoPath } from "../util/paths";
import { mutateContractFile, patternCoversTarget, readStringList, setStringList } from "./scopeHelpers/yamlOps";

export async function addSymbolToScope(
  root: string,
  getSession: () => ContractSession | undefined,
  onReload: () => Promise<void>,
  symbolOverride?: string
): Promise<void> {
  let symbol = symbolOverride?.trim();
  if (!symbol) {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      const selectionText = editor.document.getText(editor.selection).trim();
      if (selectionText && !selectionText.includes("\n") && selectionText.length < 100) {
        symbol = selectionText;
      } else {
        const wordRange = editor.document.getWordRangeAtPosition(editor.selection.active);
        if (wordRange) {
          symbol = editor.document.getText(wordRange).trim();
        }
      }
    }
  }

  if (!symbol) {
    symbol = await vscode.window.showInputBox({
      prompt: "Enter symbol name (function, class, variable) to allow modifying in the active scope",
      placeHolder: "e.g. calculateTotal, UserService, parseConfig"
    });
    symbol = symbol?.trim();
  }

  if (!symbol) return;

  await mutateContractFile(root, getSession, onReload, (doc, repoPath) => {
    const contractName = String(doc.get("name") ?? repoPath);
    const symbols = readStringList(doc, ["scope", "modify_symbols"]);
    if (symbols.includes(symbol!)) {
      void vscode.window.showInformationMessage(`Symbol "${symbol}" is already in scope.modify_symbols for "${contractName}".`);
      return { changed: false };
    }
    setStringList(doc, ["scope", "modify_symbols"], [...symbols, symbol!]);
    return {
      changed: true,
      reason: `add symbol ${symbol}`,
      message: `Added symbol "${symbol}" to scope.modify_symbols in ${contractName}.`
    };
  });
}

export async function addFileToScope(
  root: string,
  getSession: () => ContractSession | undefined,
  onReload: () => Promise<void>,
  uriOverride?: vscode.Uri
): Promise<void> {
  const fileUri = uriOverride ?? vscode.window.activeTextEditor?.document.uri;
  if (!fileUri || fileUri.scheme !== "file") {
    void vscode.window.showWarningMessage("No file selected or active editor to add to scope.");
    return;
  }

  const relative = toRepoPath(path.relative(root, fileUri.fsPath));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    void vscode.window.showErrorMessage(`File "${fileUri.fsPath}" is outside the repository workspace.`);
    return;
  }

  await mutateContractFile(root, getSession, onReload, (doc, repoPath) => {
    const contractName = String(doc.get("name") ?? repoPath);
    const modify = readStringList(doc, ["scope", "modify"]);
    const readOnly = readStringList(doc, ["scope", "read_only"]);

    const nextReadOnly = readOnly.filter((p) => p !== relative);
    if (patternCoversTarget(relative, nextReadOnly)) {
      const exclusion = `!${relative}`;
      if (!nextReadOnly.includes(exclusion)) nextReadOnly.push(exclusion);
    }

    const nextModify = modify.filter((p) => p !== `!${relative}`);
    if (nextModify.includes(relative)) {
      void vscode.window.showInformationMessage(`File "${relative}" is already in scope.modify.`);
      return { changed: false };
    }
    nextModify.push(relative);

    setStringList(doc, ["scope", "modify"], nextModify);
    if (readOnly.length > 0 || nextReadOnly.length > 0) {
      setStringList(doc, ["scope", "read_only"], nextReadOnly);
    }
    return {
      changed: true,
      reason: `add file ${relative} to modify`,
      message: `Added "${relative}" to scope.modify in ${contractName}.`
    };
  });
}

export async function markFileReadOnly(
  root: string,
  getSession: () => ContractSession | undefined,
  onReload: () => Promise<void>,
  uriOverride?: vscode.Uri
): Promise<void> {
  const fileUri = uriOverride ?? vscode.window.activeTextEditor?.document.uri;
  if (!fileUri || fileUri.scheme !== "file") {
    void vscode.window.showWarningMessage("No file selected or active editor to mark read-only.");
    return;
  }

  const relative = toRepoPath(path.relative(root, fileUri.fsPath));
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    void vscode.window.showErrorMessage(`File "${fileUri.fsPath}" is outside the repository workspace.`);
    return;
  }

  await mutateContractFile(root, getSession, onReload, (doc, repoPath) => {
    const contractName = String(doc.get("name") ?? repoPath);
    const modify = readStringList(doc, ["scope", "modify"]);
    const readOnly = readStringList(doc, ["scope", "read_only"]);

    const filteredModify = modify.filter((p) => p !== relative);
    if (filteredModify.length !== modify.length && !filteredModify.some((p) => !p.startsWith("!"))) {
      void vscode.window.showWarningMessage(
        `Cannot remove "${relative}" from scope.modify because it is the only modify pattern in ${contractName}. Add another modify glob first.`
      );
      return { changed: false };
    }

    const nextReadOnly = readOnly.filter((p) => p !== `!${relative}`);
    if (nextReadOnly.includes(relative)) {
      void vscode.window.showInformationMessage(`File "${relative}" is already in scope.read_only.`);
      return { changed: false };
    }
    nextReadOnly.push(relative);

    if (filteredModify.length !== modify.length) {
      setStringList(doc, ["scope", "modify"], filteredModify);
    }
    setStringList(doc, ["scope", "read_only"], nextReadOnly);
    return {
      changed: true,
      reason: `mark file ${relative} read_only`,
      message: `Marked "${relative}" as read_only in ${contractName}.`
    };
  });
}

export async function addPathPatternToScope(
  root: string,
  session: ContractSession | undefined,
  onReload: () => Promise<void>,
  pattern: string,
  mode: "modify" | "read_only"
): Promise<void> {
  await mutateContractFile(root, () => session, onReload, (doc, repoPath) => {
    const contractName = String(doc.get("name") ?? repoPath);
    const modify = readStringList(doc, ["scope", "modify"]);
    const readOnly = readStringList(doc, ["scope", "read_only"]);

    if (mode === "modify") {
      const nextReadOnly = readOnly.filter((p) => p !== pattern);
      if (patternCoversTarget(pattern, nextReadOnly)) {
        const exclusion = `!${pattern}`;
        if (!nextReadOnly.includes(exclusion)) nextReadOnly.push(exclusion);
      }
      const nextModify = modify.filter((p) => p !== `!${pattern}`);
      if (!nextModify.includes(pattern)) nextModify.push(pattern);
      setStringList(doc, ["scope", "modify"], nextModify);
      if (readOnly.length > 0 || nextReadOnly.length > 0) {
        setStringList(doc, ["scope", "read_only"], nextReadOnly);
      }
      return { changed: true, reason: `add pattern ${pattern} to modify` };
    }

    const filteredModify = modify.filter((p) => p !== pattern);
    if (filteredModify.length !== modify.length && !filteredModify.some((p) => !p.startsWith("!"))) {
      void vscode.window.showWarningMessage(
        `Cannot remove "${pattern}" from scope.modify because it is the only modify pattern in ${contractName}.`
      );
      return { changed: false };
    }
    const nextReadOnly = readOnly.filter((p) => p !== `!${pattern}`);
    if (!nextReadOnly.includes(pattern)) nextReadOnly.push(pattern);
    if (filteredModify.length !== modify.length) {
      setStringList(doc, ["scope", "modify"], filteredModify);
    }
    setStringList(doc, ["scope", "read_only"], nextReadOnly);
    return { changed: true, reason: `mark pattern ${pattern} read_only` };
  });
}
