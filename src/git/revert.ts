import fs from "node:fs/promises";
import path from "node:path";
import { gitBuffer, gitText } from "./cli";
import type { FileChange } from "../detectors/types";
import { resolveRepoFile } from "../util/paths";

export async function revertFileToBaseline(root: string, baselineTreeHash: string, change: FileChange): Promise<void> {
  if (change.status === "R") {
    if (!change.oldFile || !change.newFile) throw new Error("Rename change is missing a path.");
    const newPath = resolveRepoFile(root, change.newFile);
    await assertSafeParentDirectories(root, path.dirname(newPath));
    await removeIfPresent(newPath);
    await restoreBaselinePath(root, baselineTreeHash, change.oldFile);
    return;
  }
  if (change.status === "A" || change.status === "C") {
    const addedPath = resolveRepoFile(root, change.file);
    await assertSafeParentDirectories(root, path.dirname(addedPath));
    await removeIfPresent(addedPath);
    return;
  }
  const baselinePath = change.oldFile ?? change.file;
  await restoreBaselinePath(root, baselineTreeHash, baselinePath);
}

export interface RevertHunkOptions {
  allowFullFileRevert?: boolean;
}

/**
 * Surgically restores only the single diff hunk containing `targetLine` (1-indexed)
 * back to its baseline content while keeping all other edits in the file intact.
 */
export async function revertHunkToBaseline(
  root: string,
  baselineTreeHash: string,
  change: FileChange,
  targetLine: number,
  options: RevertHunkOptions = {}
): Promise<boolean> {
  if (change.status !== "M" || !change.hunks || change.hunks.length === 0) {
    if (!options.allowFullFileRevert) {
      throw new Error(
        change.status !== "M"
          ? `Cannot revert a single hunk for status "${change.status}" on ${change.newFile ?? change.file}; pass allowFullFileRevert to revert the whole file.`
          : `No diff hunks available for ${change.newFile ?? change.file}; pass allowFullFileRevert to revert the whole file.`
      );
    }
    await revertFileToBaseline(root, baselineTreeHash, change);
    return true;
  }
  const hunk = change.hunks.find((candidate) => {
    const addedOrContextCount = candidate.lines.filter((l) => l.kind !== "delete").length;
    if (addedOrContextCount === 0) {
      // Pure deletion: git reports newStart as the line right before the deletion (or 0 for BOF).
      const anchor = Math.max(1, candidate.newStart);
      return targetLine === anchor || targetLine === anchor + 1;
    }
    const endLine = candidate.newStart + addedOrContextCount - 1;
    return targetLine >= candidate.newStart && targetLine <= endLine;
  });
  if (!hunk) return false;

  const repoPath = change.newFile ?? change.file;
  const absolutePath = resolveRepoFile(root, repoPath);
  const currentRaw = await fs.readFile(absolutePath, "utf8");
  const eol = currentRaw.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingNewline = currentRaw.endsWith("\n");
  const lines = currentRaw.split(/\r?\n/);
  if (hadTrailingNewline && lines.at(-1) === "") lines.pop();

  const currentCount = hunk.lines.filter((l) => l.kind !== "delete").length;
  // For pure deletions (currentCount === 0), insert right AFTER newStart (index = newStart).
  const startIdx = currentCount === 0
    ? Math.max(0, Math.min(lines.length, hunk.newStart))
    : Math.max(0, hunk.newStart - 1);
  const originalLines = hunk.lines
    .filter((l) => l.kind !== "add")
    .map((l) => l.text);

  lines.splice(startIdx, currentCount, ...originalLines);
  const nextContent = lines.join(eol) + (hadTrailingNewline ? eol : "");
  await ensureSafeParentDirectories(root, path.dirname(absolutePath));
  await fs.writeFile(absolutePath, nextContent, "utf8");
  return true;
}

async function restoreBaselinePath(root: string, baselineTreeHash: string, repoPath: string): Promise<void> {
  const absolutePath = resolveRepoFile(root, repoPath);
  const content = await gitBuffer(root, ["cat-file", "blob", `${baselineTreeHash}:${repoPath}`]);
  const treeEntry = await gitText(root, ["ls-tree", baselineTreeHash, "--", repoPath]);
  const isBaselineSymlink = /^120000 blob /.test(treeEntry);
  const isExecutable = /^100755 blob /.test(treeEntry);
  await ensureSafeParentDirectories(root, path.dirname(absolutePath));

  const existing = await lstatIfPresent(absolutePath);
  if (existing?.isDirectory()) throw new Error(`Cannot restore ${repoPath}: a directory currently occupies the file path.`);
  if (existing && (existing.isSymbolicLink() || isBaselineSymlink)) await fs.unlink(absolutePath);

  if (isBaselineSymlink) {
    const linkTarget = content.toString("utf8");
    let linkType: "file" | "dir" | "junction" = "file";
    if (process.platform === "win32") {
      try {
        const targetStat = await fs.stat(path.resolve(path.dirname(absolutePath), linkTarget));
        if (targetStat.isDirectory()) linkType = "junction";
      } catch {
        // Default to "file" when target does not currently exist on disk.
      }
    } else {
      try {
        const targetStat = await fs.stat(path.resolve(path.dirname(absolutePath), linkTarget));
        if (targetStat.isDirectory()) linkType = "dir";
      } catch {
        // Default to "file" when target does not currently exist on disk.
      }
    }
    await fs.symlink(linkTarget, absolutePath, linkType);
  } else {
    await fs.writeFile(absolutePath, content);
    if (isExecutable) {
      await fs.chmod(absolutePath, 0o755).catch(() => {});
    }
  }
}

export async function ensureSafeParentDirectories(root: string, directory: string): Promise<void> {
  const relative = path.relative(root, directory);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Cannot restore a file outside the Git repository.");
  }
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await lstatIfPresent(current);
    if (stat?.isSymbolicLink()) throw new Error(`Cannot restore through a symbolic link: ${current}`);
    if (stat && !stat.isDirectory()) throw new Error(`Cannot restore through a non-directory path: ${current}`);
    if (!stat) await fs.mkdir(current);
  }
}

async function assertSafeParentDirectories(root: string, directory: string): Promise<void> {
  const relative = path.relative(root, directory);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Cannot restore a file outside the Git repository.");
  }
  let current = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    const stat = await lstatIfPresent(current);
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error(`Cannot restore through a symbolic link: ${current}`);
    if (!stat.isDirectory()) return;
  }
}

async function lstatIfPresent(filePath: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function removeIfPresent(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
