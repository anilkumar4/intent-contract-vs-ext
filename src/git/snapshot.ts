import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gitStdin, gitText, optionalHeadSha } from "./cli";
import { findRacyIndexEntries, parseGitIndex } from "./indexReader";
import { toRepoPath } from "../util/paths";
import { highRiskRule } from "../detectors/highRisk";
import { matchesPatterns } from "../detectors/scope";

export type SnapshotMode = "strict" | "fast";

export interface SnapshotOptions {
  mode?: SnapshotMode;
}

export interface BaselineSnapshot {
  baselineTreeHash: string;
  headSha: string | null;
  startedAt: string;
  baselineRef: string;
}

export const EXCLUDED_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".vscode-test",
  "dist",
  "out",
  "build",
  "coverage",
  ".venv",
  "target",
  ".next",
  "vendor",
  "__pycache__",
  "bin",
  "obj"
]);

const indexPathCache = new Map<string, { indexPath: string; gitEntrySig: string }>();

async function readGitEntrySignature(root: string): Promise<string> {
  try {
    const stat = await fs.stat(path.join(root, ".git"));
    return `${stat.isDirectory() ? "d" : "f"}:${stat.size}:${stat.mtimeMs}:${stat.ino}`;
  } catch {
    return "missing";
  }
}

async function getIndexPath(root: string): Promise<string> {
  const realRoot = await fs.realpath(root).catch(() => path.resolve(root));
  const key = process.platform === "win32" || process.platform === "darwin"
    ? realRoot.replace(/\\/g, "/").toLowerCase()
    : realRoot.replace(/\\/g, "/");
  const sig = await readGitEntrySignature(realRoot);
  const cached = indexPathCache.get(key);
  if (cached && cached.gitEntrySig === sig) return cached.indexPath;
  const resolved = (await retryGitText(realRoot, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).trim();
  indexPathCache.set(key, { indexPath: resolved, gitEntrySig: sig });
  return resolved;
}

async function clearIndexStatCache(root: string, env: Record<string, string>): Promise<void> {
  try {
    const indexTree = (await retryGitText(root, ["write-tree"], env)).trim();
    await retryGitText(root, ["read-tree", indexTree], env);
  } catch {
    await retryGitText(root, ["read-tree", "--empty"], env);
  }
}

async function safeRemoveTempDir(dir: string): Promise<void> {
  try {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Swallow cleanup error on Windows so temporary directory housekeeping can never change a check verdict
  }
}

async function retryGitText(root: string, args: string[], env?: Record<string, string>): Promise<string> {
  const maxAttempts = 5;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await gitText(root, args, env);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        attempt < maxAttempts &&
        (msg.includes("EBUSY") || msg.includes("Permission denied") || msg.includes("EPERM") || msg.includes("locked"))
      ) {
        await new Promise((r) => setTimeout(r, 100 * attempt));
        continue;
      }
      throw err;
    }
  }
  return gitText(root, args, env);
}

