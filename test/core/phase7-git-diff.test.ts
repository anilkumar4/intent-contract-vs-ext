import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { gitText, readBlobsBatch } from "../../src/git/cli";
import { decodeTextBlob, parseUnifiedDiff } from "../../src/git/diff";
import { VirtualTreeFs, loadVirtualTreeFs } from "../../src/git/virtualTree";
import { startIntentContract, verifyIntentContract } from "../../src/runtime/contracts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(prefix = "intent-p7-pr2-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  return dir;
}

describe("Phase 7 PR 2 — Git IPC, Diff Hardening, Virtual Tree & Side-Effect-Free Verify", () => {
  it("matches diff sections by header path instead of positional index and handles submodules", () => {
    const status = "M\0src/first.ts\0M\0src/second.ts\0M\0vendor/sub\0";
    // Intentionally reverse section ordering to verify header-based matching.
    const patch = [
      "diff --git a/vendor/sub b/vendor/sub\nindex 1111111..2222222 160000\n--- a/vendor/sub\n+++ b/vendor/sub\n@@ -1 +1 @@\n-Subproject commit 1111111\n+Subproject commit 2222222",
      "diff --git a/src/second.ts b/src/second.ts\n--- a/src/second.ts\n+++ b/src/second.ts\n@@ -1 +1 @@\n-old2\n+new2",
      "diff --git a/src/first.ts b/src/first.ts\n--- a/src/first.ts\n+++ b/src/first.ts\n@@ -1 +1 @@\n-old1\n+new1"
    ].join("\n");
    const parsed = parseUnifiedDiff(status, patch);
    expect(parsed.changes[0].additions[0].text).toBe("new1");
    expect(parsed.changes[1].additions[0].text).toBe("new2");
    expect(parsed.changes[2].binary).toBe(true);
  });

  it("decodes UTF-16LE and UTF-16BE BOM text blobs while rejecting binary NUL buffers", () => {
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hello utf16", "utf16le")]);
    expect(decodeTextBlob(le)).toBe("hello utf16");

    const rawBe = Buffer.from("hi", "utf16le");
    for (let i = 0; i + 1 < rawBe.length; i += 2) {
      const tmp = rawBe[i];
      rawBe[i] = rawBe[i + 1];
      rawBe[i + 1] = tmp;
    }
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), rawBe]);
    expect(decodeTextBlob(be)).toBe("hi");

    expect(decodeTextBlob(Buffer.from([0x41, 0x00, 0x42, 0x43]))).toBeUndefined();
  });

  it("reads multiple blobs cleanly with ByteQueue streaming and respects AbortSignal", async () => {
    const repo = await makeTempRepo("intent-p7-batch-");
    const files: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      const name = `f${i}.txt`;
      await fs.writeFile(path.join(repo, name), `line-${i}-`.repeat(200), "utf8");
      files.push(name);
    }
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    const tree = (await gitText(repo, ["rev-parse", "HEAD^{tree}"])).trim();

    const blobs = await readBlobsBatch(repo, files.map((f) => `${tree}:${f}`));
    expect(blobs.size).toBe(40);
    expect(blobs.get(`${tree}:f39.txt`)?.toString("utf8")).toContain("line-39-");

    const controller = new AbortController();
    controller.abort();
    await expect(readBlobsBatch(repo, [`${tree}:f0.txt`], 1024 * 1024, { signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
  });

  it("resolves VirtualTreeFs from a Git tree with zero disk checkout", async () => {
    const repo = await makeTempRepo("intent-p7-vtree-");
    await fs.mkdir(path.join(repo, "src", "shared"), { recursive: true });
    await fs.writeFile(path.join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@shared/*": ["src/shared/*"] } } }), "utf8");
    await fs.writeFile(path.join(repo, "src", "shared", "util.ts"), "export const x = 1;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    const tree = (await gitText(repo, ["rev-parse", "HEAD^{tree}"])).trim();

    // Remove the file from working disk; VirtualTreeFs must still see the Git tree blob.
    await fs.unlink(path.join(repo, "src", "shared", "util.ts"));
    const vfs = await loadVirtualTreeFs(repo, tree);
    expect(vfs).toBeInstanceOf(VirtualTreeFs);
    expect(vfs.fileExists(path.join(repo, "src", "shared", "util.ts"))).toBe(true);
    expect(vfs.directoryExists(path.join(repo, "src", "shared"))).toBe(true);
    expect(vfs.readDirectory(path.join(repo, "src", "shared"))).toEqual(["util.ts"]);
    expect(vfs.readTextSync(path.join(repo, "tsconfig.json"))).toContain("@shared/*");
  });

  it("validates merged Tier 1/2/3 policy before capturing a baseline in startIntentContract", async () => {
    const repo = await makeTempRepo("intent-p7-preval-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.writeFile(path.join(repo, ".intent", "policy.yaml"), "name: org\nintent: Org\ntier: policy\nscope:\n  read_only:\n    - src/auth/**\nallow_exceptions: false\n", "utf8");
    await fs.writeFile(path.join(repo, ".intent", "task.yaml"), "name: task\nintent: Task\nscope:\n  modify:\n    - src/**\nallow_exceptions: true\n", "utf8");
    await fs.writeFile(path.join(repo, "src.ts"), "export const a = 1;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    await expect(startIntentContract(repo, "task")).rejects.toThrow();
    await expect(fs.access(path.join(repo, ".intent", ".state.json"))).rejects.toThrow();
    const refs = (await gitText(repo, ["for-each-ref", "refs/intent-contract/baselines/"])).trim();
    expect(refs).toBe("");
  });

  it("keeps --index and --base verification side-effect-free (no .violations.md write)", async () => {
    const repo = await makeTempRepo("intent-p7-sef-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.writeFile(path.join(repo, ".intent", "task.yaml"), "name: task\nintent: Task\nscope:\n  modify:\n    - src/**\n  read_only:\n    - README.md\n", "utf8");
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "app.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "README.md"), "hello\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    await startIntentContract(repo, "task");
    await fs.writeFile(path.join(repo, "README.md"), "changed\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: repo });

    const res = await verifyIntentContract(repo, { index: true });
    expect(res.passed).toBe(false);
    await expect(fs.access(path.join(repo, ".intent", ".violations.md"))).rejects.toThrow();

    const baseRes = await verifyIntentContract(repo, { base: "HEAD", contractPath: ".intent/task.yaml" });
    expect(baseRes.errorCount).toBeGreaterThan(0);
    await expect(fs.access(path.join(repo, ".intent", ".violations.md"))).rejects.toThrow();
  });
});
