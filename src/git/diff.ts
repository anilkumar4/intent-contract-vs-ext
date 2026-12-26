import { gitText, readBlobsBatch } from "./cli";
import type { ChangeStatus, DiffHunk, DiffHunkLine, DiffLine, FileChange, ParsedDiff } from "../detectors/types";
import { toRepoPath } from "../util/paths";

export interface DiffTreesOptions {
  maxBlobBytes?: number;
  renameLimit?: number;
}

const DEFAULT_MAX_BLOB_BYTES = 2 * 1024 * 1024;
const DEFAULT_RENAME_LIMIT = 2000;

interface NameStatusEntry {
  status: ChangeStatus;
  file: string;
  oldFile?: string;
  newFile?: string;
}

function resolveMaxBlobBytes(options?: DiffTreesOptions): number {
  if (typeof options?.maxBlobBytes === "number" && options.maxBlobBytes > 0) return options.maxBlobBytes;
  const envVal = Number(process.env.INTENT_CONTRACT_MAX_BLOB_BYTES);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_MAX_BLOB_BYTES;
}

function resolveRenameLimit(options?: DiffTreesOptions): number {
  if (typeof options?.renameLimit === "number" && options.renameLimit > 0) return options.renameLimit;
  const envVal = Number(process.env.INTENT_CONTRACT_RENAME_LIMIT);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_RENAME_LIMIT;
}

/**
 * Decodes UTF-8 or UTF-16LE/BE (with BOM) text blobs, returning undefined for binary buffers.
 */
export function decodeTextBlob(buffer: Buffer): string | undefined {
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2).toString("utf16le");
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    const body = buffer.subarray(2);
    const swapped = Buffer.allocUnsafe(body.length - (body.length % 2));
    for (let i = 0; i + 1 < body.length; i += 2) {
      swapped[i] = body[i + 1];
      swapped[i + 1] = body[i];
    }
    return swapped.toString("utf16le");
  }
  if (buffer.includes(0)) return undefined;
  return buffer.toString("utf8");
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("\"") || !trimmed.endsWith("\"")) return trimmed;
  return trimmed.slice(1, -1).replace(/\\(.)/g, (_, ch: string) => {
    if (ch === "t") return "\t";
    if (ch === "n") return "\n";
    if (ch === "r") return "\r";
    return ch;
  });
}

function extractSectionPaths(section: string): { oldPath?: string; newPath?: string; isSubmodule: boolean } {
  const lines = section.split(/\r?\n/);
  let oldPath: string | undefined;
  let newPath: string | undefined;
  let isSubmodule = false;

  for (const line of lines) {
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("rename from ")) {
      oldPath = toRepoPath(unquoteGitPath(line.slice("rename from ".length)));
    } else if (line.startsWith("rename to ")) {
      newPath = toRepoPath(unquoteGitPath(line.slice("rename to ".length)));
    } else if (line.startsWith("copy from ")) {
      oldPath = toRepoPath(unquoteGitPath(line.slice("copy from ".length)));
    } else if (line.startsWith("copy to ")) {
      newPath = toRepoPath(unquoteGitPath(line.slice("copy to ".length)));
    } else if (line.startsWith("--- a/")) {
      oldPath ??= toRepoPath(unquoteGitPath(line.slice("--- a/".length)));
    } else if (line.startsWith("+++ b/")) {
      newPath ??= toRepoPath(unquoteGitPath(line.slice("+++ b/".length)));
    } else if (
      /^(?:new|deleted|old|new) (?:file )?mode 160000\b/.test(line) ||
      /^index \S+\.\.\S+ 160000\b/.test(line) ||
      /^Subproject commit /.test(line)
    ) {
      isSubmodule = true;
    }
  }

  if (!oldPath && !newPath && lines[0]?.startsWith("diff --git ")) {
    const header = lines[0].slice("diff --git ".length);
    const match = /^(?:"a\/([^"]+)"|a\/(.+?)) (?:"b\/([^"]+)"|b\/(.+))$/.exec(header);
    if (match) {
      oldPath = toRepoPath(match[1] ?? match[2]);
      newPath = toRepoPath(match[3] ?? match[4]);
    }
  }
  return { oldPath, newPath, isSubmodule };
}

export function parseNameStatus(output: string): NameStatusEntry[] {
  const fields = output.split("\0");
  const entries: NameStatusEntry[] = [];
  let index = 0;
  while (index < fields.length) {
    const statusText = fields[index++];
    if (!statusText) continue;
    const status = statusText[0] as ChangeStatus;
    if (status === "R" || status === "C") {
      const oldFile = toRepoPath(fields[index++] ?? "");
      const newFile = toRepoPath(fields[index++] ?? "");
      entries.push({ status, file: newFile, oldFile, newFile });
    } else if (status === "A") {
      const file = toRepoPath(fields[index++] ?? "");
      entries.push({ status, file, newFile: file });
    } else if (status === "D") {
      const file = toRepoPath(fields[index++] ?? "");
      entries.push({ status, file, oldFile: file });
    } else {
      const file = toRepoPath(fields[index++] ?? "");
      entries.push({ status, file, oldFile: file, newFile: file });
    }
  }
  return entries;
}

