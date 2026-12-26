import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEffectiveContractFromDisk } from "../../src/contract/loader";
import { findPackagePolicyCandidates } from "../../src/detectors/monorepo";
import {
  listCheckpoints,
  previewRollbackToCheckpoint,
  rollbackToCheckpoint,
  saveCheckpoint
} from "../../src/git/checkpoints";
import { diffTrees } from "../../src/git/diff";
import { revertHunkToBaseline } from "../../src/git/revert";
import { createWorkingTreeSnapshot } from "../../src/git/snapshot";
import { appendHistoryEntry, historyFilePath, readHistoryEntries } from "../../src/state/history";
import { SESSION_SCHEMA_VERSION, readSession, writeSession } from "../../src/state/session";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(prefix = "intent-p7-pr3-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  return dir;
}

describe("Phase 7 PR 3 — Revert, Checkpoints, History, Session, Zod v4 & Monorepo", () => {
  it("restores pure-deletion hunks at the exact insertion line and refuses non-M status without opt-in", async () => {
    const repo = await makeTempRepo("intent-p7-hunk-");
    const filePath = path.join(repo, "notes.txt");
    await fs.writeFile(filePath, "L1\nL2\nL3\nL4\nL5\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    const baseTree = await createWorkingTreeSnapshot(repo, [], { mode: "strict" });

    // Pure deletion of lines L3 and L4.
    await fs.writeFile(filePath, "L1\nL2\nL5\n", "utf8");
    const curTree = await createWorkingTreeSnapshot(repo, [], { mode: "strict" });
    const diff = await diffTrees(repo, baseTree, curTree);
    const change = diff.changes[0];

    const restored = await revertHunkToBaseline(repo, baseTree, change, 2);
    expect(restored).toBe(true);
    expect(await fs.readFile(filePath, "utf8")).toBe("L1\nL2\nL3\nL4\nL5\n");

    await expect(
      revertHunkToBaseline(repo, baseTree, { status: "A", file: "extra.txt", additions: [], deletions: [], hunks: [], binary: false }, 1)
    ).rejects.toThrow(/allowFullFileRevert/);
  });

  it("creates commit-backed checkpoints with metadata, collision-free slugs, retention cap, and policy protection", async () => {
    const repo = await makeTempRepo("intent-p7-cp-");
    await fs.mkdir(path.join(repo, ".intent", "waivers"), { recursive: true });
    await fs.writeFile(path.join(repo, ".intent", "task.yaml"), "name: v1\nintent: Test\nscope:\n  modify:\n    - app.ts\n", "utf8");
    await fs.writeFile(path.join(repo, ".intent", "waivers", "w1.yaml"), "id: w1\n", "utf8");
    await fs.writeFile(path.join(repo, "app.ts"), "export const v = 1;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    const cp1 = await saveCheckpoint(repo, "snap", [], { contractName: "task-a", author: "Alice" });
    const cp2 = await saveCheckpoint(repo, "snap", [], { contractName: "task-a", author: "Alice" });
    expect(cp1.commitHash).toMatch(/^[0-9a-f]{40}$/);
    expect(cp1.timestamp).toBeTruthy();
    expect(cp2.name).not.toBe(cp1.name);

    const listed = await listCheckpoints(repo);
    expect(listed.length).toBe(2);
    expect(listed.find((c) => c.name === cp1.name)?.author).toBe("Alice");
    expect(listed.find((c) => c.name === cp1.name)?.contractName).toBe("task-a");

    // Modify both source and protected policy/waiver files.
    await fs.writeFile(path.join(repo, "app.ts"), "export const v = 2;\n", "utf8");
    await fs.writeFile(path.join(repo, ".intent", "task.yaml"), "name: v2\nintent: Test\nscope:\n  modify:\n    - app.ts\n", "utf8");
    await fs.writeFile(path.join(repo, ".intent", "waivers", "w1.yaml"), "id: w1-updated\n", "utf8");

    const preview = await previewRollbackToCheckpoint(repo, cp1.name);
    expect(preview.targetFiles).toContain("app.ts");
    expect(preview.protectedFiles).toEqual(expect.arrayContaining([".intent/task.yaml", ".intent/waivers/w1.yaml"]));

    const rolled = await rollbackToCheckpoint(repo, cp1.name);
    expect(rolled.reverted).toEqual(["app.ts"]);
    expect(rolled.skippedProtected).toEqual(expect.arrayContaining([".intent/task.yaml", ".intent/waivers/w1.yaml"]));
    expect(await fs.readFile(path.join(repo, "app.ts"), "utf8")).toBe("export const v = 1;\n");
    expect(await fs.readFile(path.join(repo, ".intent", "task.yaml"), "utf8")).toContain("name: v2");

    // Retention cap prunes oldest checkpoints.
    await saveCheckpoint(repo, "third", [], { maxRetention: 2 });
    const afterPrune = await listCheckpoints(repo);
    expect(afterPrune.length).toBe(2);
  });

  it("rotates history.jsonl above maxBytes and reads tail entries without loading full file", async () => {
    const repo = await makeTempRepo("intent-p7-hist-");
    for (let i = 0; i < 12; i += 1) {
      await appendHistoryEntry(repo, {
        timestamp: `2026-12-26T00:00:${String(i).padStart(2, "0")}Z`,
        contractName: `c${i}`,
        errorCount: i,
        warningCount: 0,
        waiverCount: 0,
        archViolationCount: 0,
        frozenDebtCount: 0
      }, 900);
    }
    const rotated = await fs.access(`${historyFilePath(repo)}.1`).then(() => true, () => false);
    expect(rotated).toBe(true);

    const tail = await readHistoryEntries(repo, 3);
    expect(tail.map((e) => e.errorCount)).toEqual(tail.slice(-3).map((e) => e.errorCount));
    expect(tail[tail.length - 1].errorCount).toBe(11);
  });

  it("persists session schemaVersion and warns on mismatch", async () => {
    const repo = await makeTempRepo("intent-p7-sess-");
    await writeSession(repo, {
      activeContract: ".intent/task.yaml",
      baselineTreeHash: "a".repeat(40),
      baselineRef: "refs/intent-contract/baselines/test",
      headSha: null,
      startedAt: new Date().toISOString()
    });
    const loaded = await readSession(repo);
    expect(loaded?.schemaVersion).toBe(SESSION_SCHEMA_VERSION);

    const statePath = path.join(repo, ".intent", ".state.json");
    const raw = JSON.parse(await fs.readFile(statePath, "utf8")) as Record<string, unknown>;
    raw.schemaVersion = 99;
    await fs.writeFile(statePath, JSON.stringify(raw), "utf8");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await readSession(repo);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("schemaVersion mismatch"));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("inherits nested monorepo package policies monotonically via native Zod v4 schema", async () => {
    const repo = await makeTempRepo("intent-p7-mono-");
    await fs.writeFile(path.join(repo, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n", "utf8");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.mkdir(path.join(repo, "packages", "api", ".intent"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".intent", "policy.yaml"),
      "name: root\ntier: policy\nscope:\n  read_only:\n    - infra/**\n",
      "utf8"
    );
    await fs.writeFile(
      path.join(repo, "packages", "api", ".intent", "policy.yaml"),
      "name: api-policy\ntier: policy\nscope:\n  read_only:\n    - packages/api/migrations/**\n",
      "utf8"
    );
    const taskPath = path.join(repo, "packages", "api", ".intent", "task.yaml");
    await fs.writeFile(
      taskPath,
      "name: api-task\nintent: Update API endpoint\nscope:\n  modify:\n    - packages/api/src/**\n",
      "utf8"
    );

    const pkgCandidates = await findPackagePolicyCandidates(repo, "packages/api/.intent/task.yaml");
    expect(pkgCandidates).toContain("packages/api/.intent/policy.yaml");

    const effective = await loadEffectiveContractFromDisk(repo, taskPath);
    expect(effective.contract.scope.read_only).toEqual(
      expect.arrayContaining(["infra/**", "packages/api/migrations/**"])
    );
  });
});
