import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => ({
  workspace: {
    getConfiguration: () => ({ get: () => ({}) })
  }
}));

import { ContractEngine } from "../../src/core/engine";
import { SessionManager } from "../../src/core/sessionManager";
import { gitBuffer, gitText } from "../../src/git/cli";
import { createWorkingTreeSnapshot, shouldTrackIgnoredFile } from "../../src/git/snapshot";
import { resolveGitCommonDir, resolveGitDir, withRepoLock } from "../../src/runtime/contracts";
import { isExcludedNestedPath, isExcludedTopLevel } from "../../src/ui/fileWatcher";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempDir(prefix = "intent-phase7-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initRepo(root: string): Promise<void> {
  await execFileAsync("git", ["init"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: root });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: root });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: root });
}

describe("Phase 7 PR 1 — Worktree Locks, Engine Concurrency & Snapshot Safety", () => {
  it("resolves linked worktree git-dir/commondir and runs token-safe withRepoLock", async () => {
    const base = await makeTempDir("intent-p7-wt-");
    const mainRepo = path.join(base, "main");
    const worktree = path.join(base, "wt-feature");
    await fs.mkdir(mainRepo, { recursive: true });
    await initRepo(mainRepo);
    await fs.writeFile(path.join(mainRepo, "app.ts"), "export const v = 1;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: mainRepo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: mainRepo });
    await execFileAsync("git", ["worktree", "add", "-b", "feature", worktree], { cwd: mainRepo });

    const wtGitDir = await fs.realpath(await resolveGitDir(worktree));
    const wtCommonDir = await fs.realpath(await resolveGitCommonDir(worktree));
    const mainGitDir = await fs.realpath(path.join(mainRepo, ".git"));
    expect(path.resolve(wtGitDir).toLowerCase()).not.toBe(path.resolve(mainGitDir).toLowerCase());
    expect(path.resolve(wtCommonDir).toLowerCase()).toBe(path.resolve(mainGitDir).toLowerCase());

    const lockPath = path.join(wtGitDir, "intent-contract.lock");
    const seen = await withRepoLock(worktree, async () => {
      const content = JSON.parse(await fs.readFile(lockPath, "utf8")) as { pid: number; token: string };
      expect(content.pid).toBe(process.pid);
      expect(content.token).toMatch(/^[0-9a-f]{24}$/);
      return "ok";
    });
    expect(seen).toBe("ok");
    await expect(fs.access(lockPath)).rejects.toThrow();

    // Token-verified release must not unlink a lock file overwritten by another owner.
    await withRepoLock(worktree, async () => {
      await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, token: "other-owner-token", startedAt: Date.now() }), "utf8");
    });
    const surviving = JSON.parse(await fs.readFile(lockPath, "utf8")) as { token: string };
    expect(surviving.token).toBe("other-owner-token");
    await fs.unlink(lockPath);
  });

  it("reclaims dead-PID stale locks cleanly", async () => {
    const repo = await makeTempDir("intent-p7-stale-");
    await initRepo(repo);
    const lockFile = path.join(repo, ".git", "intent-contract.lock");
    // Use an unreachable PID to trigger stale reclamation.
    await fs.writeFile(lockFile, JSON.stringify({ pid: 999999, token: "dead", startedAt: Date.now() }), "utf8");
    const result = await withRepoLock(repo, async () => "acquired");
    expect(result).toBe("acquired");
  });

  it("isolates throwing listeners, tracks epochs, and respects AbortSignal in ContractEngine", async () => {
    const sessions = new SessionManager();
    const received: string[] = [];
    sessions.onDidChange(() => {
      throw new Error("boom");
    });
    sessions.onDidChange((root) => {
      if (root) received.push(root);
    });

    const repo = "/tmp/RepoA";
    const e0 = sessions.getEpoch(repo);
    sessions.update(repo, { lastCheckedTree: "abc" });
    expect(received.length).toBe(1);
    sessions.clear(repo);
    expect(sessions.getEpoch(repo)).toBe(e0 + 1);

    const engine = new ContractEngine(sessions);
    const controller = new AbortController();
    controller.abort();
    await expect(engine.check(repo, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops matching tokenizer/tokens substrings in shouldTrackIgnoredFile while keeping secret paths", () => {
    expect(shouldTrackIgnoredFile("src/auth/tokenizer.ts", [])).toBe(false);
    expect(shouldTrackIgnoredFile("src/parser/tokens.ts", [])).toBe(false);
    expect(shouldTrackIgnoredFile(".env.local", [])).toBe(true);
    expect(shouldTrackIgnoredFile("secrets/db.txt", [])).toBe(true);
    expect(shouldTrackIgnoredFile("config/credentials.json", [])).toBe(true);
    expect(shouldTrackIgnoredFile("certs/prod.pem", [])).toBe(true);
  });

  it("falls back from fast mode to strict mode on DIRC v4 indexes and catches same-length same-mtime edits", async () => {
    const repo = await makeTempDir("intent-p7-v4-");
    await initRepo(repo);
    const filePath = path.join(repo, "app.ts");
    await fs.writeFile(filePath, "export const val = 1;\n", "utf8");
    await execFileAsync("git", ["add", "app.ts"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    await execFileAsync("git", ["update-index", "--index-version", "4"], { cwd: repo });

    const header = await fs.readFile(path.join(repo, ".git", "index"));
    expect(header.readUInt32BE(4)).toBe(4);

    const beforeStat = await fs.stat(filePath);
    await fs.writeFile(filePath, "export const val = 2;\n", "utf8");
    await fs.utimes(filePath, beforeStat.atime, beforeStat.mtime);

    const tree = await createWorkingTreeSnapshot(repo, [], { mode: "fast" });
    const content = (await gitBuffer(repo, ["cat-file", "blob", `${tree}:app.ts`])).toString("utf8");
    expect(content).toBe("export const val = 2;\n");
  });

  it("excludes nested build/cache dirs and adds ignored secret files via pathspec-from-file without argv overflow", async () => {
    const repo = await makeTempDir("intent-p7-ign-");
    await initRepo(repo);
    await fs.writeFile(path.join(repo, ".gitignore"), "node_modules/\ntarget/\npackages/*/node_modules/\nsecrets/\n", "utf8");
    await fs.mkdir(path.join(repo, "packages", "a", "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(repo, "packages", "a", "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    await fs.mkdir(path.join(repo, "target"), { recursive: true });
    await fs.writeFile(path.join(repo, "target", "artifact.bin"), "bin\n", "utf8");
    await fs.mkdir(path.join(repo, "secrets"), { recursive: true });
    await fs.writeFile(path.join(repo, "secrets", "k1.txt"), "s1\n", "utf8");
    await fs.writeFile(path.join(repo, "secrets", "k2.txt"), "s2\n", "utf8");
    await execFileAsync("git", ["add", ".gitignore"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    const tree = await createWorkingTreeSnapshot(repo, [], { mode: "strict" });
    const files = (await gitText(repo, ["ls-tree", "-r", "--name-only", tree])).trim().split(/\r?\n/);
    expect(files).toContain("secrets/k1.txt");
    expect(files).toContain("secrets/k2.txt");
    expect(files.some((f) => f.includes("node_modules"))).toBe(false);
    expect(files.some((f) => f.startsWith("target/"))).toBe(false);
  });

  it("excludes build/cache dirs at top-level and nested paths in fileWatcher", () => {
    const fakeFolder = { uri: { fsPath: path.resolve("/repo") } } as unknown as import("vscode").WorkspaceFolder;
    for (const dir of [".venv", "target", ".next", "vendor", "__pycache__", "bin", "obj"]) {
      expect(isExcludedTopLevel(fakeFolder, dir)).toBe(true);
    }
    expect(isExcludedNestedPath(fakeFolder, { fsPath: path.resolve("/repo/packages/app/node_modules/x/index.js") } as unknown as import("vscode").Uri)).toBe(true);
    expect(isExcludedNestedPath(fakeFolder, { fsPath: path.resolve("/repo/services/api/target/debug/api") } as unknown as import("vscode").Uri)).toBe(true);
    expect(isExcludedNestedPath(fakeFolder, { fsPath: path.resolve("/repo/src/auth/tokenizer.ts") } as unknown as import("vscode").Uri)).toBe(false);
  });
});
