import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gitBuffer, gitStdin, gitText } from "./cli";
import { createWorkingTreeSnapshot } from "./snapshot";
import { diffTrees } from "./diff";
import { revertFileToBaseline } from "./revert";

const CHECKPOINT_PREFIX = "refs/intent-contract/checkpoints/";
const DEFAULT_MAX_CHECKPOINTS = 50;

export interface CheckpointInfo {
  name: string;
  ref: string;
  treeHash: string;
  commitHash?: string;
  timestamp?: string;
  author?: string;
  contractName?: string;
}

export interface SaveCheckpointOptions {
  contractName?: string;
  author?: string;
  overwrite?: boolean;
  maxRetention?: number;
}

export interface RollbackCheckpointOptions {
  allowPolicyOverwrite?: boolean;
}

export interface RollbackPreview {
  targetFiles: string[];
  protectedFiles: string[];
}

function isProtectedPolicyFile(repoPath: string): boolean {
  const normalized = repoPath.replace(/\\/g, "/");
  return /^\.intent\/[^/]+\.ya?ml$/i.test(normalized)
    || /^\.intent\/waivers\/[^/]+\.ya?ml$/i.test(normalized);
}

async function withCheckpointLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const gitDirRaw = (await gitText(root, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
  const lockFile = path.join(gitDirRaw, "intent-contract-checkpoints.lock");
  const deadline = Date.now() + 10_000;
  let handle: fs.FileHandle | undefined;
  while (Date.now() < deadline) {
    try {
      handle = await fs.open(lockFile, "wx");
      break;
    } catch (err: unknown) {
      if (typeof err === "object" && err !== null && "code" in err && ["EEXIST", "EPERM", "EBUSY"].includes((err as { code: string }).code)) {
        const stat = await fs.stat(lockFile).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > 30_000) {
          await fs.unlink(lockFile).catch(() => {});
          continue;
        }
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      throw err;
    }
  }
  if (!handle) throw new Error("Timed out acquiring checkpoint lock.");
  try {
    return await fn();
  } finally {
    await handle.close().catch(() => {});
    await fs.unlink(lockFile).catch(() => {});
  }
}

export async function saveCheckpoint(
  root: string,
  name: string,
  readOnlyPatterns: string[] = [],
  options: SaveCheckpointOptions = {}
): Promise<CheckpointInfo> {
  return withCheckpointLock(root, async () => {
    const baseName = sanitizeCheckpointName(name);
    let safeName = baseName;
    let ref = `${CHECKPOINT_PREFIX}${safeName}`;
    if (!options.overwrite) {
      const existing = await gitText(root, ["rev-parse", "--verify", "--quiet", ref]).then(() => true, () => false);
      if (existing) {
        safeName = `${baseName.slice(0, 51)}-${crypto.randomBytes(3).toString("hex")}`;
        ref = `${CHECKPOINT_PREFIX}${safeName}`;
      }
    }
    const treeHash = await createWorkingTreeSnapshot(root, readOnlyPatterns, { mode: "strict" });
    const timestamp = new Date().toISOString();
    const author = options.author
      ?? (await gitText(root, ["config", "user.name"]).then((s) => s.trim(), () => ""))
      ?? "intent-contract";
    const meta = JSON.stringify({
      name: safeName,
      timestamp,
      author: author || "intent-contract",
      contractName: options.contractName,
      treeHash
    });
    const commitHash = (await gitStdin(root, ["commit-tree", treeHash], `Intent Contract checkpoint\n\n${meta}\n`)).trim();
    await gitText(root, ["update-ref", ref, commitHash]);

    const maxRetention = options.maxRetention ?? DEFAULT_MAX_CHECKPOINTS;
    if (maxRetention > 0) {
      await pruneCheckpoints(root, maxRetention);
    }
    return { name: safeName, ref, treeHash, commitHash, timestamp, author: author || "intent-contract", contractName: options.contractName };
  });
}

async function pruneCheckpoints(root: string, maxRetention: number): Promise<void> {
  const all = await listCheckpointsInternal(root);
  if (all.length <= maxRetention) return;
  const sortedByAge = [...all].sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? "") || a.name.localeCompare(b.name));
  const toDelete = sortedByAge.slice(0, all.length - maxRetention);
  for (const cp of toDelete) {
    await gitText(root, ["update-ref", "-d", cp.ref]).catch(() => {});
  }
}

