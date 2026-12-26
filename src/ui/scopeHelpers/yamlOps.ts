import fs from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import * as vscode from "vscode";
import { isSeq, parseDocument, type Document } from "yaml";
import { discoverContracts } from "../../contract/loader";
import { contractSchema } from "../../contract/schema";
import { createDefaultContract } from "../../contract/template";
import { matchesPatterns } from "../../detectors/scope";
import { gitText } from "../../git/cli";
import { updateContractInBaseline } from "../../git/snapshot";
import { policyTreeHash, withRepoLock } from "../../runtime/contracts";
import { writeSession, type ContractSession } from "../../state/session";
import { toRepoPath } from "../../util/paths";

export type MutateResult =
  | { changed: false }
  | { changed: true; message?: string; reason: string };

export async function mutateContractFile(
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

export function readStringList(doc: Document, pathSegments: string[]): string[] {
  const node = doc.getIn(pathSegments, true);
  if (isSeq(node)) {
    return node.items
      .map((item) => (typeof item === "object" && item !== null && "value" in item ? String(item.value) : String(item)))
      .filter((s) => s.length > 0);
  }
  const raw = doc.getIn(pathSegments);
  return Array.isArray(raw) ? raw.map((v) => String(v)) : [];
}

export function setStringList(doc: Document, pathSegments: string[], values: string[]): void {
  const node = doc.getIn(pathSegments, true);
  if (isSeq(node)) {
    const seq = doc.createNode(values);
    seq.flow = node.flow;
    doc.setIn(pathSegments, seq);
    return;
  }
  doc.setIn(pathSegments, doc.createNode(values));
}

export function patternCoversTarget(target: string, patterns: string[]): boolean {
  const normalizedTarget = target.replace(/\\/g, "/");
  if (matchesPatterns(normalizedTarget, patterns)) return true;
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
