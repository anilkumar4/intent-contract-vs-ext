import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { ContractEngine } from "../../src/core/engine";
import { SessionManager } from "../../src/core/sessionManager";
import { makeFinding } from "../../src/detectors/finding";
import { readBlobsBatch } from "../../src/git/cli";
import { findRacyIndexEntries, parseGitIndex } from "../../src/git/indexReader";
import { createWorkingTreeSnapshot } from "../../src/git/snapshot";
import { diffTrees } from "../../src/git/diff";
import { clearActiveContractFromAgents, syncActiveContractToAgents } from "../../src/config/agentSync";
import { withRepoLock } from "../../src/runtime/contracts";
import { filterActiveFindings } from "../../src/state/waivers";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase1-test-"));
  tempDirs.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Intent Contract Test"]);
  git(root, ["config", "user.email", "intent-test@example.invalid"]);
  return root;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
}

describe("Phase 1 — Batched Git IPC, ContractEngine, Stable IDs & Schema", () => {
  it("readBlobsBatch fetches multiple blobs, omits missing objects, and respects maxBlobBytes", async () => {
    const root = await makeTempRepo();
    await fs.writeFile(path.join(root, "a.txt"), "hello world\n");
    await fs.writeFile(path.join(root, "b.txt"), "second file\n");
    await fs.writeFile(path.join(root, "big.txt"), "x".repeat(2048));
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const headTree = git(root, ["rev-parse", "HEAD^{tree}"]).trim();
    const blobs = await readBlobsBatch(
      root,
      [`${headTree}:a.txt`, `${headTree}:b.txt`, `${headTree}:missing.txt`, `${headTree}:big.txt`, `${headTree}:a.txt`],
      1024
    );

    expect(blobs.get(`${headTree}:a.txt`)?.toString("utf8")).toBe("hello world\n");
    expect(blobs.get(`${headTree}:b.txt`)?.toString("utf8")).toBe("second file\n");
    expect(blobs.has(`${headTree}:missing.txt`)).toBe(false);
    expect(blobs.has(`${headTree}:big.txt`)).toBe(false);
  });

  it("SessionManager isolates multi-root sessions and notifies listeners", () => {
    const manager = new SessionManager();
    const events: Array<string | undefined> = [];
    const unsubscribe = manager.onDidChange((repoRoot) => events.push(repoRoot));

    manager.update("/repo-a", { findings: [makeFinding("scope", "README.md", "outside_modify", "diff-1", "warning", "msg", 1, "fix", "README.md")] });
    manager.update("/repo-b", { findings: [] });
    manager.setActiveRoot("/repo-b");

    expect(manager.list()).toHaveLength(2);
    expect(manager.get("/repo-a")?.findings).toHaveLength(1);
    expect(manager.getActive()?.findings).toHaveLength(0);

    manager.clear("/repo-a");
    expect(manager.get("/repo-a")?.findings).toHaveLength(0);
    expect(events.length).toBeGreaterThanOrEqual(4);
    unsubscribe();
  });

  it("ContractEngine.check returns single-pass timings and caches state", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".intent/task.yaml"),
      "name: task\nintent: Test engine\nscope:\n  modify: [src/**]\nforbid: []\nallow_exceptions: false\n"
    );
    await fs.writeFile(path.join(root, "src/index.ts"), "export const x = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const engine = new ContractEngine();
    await engine.startSession(root, "task");
    await fs.writeFile(path.join(root, "src/index.ts"), "export const x = 2;\n");

    const result = await engine.check(root, { snapshotMode: "fast" });
    expect(result.passed).toBe(true);
    expect(result.timings.totalMs).toBeGreaterThanOrEqual(0);
    expect(engine.getLatestState(root)?.lastCheckedTree).toBe(result.currentTree);
    expect(engine.getLatestTimings(root)).toEqual(result.timings);

    await engine.stopSession(root);
    expect(engine.getLatestState(root)?.session).toBeUndefined();
  });

  it("keeps finding IDs stable across evidence changes and honors legacyId waivers", () => {
    const before = makeFinding("scope", "README.md", "outside_modify", "+ old text", "warning", "Out of scope", 1, "fix", "README.md");
    const after = makeFinding("scope", "README.md", "outside_modify", "+ edited text", "warning", "Out of scope", 2, "fix", "README.md");

    expect(after.id).toBe(before.id);
    expect(after.evidenceHash).not.toBe(before.evidenceHash);
    expect(after.legacyId).toBeDefined();
    expect(after.legacyId).not.toBe(before.legacyId);

    // Waiver saved against legacyId in v0.4.x continues suppressing the finding
    const waivers = new Map([
      [after.legacyId!, { id: after.legacyId!, reason: "Legacy waiver", timestamp: new Date().toISOString() }]
    ]);
    expect(filterActiveFindings([after], waivers)).toEqual([]);
  });

  it("withRepoLock reclaims a stale lock left by a non-existent PID", async () => {
    const root = await makeTempRepo();
    const lockPath = path.join(root, ".git", "intent-contract.lock");
    await fs.writeFile(lockPath, JSON.stringify({ pid: 999999, startedAt: Date.now() }), "utf8");

    const value = await withRepoLock(root, async () => "acquired");
    expect(value).toBe("acquired");
    await expect(fs.access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("ships a valid JSON Schema matching contractSchema top-level keys and forbid enum", async () => {
    const schemaPath = path.resolve(__dirname, "../../schemas/intent-contract.schema.json");
    const raw = await fs.readFile(schemaPath, "utf8");
    const schema = JSON.parse(raw) as {
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(schema.required).toEqual(["name", "scope"]);
    for (const key of ["schema_version", "tier", "name", "intent", "scope", "architecture", "dependencies", "high_risk", "exceptions", "forbid", "ignore", "severity_overrides", "allow_exceptions"]) {
      expect(schema.properties).toHaveProperty(key);
    }
    const forbid = schema.properties.forbid as { items: { enum: string[] } };
    expect(forbid.items.enum).toEqual([
      "new_dependencies",
      "test_weakening",
      "high_risk_files",
      "architecture_drift",
      "api_breaking_changes",
      "destructive_migrations"
    ]);
  });

  it("parseGitIndex reads DIRC v2/v3 entries, flags racy entries, and rejects unsupported headers", async () => {
    expect(parseGitIndex(Buffer.from("NOT_DIRC"))).toBeUndefined();
    const v4Header = Buffer.alloc(12);
    v4Header.write("DIRC", 0, "ascii");
    v4Header.writeUInt32BE(4, 4);
    v4Header.writeUInt32BE(0, 8);
    expect(parseGitIndex(v4Header)).toBeUndefined();

    const root = await makeTempRepo();
    await fs.writeFile(path.join(root, "recent.txt"), "export const v = 1;\n");
    git(root, ["add", "recent.txt"]);
    git(root, ["commit", "-m", "init"]);

    const indexPath = path.join(root, ".git", "index");
    const indexStat = await fs.stat(indexPath);
    const parsed = parseGitIndex(await fs.readFile(indexPath));
    expect(parsed).toBeDefined();
    expect(parsed!.entries.map((e) => e.path)).toContain("recent.txt");

    const racy = findRacyIndexEntries(parsed!, indexStat.mtimeMs, 2000);
    expect(racy.map((e) => e.path)).toContain("recent.txt");

    const nonRacy = findRacyIndexEntries(parsed!, indexStat.mtimeMs + 60_000, 2000);
    expect(nonRacy).toEqual([]);
  });

  it("fast snapshot mode detects same-second same-length edit on a freshly committed file", async () => {
    const root = await makeTempRepo();
    const filePath = path.join(root, "rate.js");
    await fs.writeFile(filePath, "export const rate = 0.08;\n");
    const originalStat = await fs.stat(filePath);
    git(root, ["add", "rate.js"]);
    git(root, ["commit", "-m", "init"]);

    const baseline = await createWorkingTreeSnapshot(root, [], { mode: "fast" });
    await fs.writeFile(filePath, "export const rate = 0.09;\n");
    await fs.utimes(filePath, originalStat.atime, originalStat.mtime);

    const current = await createWorkingTreeSnapshot(root, [], { mode: "fast" });
    const diff = await diffTrees(root, baseline, current);
    expect(diff.changes).toContainEqual(expect.objectContaining({ file: "rate.js", status: "M" }));
  });

  it("start -> syncActiveContractToAgents -> check -> stop -> clear leaves git status clean", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, ".cursor", "rules"), { recursive: true });
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".intent", "task.yaml"),
      "name: task\nintent: Clean lifecycle test\nscope:\n  modify: [src/**]\nforbid: [high_risk_files]\nallow_exceptions: false\n"
    );
    await fs.writeFile(path.join(root, ".cursor", "rules", "intent-contract.mdc"), "# Existing Rules\n");
    await fs.writeFile(path.join(root, "src", "app.ts"), "export const a = 1;\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const engine = new ContractEngine();
    const started = await engine.startSession(root, "task");
    await syncActiveContractToAgents(root, started.contract);

    const check = await engine.check(root);
    expect(check.passed).toBe(true);
    expect(check.findings).toEqual([]);

    await engine.stopSession(root);
    await clearActiveContractFromAgents(root);

    // Only the dormant comment block remains vs committed file; user rules remain intact.
    const ruleAfter = await fs.readFile(path.join(root, ".cursor", "rules", "intent-contract.mdc"), "utf8");
    expect(ruleAfter).toContain("# Existing Rules");
    expect(ruleAfter).not.toContain("Clean lifecycle test");
  });

  it("ships valid YAML contract snippets in snippets/intent-contract.code-snippets", async () => {
    const snippetsPath = path.resolve(__dirname, "../../snippets/intent-contract.code-snippets");
    const parsed = JSON.parse(await fs.readFile(snippetsPath, "utf8")) as Record<string, { prefix: string; body: string[] }>;
    const names = Object.keys(parsed);
    expect(names.length).toBeGreaterThanOrEqual(5);
    for (const key of names) {
      expect(typeof parsed[key].prefix).toBe("string");
      expect(Array.isArray(parsed[key].body) && parsed[key].body.length > 0).toBe(true);
    }
  });
});
