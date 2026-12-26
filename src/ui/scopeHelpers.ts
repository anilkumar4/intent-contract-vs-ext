import * as vscode from "vscode";
import path from "node:path";
import fs from "node:fs/promises";
import picomatch from "picomatch";
import { parseDocument, isSeq, type Document } from "yaml";
import { discoverContracts } from "../contract/loader";
import { createDefaultContract } from "../contract/template";
import { contractSchema } from "../contract/schema";
import { gitText } from "../git/cli";
import { updateContractInBaseline } from "../git/snapshot";
import { policyTreeHash, withRepoLock } from "../runtime/contracts";
import { writeSession, type ContractSession } from "../state/session";
import { toRepoPath } from "../util/paths";
import { matchesPatterns } from "../detectors/scope";

type MutateResult =
  | { changed: false }
  | { changed: true; message?: string; reason: string };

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

async function mutateContractFile(
  root: string,
  getSession: () => ContractSession | undefined,
  onReload: () => Promise<void>,
  mutator: (doc: Document, repoPath: string) => MutateResult
): Promise<void> {
  const initialSession = getSession();
  const target = await resolveContractFile(root, initialSession);
  if (!target) return;

  const contractAbsPath = path.join(root, target.repoPath);
  let shouldReload = false;
  let infoMessage: string | undefined;

  await withRepoLock(root, async () => {
    const rawYaml = await fs.readFile(contractAbsPath, "utf8");
    const doc = parseDocument(rawYaml);
    if (doc.errors.length > 0) {
      void vscode.window.showErrorMessage(`Cannot update invalid YAML in ${target.repoPath}: ${doc.errors[0].message}`);
      return;
    }

    const outcome = mutator(doc, target.repoPath);
    if (!outcome.changed) return;

    const validated = contractSchema.safeParse(doc.toJS());
    if (!validated.success) {
      const details = validated.error.issues.map((issue) => `${issue.path.join(".") || "contract"}: ${issue.message}`).join("; ");
      void vscode.window.showErrorMessage(`Contract update rejected (would produce invalid YAML): ${details}`);
      return;
    }

    const nextYaml = doc.toString();
    await fs.writeFile(contractAbsPath, nextYaml, "utf8");

    const session = getSession();
    if (session && session.activeContract === target.repoPath) {
      const synced = await syncBaselineContractLocked(root, session, target.repoPath, rawYaml, contractAbsPath, outcome.reason);
      if (!synced) return;
      shouldReload = true;
    }
    infoMessage = outcome.message;
  });

  if (shouldReload) {
    await onReload();
  }
  if (infoMessage) {
    void vscode.window.showInformationMessage(infoMessage);
  }
}

function readStringList(doc: Document, pathSegments: string[]): string[] {
  const node = doc.getIn(pathSegments, true);
  if (isSeq(node)) {
    return node.items
      .map((item) => (typeof item === "object" && item !== null && "value" in item ? String(item.value) : String(item)))
      .filter((s) => s.length > 0);
  }
  const raw = doc.getIn(pathSegments);
  return Array.isArray(raw) ? raw.map((v) => String(v)) : [];
}

function setStringList(doc: Document, pathSegments: string[], values: string[]): void {
  const node = doc.getIn(pathSegments, true);
  if (isSeq(node)) {
    const seq = doc.createNode(values);
    seq.flow = node.flow;
    doc.setIn(pathSegments, seq);
    return;
  }
  doc.setIn(pathSegments, doc.createNode(values));
}

function patternCoversTarget(target: string, patterns: string[]): boolean {
  const normalizedTarget = target.replace(/\\/g, "/");
  if (matchesPatterns(normalizedTarget, patterns)) return true;
  // When target itself is a glob (e.g. "src/foo/**"), probe a synthetic child path inside it.
  if (/[*?[{]/.test(normalizedTarget)) {
    const probe = normalizedTarget
      .replace(/\/\*\*$/, "/__probe__.ts")
      .replace(/\*$/, "__probe__.ts");
    const positive = patterns.filter((p) => !p.startsWith("!"));
    const negative = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
    const matchesPos = positive.some((p) => picomatch.isMatch(probe, p.replace(/\\/g, "/"), { dot: true }));
    const matchesNeg = negative.some((p) => picomatch.isMatch(probe, p.replace(/\\/g, "/"), { dot: true }));
    return matchesPos && !matchesNeg;
  }
  return false;
}

async function resolveContractFile(
  root: string,
  session: ContractSession | undefined
): Promise<{ repoPath: string } | undefined> {
  if (session?.activeContract) {
    return { repoPath: session.activeContract };
  }

  const contracts = await discoverContracts(root);
  if (contracts.length === 0) {
    const action = await vscode.window.showWarningMessage(
      "No contract files found in .intent/. Would you like to create default.yaml?",
      "Create Contract",
      "Cancel"
    );
    if (action === "Create Contract") {
      const createdPath = await createDefaultContract(root);
      return { repoPath: toRepoPath(path.relative(root, createdPath)) };
    }
    return undefined;
  }

  if (contracts.length === 1) {
    return { repoPath: toRepoPath(path.relative(root, contracts[0])) };
  }

  const pickItems = contracts.map((filePath) => ({
    label: path.basename(filePath),
    description: toRepoPath(path.relative(root, filePath)),
    repoPath: toRepoPath(path.relative(root, filePath))
  }));

  const selected = await vscode.window.showQuickPick(pickItems, {
    placeHolder: "Select contract file to modify"
  });

  return selected ? { repoPath: selected.repoPath } : undefined;
}

async function syncBaselineContractLocked(
  root: string,
  session: ContractSession,
  contractRepoPath: string,
  previousYaml: string,
  contractAbsPath: string,
  reason: string
): Promise<boolean> {
  try {
    const blobSha = (await gitText(root, ["hash-object", "-w", contractRepoPath])).trim();
    const currentBaseTree = policyTreeHash(session);
    const newBaseTree = await updateContractInBaseline(root, currentBaseTree, contractRepoPath, blobSha);

    // Keep originalBaselineTreeHash and originalBaselineRef strictly immutable for auditability.
    if (!session.originalBaselineTreeHash) {
      session.originalBaselineTreeHash = session.baselineTreeHash;
    }
    session.amendedPolicyTreeHash = newBaseTree;
    const amendedRef = session.amendedPolicyRef ?? `refs/intent-contract/baselines/amended-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
    await gitText(root, ["update-ref", amendedRef, newBaseTree]);
    session.amendedPolicyRef = amendedRef;
    session.amendments = [
      ...(session.amendments ?? []),
      {
        timestamp: new Date().toISOString(),
        path: contractRepoPath,
        previousTree: currentBaseTree,
        newTree: newBaseTree,
        reason
      }
    ];
    await writeSession(root, session);
    return true;
  } catch (err) {
    await fs.writeFile(contractAbsPath, previousYaml, "utf8").catch(() => {});
    void vscode.window.showErrorMessage(
      `Reverted contract update because syncing the active Git baseline failed: ${err instanceof Error ? err.message : String(err)}`
    );
    return false;
  }
}
