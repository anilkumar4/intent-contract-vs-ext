import path from "node:path";
import type ts from "typescript";
import { gitText, readBlobsBatch } from "./cli";
import { toRepoPath } from "../util/paths";

const CONFIG_FILE_RE = /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|jsconfig\.json|go\.mod)$/i;

/**
 * Zero-checkout virtual filesystem over a Git tree object (`ls-tree` + prefetched config blobs).
 * Used for side-effect-free `--index` / `--revision` architecture checks without materializing
 * thousands of files into OS temp directories.
 */
export class VirtualTreeFs {
  public readonly root: string;
  private readonly files: Set<string>;
  private readonly dirs: Set<string>;
  private readonly dirChildren: Map<string, string[]>;
  private readonly textCache: Map<string, string>;

  constructor(
    root: string,
    files: Iterable<string>,
    textCache: Map<string, string> = new Map()
  ) {
    this.root = path.resolve(root);
    this.files = new Set<string>();
    this.dirs = new Set<string>([""]);
    const children = new Map<string, Set<string>>();
    const addChild = (dir: string, name: string): void => {
      let set = children.get(dir);
      if (!set) {
        set = new Set<string>();
        children.set(dir, set);
      }
      set.add(name);
    };

    for (const raw of files) {
      const rel = toRepoPath(raw);
      if (!rel) continue;
      this.files.add(rel);
      const parts = rel.split("/");
      let parent = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        const name = parts[i];
        addChild(parent, name);
        parent = parent ? `${parent}/${name}` : name;
        this.dirs.add(parent);
      }
      addChild(parent, parts[parts.length - 1]);
    }
    this.dirChildren = new Map<string, string[]>();
    for (const [dir, set] of children) {
      this.dirChildren.set(dir, [...set].sort());
    }
    this.textCache = textCache;
  }

  private toRel(targetPath: string): string | undefined {
    const abs = path.resolve(targetPath);
    const rel = path.relative(this.root, abs);
    if (rel === "..") return undefined;
    if (rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return undefined;
    return rel ? toRepoPath(rel) : "";
  }

  public fileExists(targetPath: string): boolean {
    const rel = this.toRel(targetPath);
    return rel !== undefined && this.files.has(rel);
  }

  public directoryExists(targetPath: string): boolean {
    const rel = this.toRel(targetPath);
    return rel !== undefined && this.dirs.has(rel);
  }

  public readDirectory(targetPath: string): string[] {
    const rel = this.toRel(targetPath);
    if (rel === undefined) return [];
    return this.dirChildren.get(rel) ?? [];
  }

  public readTextSync(targetPath: string): string | undefined {
    const rel = this.toRel(targetPath);
    if (rel === undefined) return undefined;
    return this.textCache.get(rel);
  }

  public createModuleResolutionHost(): ts.ModuleResolutionHost {
    return {
      fileExists: (fileName) => this.fileExists(fileName),
      directoryExists: (directoryName) => this.directoryExists(directoryName),
      readFile: (fileName) => this.readTextSync(fileName),
      getDirectories: (directoryName) =>
        this.readDirectory(directoryName).filter((name) =>
          this.directoryExists(path.join(directoryName, name))
        )
    };
  }
}

export async function loadVirtualTreeFs(root: string, treeHash: string): Promise<VirtualTreeFs> {
  const raw = await gitText(root, ["ls-tree", "-r", "-z", "--name-only", treeHash]);
  const files = raw.split("\0").filter(Boolean).map(toRepoPath);
  const configFiles = files.filter((file) => CONFIG_FILE_RE.test(file));
  const textCache = new Map<string, string>();
  if (configFiles.length > 0) {
    const blobs = await readBlobsBatch(
      root,
      configFiles.map((file) => `${treeHash}:${file}`),
      512 * 1024
    );
    for (const file of configFiles) {
      const buf = blobs.get(`${treeHash}:${file}`);
      if (buf && !buf.includes(0)) {
        textCache.set(file, buf.toString("utf8"));
      }
    }
  }
  return new VirtualTreeFs(root, files, textCache);
}
