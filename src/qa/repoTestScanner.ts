import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { FileChange } from "../detectors/types";

export const REPO_TEST_FILE_RE =
  /\.(?:test|spec)\.[a-z0-9]+$|(?:^|\/)__tests__\//i;

const MULTI_LANG_TEST_RE =
  /(?:^|\/)test_.+\.py$|_test\.(?:py|go)$|(?:Test|Tests)\.(?:java|kt|cs)$/i;

const SKIP_SCAN_DIRS = new Set([
  "node_modules", ".git", "dist", "out", "build", "coverage", ".venv", "target", "vendor"
]);

export function isRepoTestFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  return REPO_TEST_FILE_RE.test(norm) || MULTI_LANG_TEST_RE.test(norm);
}

/**
 * Collects test file contents from both active diff changes and untouched files
 * on disk (bounded depth) so requirement traceability and the Mission Control
 * Contract Coverage Matrix see the entire repository test suite.
 */
export async function collectRepoTestSources(
  root: string,
  changes: FileChange[] = [],
  maxDepth = 5
): Promise<Array<{ file: string; content: string }>> {
  const seen = new Map<string, string>();
  for (const change of changes) {
    if (change.status === "D") continue;
    const rel = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (!isRepoTestFile(rel) || !change.afterContent) continue;
    seen.set(rel, change.afterContent);
  }

  const scanDir = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (SKIP_SCAN_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDir(full, depth + 1);
      } else if (entry.isFile()) {
        const rel = path.relative(root, full).replace(/\\/g, "/");
        if (!isRepoTestFile(rel) || seen.has(rel)) continue;
        const content = await fs.readFile(full, "utf8").catch(() => undefined);
        if (content !== undefined) seen.set(rel, content);
      }
    }
  };

  await scanDir(root, 0);
  return [...seen.entries()].map(([file, content]) => ({ file, content }));
}
