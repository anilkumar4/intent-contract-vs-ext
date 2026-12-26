import fs from "node:fs/promises";
import path from "node:path";
import { restoreSymbolFromBaseline } from "../../ast/tsSymbols";
import { loadEffectiveContractFromTree } from "../../contract/loader";
import { detectFindingsForWorkspaceDetailed } from "../../detectors";
import type { Finding } from "../../detectors/types";
import { gitBuffer } from "../../git/cli";
import { diffTrees } from "../../git/diff";
import { ensureSafeParentDirectories, revertFileToBaseline, revertHunkToBaseline } from "../../git/revert";
import { createWorkingTreeSnapshot } from "../../git/snapshot";
import { readSession } from "../../state/session";
import { filterActiveFindings, readCodeownersEntries, readWaiversForContract } from "../../state/waivers";
import { resolveRepoFile } from "../../util/paths";
import { ensurePolicyBaselineRef, getActiveContract } from "./lifecycle";
import { withRepoLock } from "./lock";
import { normalizeContractPath, policyTreeHash, type OutOfScopePreview, type RevertOutOfScopeResult } from "./types";

function isScopeViolation(finding: Finding): boolean {
  return finding.detector === "scope" && (finding.rule === "outside_modify" || finding.rule === "read_only");
}

async function analyzeActiveScopeFiles(root: string) {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(session.activeContract, root);
  const policyTree = policyTreeHash(session);
  const contractYaml = (await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + repoPath])).toString("utf8");
  const effective = await loadEffectiveContractFromTree(root, policyTree, repoPath, contractYaml);
  const contract = effective.contract;
  const currentTree = await createWorkingTreeSnapshot(root, contract.scope.read_only);
  const diff = await diffTrees(root, policyTree, currentTree);
  const { findings: allFindings } = await detectFindingsForWorkspaceDetailed(root, policyTree, diff, contract, repoPath);
  const waivers = await readWaiversForContract(root, contract.allow_exceptions);
  const codeowners = contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(root) : undefined;
  const activeFindings = filterActiveFindings(allFindings, waivers, Date.now(), contract, codeowners);

  const scopeFiles = new Set<string>();
  const nonScopeFiles = new Set<string>();
  for (const finding of activeFindings) {
    if (isScopeViolation(finding)) scopeFiles.add(finding.file);
    else nonScopeFiles.add(finding.file);
  }
  for (const file of scopeFiles) nonScopeFiles.delete(file);
  return { policyTree, diff, scopeFiles, nonScopeFiles };
}

export async function previewOutOfScopeRevert(root: string): Promise<OutOfScopePreview> {
  const { scopeFiles, nonScopeFiles } = await analyzeActiveScopeFiles(root);
  return {
    scopeFiles: [...scopeFiles].sort(),
    skippedNonScopeFiles: [...nonScopeFiles].sort()
  };
}

export async function revertOutOfScopeFilesDetailed(root: string, files?: string[]): Promise<RevertOutOfScopeResult> {
  const { policyTree, diff, scopeFiles, nonScopeFiles } = await analyzeActiveScopeFiles(root);
  const requested = files?.map((file) => normalizeContractPath(file, root));
  if (requested) {
    const invalid = requested.filter((file) => !scopeFiles.has(file));
    if (invalid.length > 0) throw new Error("These files do not have active scope violations: " + invalid.join(", "));
  }
  const selected = [...new Set(requested ?? [...scopeFiles])].sort();
  const revertedChanges = new Set<string>();
  const reverted: string[] = [];
  for (const file of selected) {
    const change = diff.changes.find((item) => item.file === file || item.oldFile === file || item.newFile === file);
    if (!change) continue;
    const changeKey = `${change.status}:${change.oldFile ?? ""}:${change.newFile ?? ""}:${change.file}`;
    if (revertedChanges.has(changeKey)) {
      reverted.push(file);
      continue;
    }
    await revertFileToBaseline(root, policyTree, change);
    revertedChanges.add(changeKey);
    reverted.push(file);
  }
  return { reverted, skippedNonScopeFiles: [...nonScopeFiles].sort() };
}

export async function revertOutOfScopeFiles(root: string, files?: string[]): Promise<string[]> {
  return (await revertOutOfScopeFilesDetailed(root, files)).reverted;
}

export async function revertIntentFile(root: string, file: string): Promise<void> {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(file, root);
  const policyTree = policyTreeHash(session);
  const active = await getActiveContract(root);
  const currentTree = await createWorkingTreeSnapshot(root, active.contract.scope.read_only);
  const diff = await diffTrees(root, policyTree, currentTree);
  const change = diff.changes.find((item) => item.file === repoPath || item.oldFile === repoPath || item.newFile === repoPath);
  if (!change) throw new Error("The file has no changes relative to the active baseline: " + repoPath);
  await revertFileToBaseline(root, policyTree, change);
}

export async function revertIntentHunk(root: string, file: string, targetLine: number): Promise<boolean> {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(file, root);
  const policyTree = policyTreeHash(session);
  const active = await getActiveContract(root);
  const currentTree = await createWorkingTreeSnapshot(root, active.contract.scope.read_only);
  const diff = await diffTrees(root, policyTree, currentTree);
  const change = diff.changes.find((item) => item.file === repoPath || item.oldFile === repoPath || item.newFile === repoPath);
  if (!change) throw new Error("The file has no changes relative to the active baseline: " + repoPath);
  return revertHunkToBaseline(root, policyTree, change, targetLine);
}

export async function revertIntentSymbol(
  root: string,
  file: string,
  selector: string | number
): Promise<{ restored: boolean; symbolName?: string; action?: string }> {
  return withRepoLock(root, async () => {
    const existing = await readSession(root);
    if (!existing) throw new Error("No active Intent Contract session was found.");
    const session = await ensurePolicyBaselineRef(root, existing);
    const repoPath = normalizeContractPath(file, root);
    const policyTree = policyTreeHash(session);
    const baselineSource = (await gitBuffer(root, ["cat-file", "blob", `${policyTree}:${repoPath}`])).toString("utf8");
    const absPath = resolveRepoFile(root, repoPath);
    await ensureSafeParentDirectories(root, path.dirname(absPath));
    const currentSource = await fs.readFile(absPath, "utf8");
    const result = await restoreSymbolFromBaseline(baselineSource, currentSource, repoPath, selector);
    if (result.restored) await fs.writeFile(absPath, result.content, "utf8");
    return { restored: result.restored, symbolName: result.symbolName, action: result.action };
  });
}