export async function createWorkingTreeSnapshot(
  root: string,
  readOnlyPatterns: string[] = [],
  options: SnapshotOptions = {}
): Promise<string> {
  const mode: SnapshotMode = options.mode ?? (process.env.INTENT_CONTRACT_SNAPSHOT_MODE === "fast" ? "fast" : "strict");
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "intent-contract-index-"));
  const temporaryIndexPath = path.join(temporaryDirectory, "index");
  const indexPath = await getIndexPath(root);
  try {
    const env = { GIT_INDEX_FILE: temporaryIndexPath };
    let indexCopied = false;
    let indexStat: Awaited<ReturnType<typeof fs.stat>> | undefined;
    try {
      indexStat = await fs.stat(indexPath);
      await fs.copyFile(indexPath, temporaryIndexPath);
      indexCopied = true;
    } catch (error) {
      if (!isMissing(error)) throw error;
      await retryGitText(root, ["read-tree", "--empty"], env);
    }
    if (indexCopied) {
      if (mode === "fast" && indexStat) {
        // Fast mode preserves the copied stat cache for editor auto-check responsiveness,
        // aligns the copied index mtime with the real index, and selectively clears only
        // racy entries (mtime within 2s of the index mtime) using DIRC v2/v3 parsing.
        await fs.utimes(temporaryIndexPath, indexStat.atime, indexStat.mtime).catch(() => {});
        try {
          const indexBuffer = await fs.readFile(temporaryIndexPath);
          const parsedIndex = parseGitIndex(indexBuffer);
          if (!parsedIndex) {
            // DIRC v4, feature.manyFiles=true, SHA-256, or corrupt index: fall back safely to strict stat-cache clearing.
            await clearIndexStatCache(root, env);
          } else {
            const racy = findRacyIndexEntries(parsedIndex, Number(indexStat.mtimeMs));
            if (racy.length > 0 && racy.length < parsedIndex.entries.length) {
              const payload = racy.map((entry) => `${entry.mode} ${entry.objectId}\t${entry.path}\0`).join("");
              await gitStdin(root, ["update-index", "-z", "--index-info"], payload, env);
            } else if (racy.length > 0 && racy.length === parsedIndex.entries.length) {
              await clearIndexStatCache(root, env);
            }
          }
        } catch {
          await clearIndexStatCache(root, env);
        }
      } else {
        // Strict mode clears inherited stat-cache metadata (mtime/size) so same-timestamp,
        // same-length edits are never skipped by Git's racy-git check.
        await clearIndexStatCache(root, env);
      }
    }
    await retryGitText(root, ["add", "-A", "--", "."], env);

    // Include ignored files covered by policy so changes to those paths remain visible.
    try {
      const pathspecs = [...EXCLUDED_IGNORED_DIRS].flatMap((dir) => [
        `:(exclude)${dir}`,
        `:(exclude,glob)**/${dir}`,
        `:(exclude,glob)**/${dir}/**`
      ]);
      const ignoredRaw = await retryGitText(root, [
        "status", "--porcelain=v1", "-z", "-uall", "--ignored", "--",
        ...pathspecs
      ]);
      const fields = ignoredRaw.split("\0");
      const ignoredFiles: string[] = [];
      for (const field of fields) {
        if (!field.startsWith("!! ")) continue;
        const repoFile = toRepoPath(field.slice(3));
        if (repoFile.split("/").some((segment) => EXCLUDED_IGNORED_DIRS.has(segment))) {
          continue;
        }
        if (shouldTrackIgnoredFile(repoFile, readOnlyPatterns)) {
          ignoredFiles.push(repoFile);
        }
      }
      if (ignoredFiles.length > 0) {
        await gitStdin(
          root,
          ["add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"],
          ignoredFiles.join("\0") + "\0",
          env
        );
      }
    } catch {
      // Continue even if ignored file status fails
    }

    await retryGitText(root, ["rm", "--cached", "--ignore-unmatch", "--", ".intent/.state.json", ".intent/.violations.md", ".intent/waivers.json", ".intent/history.jsonl"], env);
    return (await retryGitText(root, ["write-tree"], env)).trim();
  } finally {
    await safeRemoveTempDir(temporaryDirectory);
  }
}

export async function createIndexCandidateTree(root: string, baseTree: string, baseSha: string | null): Promise<string> {
  const [changedPaths, stageOutput] = await Promise.all([
    baseSha
      ? gitText(root, ["diff", "--cached", "--name-only", "-z", "--no-renames", baseSha, "--"])
      : gitText(root, ["ls-files", "--cached", "-z"]),
    gitText(root, ["ls-files", "--stage", "-z"])
  ]);
  const staged = new Map<string, { mode: string; objectId: string }>();
  for (const record of stageOutput.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, objectId, stage] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    if (stage !== "0") {
      throw new Error("Cannot verify the staged index while merge conflicts remain.");
    }
    staged.set(file, { mode, objectId });
  }
  return applyCandidatePaths(root, baseTree, changedPaths, (file) => staged.get(file));
}

export async function createRevisionCandidateTree(
  root: string,
  baseTree: string,
  baseSha: string | null,
  revision: string
): Promise<string> {
  const [changedPaths, treeOutput] = await Promise.all([
    baseSha
      ? gitText(root, ["diff", "--name-only", "-z", "--no-renames", baseSha, revision, "--"])
      : gitText(root, ["ls-tree", "-r", "-z", "--name-only", revision]),
    gitText(root, ["ls-tree", "-r", "-z", revision])
  ]);
  const entries = new Map<string, { mode: string; objectId: string }>();
  for (const record of treeOutput.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, , objectId] = record.slice(0, tab).split(" ");
    const file = record.slice(tab + 1);
    entries.set(file, { mode, objectId });
  }
  return applyCandidatePaths(root, baseTree, changedPaths, (file) => entries.get(file));
}