export function parseUnifiedDiff(nameStatusOutput: string, patch: string): ParsedDiff {
  const entries = parseNameStatus(nameStatusOutput);
  const sections = patch
    .split(/(?=^diff --git )/m)
    .filter((section) => section.startsWith("diff --git "));

  // Index patch sections by header path instead of positional entryIndex so reordered outputs match accurately.
  const byNewPath = new Map<string, { section: string; isSubmodule: boolean }>();
  const byOldPath = new Map<string, { section: string; isSubmodule: boolean }>();
  const byPair = new Map<string, { section: string; isSubmodule: boolean }>();
  for (const section of sections) {
    const meta = extractSectionPaths(section);
    const info = { section, isSubmodule: meta.isSubmodule };
    if (meta.oldPath && meta.newPath) byPair.set(`${meta.oldPath}\0${meta.newPath}`, info);
    if (meta.newPath) byNewPath.set(meta.newPath, info);
    if (meta.oldPath) byOldPath.set(meta.oldPath, info);
  }

  const changes = entries.map((entry): FileChange => {
    const pairKey = entry.oldFile && entry.newFile ? `${entry.oldFile}\0${entry.newFile}` : undefined;
    const matched = (pairKey ? byPair.get(pairKey) : undefined)
      ?? (entry.newFile ? byNewPath.get(entry.newFile) : undefined)
      ?? (entry.oldFile ? byOldPath.get(entry.oldFile) : undefined)
      ?? byNewPath.get(entry.file)
      ?? byOldPath.get(entry.file);
    const section = matched?.section ?? "";
    const { additions, deletions, hunks, binary } = parseSection(section);
    return {
      ...entry,
      additions,
      deletions,
      hunks,
      binary: binary || Boolean(matched?.isSubmodule)
    };
  });
  return { changes };
}

export async function diffTrees(
  root: string,
  baselineTreeHash: string,
  currentTreeHash: string,
  options?: DiffTreesOptions
): Promise<ParsedDiff> {
  if (baselineTreeHash === currentTreeHash) {
    return { changes: [] };
  }
  const renameLimit = resolveRenameLimit(options);
  const maxBlobBytes = resolveMaxBlobBytes(options);
  const [nameStatusOutput, patch] = await Promise.all([
    gitText(root, [
      "-c", `diff.renameLimit=${renameLimit}`,
      "diff-tree", "-r", "-M", "--no-commit-id", "-z", "--name-status", baselineTreeHash, currentTreeHash
    ]),
    gitText(root, [
      "-c", `diff.renameLimit=${renameLimit}`,
      "diff", "-M", "-U3", "--no-ext-diff", "--no-textconv", "--no-color", baselineTreeHash, currentTreeHash, "--"
    ])
  ]);
  const parsed = parseUnifiedDiff(nameStatusOutput, patch);
  const objectIds: string[] = [];
  for (const change of parsed.changes) {
    if (change.binary) continue;
    if (change.oldFile && change.status !== "A" && change.status !== "C") {
      objectIds.push(`${baselineTreeHash}:${change.oldFile}`);
    }
    if (change.newFile && change.status !== "D") {
      objectIds.push(`${currentTreeHash}:${change.newFile}`);
    }
  }
  const blobs = await readBlobsBatch(root, objectIds, maxBlobBytes);
  for (const change of parsed.changes) {
    if (change.binary) continue;
    if (change.oldFile && change.status !== "A" && change.status !== "C") {
      const buffer = blobs.get(`${baselineTreeHash}:${change.oldFile}`);
      if (buffer) {
        const text = decodeTextBlob(buffer);
        if (text !== undefined) change.beforeContent = text;
      }
    }
    if (change.newFile && change.status !== "D") {
      const buffer = blobs.get(`${currentTreeHash}:${change.newFile}`);
      if (buffer) {
        const text = decodeTextBlob(buffer);
        if (text !== undefined) change.afterContent = text;
      }
    }
  }
  return parsed;
}

function parseSection(section: string): { additions: DiffLine[]; deletions: DiffLine[]; hunks: DiffHunk[]; binary: boolean } {
  const additions: DiffLine[] = [];
  const deletions: DiffLine[] = [];
  const hunks: DiffHunk[] = [];
  const lines = section.split(/\r?\n/);
  const binary = lines.some((line) => line.startsWith("Binary files ") || line === "GIT binary patch");
  let oldLine = 0;
  let newLine = 0;
  let currentHunk: DiffHunk | undefined;
  for (const line of lines) {
    const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunkHeader) {
      oldLine = Number(hunkHeader[1]);
      newLine = Number(hunkHeader[2]);
      currentHunk = { oldStart: oldLine, newStart: newLine, lines: [] };
      hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk || line.startsWith("\\")) continue;
    if (line.startsWith("+")) {
      const hunkLine: DiffHunkLine = { kind: "add", text: line.slice(1), oldLine, newLine };
      currentHunk.lines.push(hunkLine);
      additions.push({ kind: "add", text: hunkLine.text, oldLine, newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      const hunkLine: DiffHunkLine = { kind: "delete", text: line.slice(1), oldLine, newLine };
      currentHunk.lines.push(hunkLine);
      deletions.push({ kind: "delete", text: hunkLine.text, oldLine, newLine });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      currentHunk.lines.push({ kind: "context", text: line.slice(1), oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }
  return { additions, deletions, hunks, binary };
}
