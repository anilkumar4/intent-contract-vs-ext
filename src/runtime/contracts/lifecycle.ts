import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import {
  discoverContracts,
  loadContract,
  loadEffectiveContractFromDisk,
  loadEffectiveContractFromTree
} from "../../contract/loader";
import type { Contract } from "../../contract/schema";
import { ensureIntentMetadataIgnored } from "../../contract/template";
import { gitBuffer, gitText } from "../../git/cli";
import { captureBaseline, releaseBaseline } from "../../git/snapshot";
import { readSession, removeSession, writeSession, type ContractSession } from "../../state/session";
import { toRepoPath } from "../../util/paths";
import { withRepoLock } from "./lock";
import { normalizeContractPath, policyTreeHash, unlinkIfPresent, type ContractSummary } from "./types";

export async function getActiveContract(root: string): Promise<ContractSummary> {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found. Start a contract first.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(session.activeContract, root);
  const policyTree = policyTreeHash(session);
  const yaml = (await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + repoPath])).toString("utf8");
  const effective = await loadEffectiveContractFromTree(root, policyTree, repoPath, yaml);
  return { path: repoPath, yaml, contract: effective.contract, session, activeTiers: effective.activeTiers };
}

export async function startIntentContract(
  root: string,
  name: string,
  options: { force?: boolean } = {}
): Promise<ContractSummary> {
  const files = await discoverContracts(root);
  const candidates: Array<{ file: string; contract: Contract }> = [];
  const invalidMatches: Array<{ file: string; message: string }> = [];
  for (const file of files) {
    const baseName = path.basename(file, path.extname(file));
    try {
      const contract = await loadContract(file);
      if (contract.name === name || baseName === name) {
        candidates.push({ file, contract });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (baseName === name) {
        invalidMatches.push({ file, message });
      } else {
        try {
          const raw = await fs.readFile(file, "utf8");
          const parsed = parse(raw) as Record<string, unknown> | null;
          if (parsed && typeof parsed === "object" && parsed.name === name) {
            invalidMatches.push({ file, message });
          }
        } catch {
          // Ignore
        }
      }
    }
  }
  if (candidates.length === 0) {
    if (invalidMatches.length > 0) throw new Error(`Contract "${name}" is invalid: ${invalidMatches[0].message}`);
    throw new Error("No valid contract named \"" + name + "\" was found in .intent/.");
  }
  if (candidates.length > 1) {
    throw new Error("More than one contract matches \"" + name + "\". Use a unique contract name or filename.");
  }

  return withRepoLock(root, async () => {
    const previous = await readSession(root);
    if (previous && !options.force) {
      throw new Error("An Intent Contract session is already active. Use --force to replace its baseline, or stop it first.");
    }
    await loadEffectiveContractFromDisk(root, candidates[0].file);
    await ensureIntentMetadataIgnored(root);
    const relative = toRepoPath(path.relative(root, candidates[0].file));
    const snapshot = await captureBaseline(root, candidates[0].contract.scope.read_only);
    const session: ContractSession = {
      ...snapshot,
      activeContract: relative,
      originalBaselineTreeHash: snapshot.baselineTreeHash
    };
    try {
      await writeSession(root, session);
    } catch (error) {
      await releaseBaseline(root, snapshot.baselineRef);
      throw error;
    }

    try {
      const verifiedRef = (await gitText(root, ["rev-parse", "--verify", session.baselineRef])).trim();
      if (!verifiedRef) await gitText(root, ["update-ref", session.baselineRef, snapshot.baselineTreeHash]);
    } catch {
      await gitText(root, ["update-ref", session.baselineRef, snapshot.baselineTreeHash]).catch(() => {});
    }

    if (previous) await releaseSessionBaselineRefs(root, previous);
    await pruneOrphanBaselineRefs(root, new Set([session.baselineRef, session.originalBaselineRef, session.amendedPolicyRef].filter(Boolean) as string[]));
    await unlinkIfPresent(path.join(root, ".intent", ".violations.md"));
    const baselineYaml = (await gitBuffer(root, ["cat-file", "blob", snapshot.baselineTreeHash + ":" + relative])).toString("utf8");
    const effective = await loadEffectiveContractFromTree(root, snapshot.baselineTreeHash, relative, baselineYaml);
    return { path: relative, yaml: baselineYaml, contract: effective.contract, session };
  });
}

export async function stopIntentContract(root: string): Promise<void> {
  return withRepoLock(root, async () => {
    const session = await readSession(root);
    await removeSession(root);
    if (session) await releaseSessionBaselineRefs(root, session);
    await pruneOrphanBaselineRefs(root, new Set());
    await unlinkIfPresent(path.join(root, ".intent", ".violations.md"));
  });
}

export async function ensurePolicyBaselineRef(root: string, session: ContractSession): Promise<ContractSession> {
  if (session.baselineRef) {
    let refOk = false;
    try {
      refOk = Boolean((await gitText(root, ["rev-parse", "--verify", session.baselineRef])).trim());
    } catch {
      refOk = false;
    }
    if (!refOk) {
      try {
        await gitText(root, ["cat-file", "-e", `${session.baselineTreeHash}^{tree}`]);
        await gitText(root, ["update-ref", session.baselineRef, session.baselineTreeHash]);
      } catch {
        await removeSession(root).catch(() => {});
        throw new Error(
          `The active contract baseline ref (${session.baselineRef}) was pruned from Git. The dead session was stopped. Run 'intent-contract start <contract>' to start a fresh session.`
        );
      }
    }
  }

  const policyTree = policyTreeHash(session);
  if (policyTree === session.baselineTreeHash) return session;
  const targetRef = session.amendedPolicyTreeHash ? session.amendedPolicyRef : session.originalBaselineRef;
  if (targetRef) {
    try {
      const pinnedTree = (await gitText(root, ["rev-parse", "--verify", `${targetRef}^{tree}`])).trim();
      if (pinnedTree === policyTree) return session;
    } catch {
      // Recreate below if tree is still available.
    }
  }

  try {
    await gitText(root, ["cat-file", "-e", `${policyTree}^{tree}`]);
  } catch {
    throw new Error(
      `The active policy baseline ${policyTree} is no longer available in Git. Stop the session and start a new baseline with --force.`
    );
  }

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  if (session.amendedPolicyTreeHash) {
    const amendedPolicyRef = session.amendedPolicyRef ?? `refs/intent-contract/baselines/amended-${suffix}`;
    await gitText(root, ["update-ref", amendedPolicyRef, policyTree]);
    const updated = { ...session, amendedPolicyRef };
    try {
      await writeSession(root, updated);
    } catch (error) {
      if (!session.amendedPolicyRef) await releaseBaseline(root, amendedPolicyRef);
      throw error;
    }
    return updated;
  }

  const originalBaselineRef = session.originalBaselineRef ?? `refs/intent-contract/baselines/policy-${suffix}`;
  await gitText(root, ["update-ref", originalBaselineRef, policyTree]);
  const updated = { ...session, originalBaselineRef };
  try {
    await writeSession(root, updated);
  } catch (error) {
    if (!session.originalBaselineRef) await releaseBaseline(root, originalBaselineRef);
    throw error;
  }
  return updated;
}

export async function releaseSessionBaselineRefs(root: string, session: ContractSession): Promise<void> {
  await releaseBaseline(root, session.baselineRef);
  if (session.originalBaselineRef && session.originalBaselineRef !== session.baselineRef) {
    await releaseBaseline(root, session.originalBaselineRef);
  }
  if (session.amendedPolicyRef && session.amendedPolicyRef !== session.baselineRef && session.amendedPolicyRef !== session.originalBaselineRef) {
    await releaseBaseline(root, session.amendedPolicyRef);
  }
}

async function pruneOrphanBaselineRefs(root: string, activeRefs: Set<string>): Promise<void> {
  try {
    const active = await readSession(root);
    if (active) {
      if (active.baselineRef) activeRefs.add(active.baselineRef);
      if (active.originalBaselineRef) activeRefs.add(active.originalBaselineRef);
      if (active.amendedPolicyRef) activeRefs.add(active.amendedPolicyRef);
    }
    const raw = await gitText(root, ["for-each-ref", "--format=%(refname)", "refs/intent-contract/baselines/"]);
    for (const ref of raw.split("\n").map((l) => l.trim()).filter(Boolean)) {
      if (!activeRefs.has(ref)) await gitText(root, ["update-ref", "-d", ref]).catch(() => {});
    }
  } catch {
    // Ignore
  }
}
