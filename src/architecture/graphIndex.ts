import fs from "node:fs/promises";
import path from "node:path";
import { gitText, readBlobsBatch } from "../git/cli";
import { toRepoPath } from "../util/paths";

export interface CachedImportRef {
  specifier: string;
  fallbackSpecifier?: string;
  line: number;
}

export interface GraphCacheFile {
  version: 1;
  entries: Record<string, CachedImportRef[]>;
}

const MAX_CACHE_ENTRIES = 20_000;
const MAX_INDEXED_BLOB_BYTES = 1024 * 1024;
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "out", "build", "coverage",
  ".vscode-test", ".venv", "target", ".next", "vendor", "__pycache__", "bin", "obj"
]);

async function resolveCacheFilePath(root: string): Promise<string> {
  const dotGit = path.join(root, ".git");
  let gitDir = dotGit;
  try {
    const stat = await fs.stat(dotGit);
    if (stat.isFile()) {
      const content = await fs.readFile(dotGit, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/im.exec(content);
      if (match) gitDir = path.resolve(root, match[1]);
    }
  } catch {
    const resolved = (await gitText(root, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
    gitDir = path.resolve(root, resolved);
  }
  return path.join(gitDir, "intent-contract", "graph-cache.json");
}

export async function readGraphCache(root: string): Promise<GraphCacheFile> {
  try {
    const file = await resolveCacheFilePath(root);
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Partial<GraphCacheFile>;
    if (parsed && parsed.version === 1 && parsed.entries && typeof parsed.entries === "object") {
      return { version: 1, entries: { ...parsed.entries } };
    }
  } catch {
    // Missing or unreadable cache simply triggers a clean rebuild.
  }
  return { version: 1, entries: {} };
}

export async function writeGraphCache(root: string, cache: GraphCacheFile): Promise<void> {
  const keys = Object.keys(cache.entries);
  if (keys.length > MAX_CACHE_ENTRIES) {
    const trimmed: Record<string, CachedImportRef[]> = {};
    for (const key of keys.slice(-MAX_CACHE_ENTRIES)) {
      trimmed[key] = cache.entries[key];
    }
    cache = { version: 1, entries: trimmed };
  }
  try {
    const file = await resolveCacheFilePath(root);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(cache), "utf8");
    await fs.rename(tmp, file).catch(async () => {
      await fs.unlink(tmp).catch(() => {});
    });
  } catch {
    // Cache persistence failures must never fail contract verification.
  }
}

export interface TreeSourceImports {
  file: string;
  blobSha: string;
  imports: CachedImportRef[];
}

export interface GraphIndexResult {
  files: TreeSourceImports[];
  cacheHits: number;
  cacheMisses: number;
}

/**
 * Content-addressed incremental import index keyed by Git blob SHA.
 * Reuses cached import lists for unchanged blobs and parses only new/modified blobs.
 */
export async function indexTreeImports(
  root: string,
  treeHash: string,
  sourceExtensions: ReadonlySet<string>,
  extractFn: (repoPath: string, content: string) => CachedImportRef[],
  overrideContents: ReadonlyMap<string, string> = new Map()
): Promise<GraphIndexResult> {
  const raw = await gitText(root, ["ls-tree", "-r", "-z", treeHash]).catch(() => "");
  const records: Array<{ file: string; blobSha: string }> = [];
  const seenFiles = new Set<string>();
  for (const line of raw.split("\0")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const [, type, blobSha] = line.slice(0, tab).split(" ");
    if (type !== "blob" || !blobSha) continue;
    const file = toRepoPath(line.slice(tab + 1));
    const ext = path.posix.extname(file).toLowerCase();
    if (!sourceExtensions.has(ext)) continue;
    if (file.split("/").some((part) => SKIP_DIRS.has(part))) continue;
    seenFiles.add(file);
    records.push({ file, blobSha });
  }

  const cache = await readGraphCache(root);
  const missing: Array<{ file: string; blobSha: string }> = [];
  const files: TreeSourceImports[] = [];
  let cacheHits = 0;
  let cacheMisses = 0;

  for (const record of records) {
    if (overrideContents.has(record.file)) {
      files.push({
        file: record.file,
        blobSha: record.blobSha,
        imports: extractFn(record.file, overrideContents.get(record.file)!)
      });
      continue;
    }
    const cached = cache.entries[record.blobSha];
    if (cached) {
      cacheHits += 1;
      files.push({ file: record.file, blobSha: record.blobSha, imports: cached });
    } else {
      cacheMisses += 1;
      missing.push(record);
    }
  }

  if (missing.length > 0) {
    const blobs = await readBlobsBatch(
      root,
      missing.map((m) => m.blobSha),
      MAX_INDEXED_BLOB_BYTES
    );
    for (const record of missing) {
      const buf = blobs.get(record.blobSha);
      if (!buf || buf.includes(0)) continue;
      const imports = extractFn(record.file, buf.toString("utf8"));
      cache.entries[record.blobSha] = imports;
      files.push({ file: record.file, blobSha: record.blobSha, imports });
    }
    await writeGraphCache(root, cache);
  }

  // Include newly added/modified files present in overrideContents even if not yet in treeHash.
  for (const [file, content] of overrideContents) {
    if (seenFiles.has(file)) continue;
    const ext = path.posix.extname(file).toLowerCase();
    if (!sourceExtensions.has(ext)) continue;
    if (file.split("/").some((part) => SKIP_DIRS.has(part))) continue;
    files.push({ file, blobSha: "working-tree", imports: extractFn(file, content) });
  }

  return { files, cacheHits, cacheMisses };
}
