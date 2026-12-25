import { gitBuffer, gitText } from "./cli";
import { createWorkingTreeSnapshot } from "./snapshot";
import { diffTrees } from "./diff";
import { revertFileToBaseline } from "./revert";

const CHECKPOINT_PREFIX = "refs/intent-contract/checkpoints/";

export interface CheckpointInfo {
  name: string;
  ref: string;
  treeHash: string;
}

export async function saveCheckpoint(
  root: string,
  name: string,
  readOnlyPatterns: string[] = []
): Promise<CheckpointInfo> {
  const safeName = sanitizeCheckpointName(name);
  const treeHash = await createWorkingTreeSnapshot(root, readOnlyPatterns, { mode: "strict" });
  const ref = `${CHECKPOINT_PREFIX}${safeName}`;
  await gitText(root, ["update-ref", ref, treeHash]);
  return { name: safeName, ref, treeHash };
}

export async function listCheckpoints(root: string): Promise<CheckpointInfo[]> {
  const raw = await gitText(root, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    CHECKPOINT_PREFIX
  ]).catch(() => "");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [ref, treeHash] = line.split(/\s+/);
      return {
        name: ref.slice(CHECKPOINT_PREFIX.length),
        ref,
        treeHash
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function rollbackToCheckpoint(
  root: string,
  name: string,
  readOnlyPatterns: string[] = []
): Promise<{ reverted: string[] }> {
  const safeName = sanitizeCheckpointName(name);
  const ref = `${CHECKPOINT_PREFIX}${safeName}`;
  const targetTree = (await gitBuffer(root, ["rev-parse", "--verify", `${ref}^{tree}`])).toString("utf8").trim();
  const currentTree = await createWorkingTreeSnapshot(root, readOnlyPatterns, { mode: "strict" });
  const diff = await diffTrees(root, targetTree, currentTree);
  const reverted: string[] = [];
  for (const change of diff.changes) {
    await revertFileToBaseline(root, targetTree, change);
    reverted.push(change.newFile ?? change.file);
  }
  return { reverted: reverted.sort() };
}

export async function deleteCheckpoint(root: string, name: string): Promise<void> {
  const safeName = sanitizeCheckpointName(name);
  await gitText(root, ["update-ref", "-d", `${CHECKPOINT_PREFIX}${safeName}`]).catch(() => {});
}

function sanitizeCheckpointName(raw: string): string {
  const safe = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!safe) throw new Error("Checkpoint name must contain at least one letter or digit.");
  return safe.slice(0, 64);
}