async function listCheckpointsInternal(root: string): Promise<CheckpointInfo[]> {
  const raw = await gitText(root, [
    "for-each-ref",
    "--format=%(refname) %(objecttype) %(objectname) %(tree)",
    CHECKPOINT_PREFIX
  ]).catch(() => "");
  const items: CheckpointInfo[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [ref, objectType, objectName, tree] = trimmed.split(/\s+/);
    const info: CheckpointInfo = {
      name: ref.slice(CHECKPOINT_PREFIX.length),
      ref,
      treeHash: objectType === "commit" ? tree : objectName,
      ...(objectType === "commit" ? { commitHash: objectName } : {})
    };
    if (objectType === "commit") {
      try {
        const msg = await gitText(root, ["show", "-s", "--format=%B", objectName]);
        const jsonLine = msg.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
        if (jsonLine) {
          const parsed = JSON.parse(jsonLine) as { timestamp?: string; author?: string; contractName?: string };
          if (parsed.timestamp) info.timestamp = parsed.timestamp;
          if (parsed.author) info.author = parsed.author;
          if (parsed.contractName) info.contractName = parsed.contractName;
        }
      } catch {}
    }
    items.push(info);
  }
  return items.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listCheckpoints(root: string): Promise<CheckpointInfo[]> {
  return listCheckpointsInternal(root);
}

export async function previewRollbackToCheckpoint(
  root: string,
  name: string,
  readOnlyPatterns: string[] = []
): Promise<RollbackPreview> {
  const safeName = sanitizeCheckpointName(name);
  const ref = `${CHECKPOINT_PREFIX}${safeName}`;
  const targetTree = (await gitBuffer(root, ["rev-parse", "--verify", `${ref}^{tree}`])).toString("utf8").trim();
  const currentTree = await createWorkingTreeSnapshot(root, readOnlyPatterns, { mode: "strict" });
  const diff = await diffTrees(root, targetTree, currentTree);
  const targetFiles: string[] = [];
  const protectedFiles: string[] = [];
  for (const change of diff.changes) {
    const file = change.newFile ?? change.file;
    if (isProtectedPolicyFile(file)) {
      protectedFiles.push(file);
    } else {
      targetFiles.push(file);
    }
  }
  return { targetFiles: targetFiles.sort(), protectedFiles: protectedFiles.sort() };
}

export async function rollbackToCheckpoint(
  root: string,
  name: string,
  readOnlyPatterns: string[] = [],
  options: RollbackCheckpointOptions = {}
): Promise<{ reverted: string[]; skippedProtected: string[] }> {
  return withCheckpointLock(root, async () => {
    const safeName = sanitizeCheckpointName(name);
    const ref = `${CHECKPOINT_PREFIX}${safeName}`;
    const targetTree = (await gitBuffer(root, ["rev-parse", "--verify", `${ref}^{tree}`])).toString("utf8").trim();
    const currentTree = await createWorkingTreeSnapshot(root, readOnlyPatterns, { mode: "strict" });
    const diff = await diffTrees(root, targetTree, currentTree);
    const reverted: string[] = [];
    const skippedProtected: string[] = [];
    for (const change of diff.changes) {
      const file = change.newFile ?? change.file;
      if (!options.allowPolicyOverwrite && isProtectedPolicyFile(file)) {
        skippedProtected.push(file);
        continue;
      }
      await revertFileToBaseline(root, targetTree, change);
      reverted.push(file);
    }
    return { reverted: reverted.sort(), skippedProtected: skippedProtected.sort() };
  });
}

export async function deleteCheckpoint(root: string, name: string): Promise<void> {
  return withCheckpointLock(root, async () => {
    const safeName = sanitizeCheckpointName(name);
    await gitText(root, ["update-ref", "-d", `${CHECKPOINT_PREFIX}${safeName}`]).catch(() => {});
  });
}

function sanitizeCheckpointName(raw: string): string {
  const safe = raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!safe) throw new Error("Checkpoint name must contain at least one letter or digit.");
  return safe.slice(0, 64);
}
