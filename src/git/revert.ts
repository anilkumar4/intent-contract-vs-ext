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

/**
 * Surgically restores only the single diff hunk containing `targetLine` (1-indexed)
 * back to its baseline content while keeping all other edits in the file intact.
 */
export async function revertHunkToBaseline(
  root: string,
  baselineTreeHash: string,
  change: FileChange,
  targetLine: number
): Promise<boolean> {
  if (change.status !== "M" || !change.hunks || change.hunks.length === 0) {
    await revertFileToBaseline(root, baselineTreeHash, change);
    return true;
  }
  const hunk = change.hunks.find((candidate) => {
    const addedOrContextCount = candidate.lines.filter((l) => l.kind !== "delete").length;
    const endLine = candidate.newStart + Math.max(0, addedOrContextCount - 1);
    return targetLine >= candidate.newStart && targetLine <= Math.max(candidate.newStart, endLine);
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
  const startIdx = Math.max(0, hunk.newStart - 1);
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
  await ensureSafeParentDirectories(root, path.dirname(absolutePath));

  const existing = await lstatIfPresent(absolutePath);
  if (existing?.isDirectory()) throw new Error(`Cannot restore ${repoPath}: a directory currently occupies the file path.`);
  if (existing && (existing.isSymbolicLink() || isBaselineSymlink)) await fs.unlink(absolutePath);

  if (isBaselineSymlink) {
    await fs.symlink(content.toString("utf8"), absolutePath, "file");
  } else {
    await fs.writeFile(absolutePath, content);
  }
}

async function ensureSafeParentDirectories(root: string, directory: string): Promise<void> {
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