export async function materializeTree(root: string, treeHash: string): Promise<{ root: string; dispose: () => Promise<void> }> {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "intent-contract-tree-"));
  const indexPath = path.join(temporaryDirectory, "index");
  const checkoutRoot = path.join(temporaryDirectory, "checkout");
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    await retryGitText(root, ["read-tree", treeHash], env);
    await fs.mkdir(checkoutRoot, { recursive: true });
    await retryGitText(root, ["checkout-index", "--all", "--force", `--prefix=${checkoutRoot}${path.sep}`], env);
  } catch (error) {
    await safeRemoveTempDir(temporaryDirectory);
    throw error;
  }
  return { root: checkoutRoot, dispose: () => safeRemoveTempDir(temporaryDirectory) };
}

async function applyCandidatePaths(
  root: string,
  baseTree: string,
  rawPaths: string,
  readEntry: (file: string) => { mode: string; objectId: string } | undefined
): Promise<string> {
  const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "intent-contract-candidate-"));
  const indexPath = path.join(temporaryDirectory, "index");
  const env = { GIT_INDEX_FILE: indexPath };
  try {
    await retryGitText(root, ["read-tree", baseTree], env);
    const paths = [...new Set(rawPaths.split("\0").filter(Boolean))];
    if (paths.length > 0) {
      const zeroSha = "0000000000000000000000000000000000000000";
      const lines = paths.map((file) => {
        const entry = readEntry(file);
        if (!entry) {
          return `0 ${zeroSha}\t${file}\0`;
        }
        return `${entry.mode} ${entry.objectId}\t${file}\0`;
      });
      await gitStdin(root, ["update-index", "-z", "--index-info"], lines.join(""), env);
    }
    return (await retryGitText(root, ["write-tree"], env)).trim();
  } finally {
    await safeRemoveTempDir(temporaryDirectory);
  }
}

export async function updateContractInBaseline(
  root: string,
  baseTree: string,
  contractRepoPath: string,
  blobSha: string
): Promise<string> {
  return applyCandidatePaths(root, baseTree, contractRepoPath, () => ({
    mode: "100644",
    objectId: blobSha
  }));
}

export function shouldTrackIgnoredFile(filePath: string, readOnlyPatterns: string[]): boolean {
  if (highRiskRule(filePath) !== undefined) return true;
  const normalized = filePath.replace(/\\/g, "/");
  if (matchesPatterns(normalized, readOnlyPatterns)) return true;
  const parts = normalized.split("/");
  const basename = parts[parts.length - 1] ?? "";
  if (parts.some((part) => part === "secrets" || part === ".secrets")) return true;
  if (parts.some((part) => part.startsWith(".env"))) return true;
  if (/^(?:secrets?|credentials?|id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:[._-]|$)/i.test(basename)) return true;
  if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(basename)) return true;
  return false;
}

export async function captureBaseline(root: string, readOnlyPatterns: string[] = []): Promise<BaselineSnapshot> {
  const baselineTreeHash = await createWorkingTreeSnapshot(root, readOnlyPatterns);
  const startedAt = new Date().toISOString();
  const refName = `refs/intent-contract/baselines/${startedAt.replace(/[^0-9]/g, "")}-${Math.random().toString(16).slice(2, 10)}`;
  await gitText(root, ["update-ref", refName, baselineTreeHash]);
  return {
    baselineTreeHash,
    headSha: await optionalHeadSha(root),
    startedAt,
    baselineRef: refName
  };
}

export async function releaseBaseline(root: string, baselineRef: string | undefined): Promise<void> {
  if (baselineRef && baselineRef.startsWith("refs/intent-contract/baselines/")) {
    try {
      await gitText(root, ["update-ref", "-d", baselineRef]);
    } catch {
      // A missing local baseline ref does not prevent stopping the contract.
    }
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
