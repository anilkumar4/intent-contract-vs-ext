import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const filesIdx = args.indexOf("--files");
const fileCount = filesIdx >= 0 && args[filesIdx + 1] ? Number(args[filesIdx + 1]) : 3000;
if (!Number.isFinite(fileCount) || fileCount <= 0) {
  console.error("Usage: node scripts/bench.mjs [--files <count>]");
  process.exit(2);
}

const cliPath = path.resolve("dist/cli.js");

function git(cwd, gitArgs) {
  return execFileSync("git", ["-C", cwd, ...gitArgs], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function runCli(cwd, cliArgs, extraEnv = {}) {
  const start = performance.now();
  execFileSync(process.execPath, [cliPath, ...cliArgs], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024
  });
  return Math.round(performance.now() - start);
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-contract-bench-"));
  try {
    console.log(`Generating synthetic repository with ${fileCount} files in ${root}...`);
    git(root, ["init", "-q"]);
    git(root, ["config", "user.name", "Bench"]);
    git(root, ["config", "user.email", "bench@example.invalid"]);

    const dirs = 20;
    for (let d = 0; d < dirs; d += 1) {
      await fs.mkdir(path.join(root, "src", `mod-${d}`), { recursive: true });
    }
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".intent", "bench.yaml"),
      "name: bench\nintent: Benchmark snapshot performance\nscope:\n  modify: [\"src/mod-0/**\"]\nforbid: [new_dependencies, high_risk_files]\nallow_exceptions: false\n"
    );

    const batchSize = 100;
    for (let start = 0; start < fileCount; start += batchSize) {
      const end = Math.min(start + batchSize, fileCount);
      const writes = [];
      for (let i = start; i < end; i += 1) {
        const dir = `mod-${i % dirs}`;
        writes.push(fs.writeFile(path.join(root, "src", dir, `file-${i}.ts`), `export const value${i} = ${i};\n`));
      }
      await Promise.all(writes);
    }
    git(root, ["add", "."]);
    git(root, ["commit", "-q", "-m", "benchmark baseline"]);
    console.log("Baseline committed. Waiting for racy-git window to clear...");

    // Wait >2s so tracked entries age outside the racy window (simulating a normal repo).
    await new Promise((r) => setTimeout(r, 2200));

    const startMs = runCli(root, ["start", "bench", "--force"]);
    console.log(`start completed in ${startMs} ms`);
    await fs.writeFile(path.join(root, "src", "mod-0", "file-0.ts"), "export const value0 = 999;\n");

    const strictMs = runCli(root, ["check", "--format", "json"], { INTENT_CONTRACT_SNAPSHOT_MODE: "strict" });
    console.log(`check (strict) completed in ${strictMs} ms`);
    const fastMs = runCli(root, ["check", "--format", "json"], { INTENT_CONTRACT_SNAPSHOT_MODE: "fast" });
    console.log(`check (fast) completed in ${fastMs} ms`);
    const stopMs = runCli(root, ["stop"]);
    console.log(`stop completed in ${stopMs} ms`);

    console.log("");
    console.log(`Intent Contract Benchmark (${fileCount} files)`);
    console.log("------------------------------------------");
    console.log(`start (strict baseline): ${startMs} ms`);
    console.log(`check (strict mode):     ${strictMs} ms`);
    console.log(`check (fast mode):       ${fastMs} ms`);
    console.log(`stop:                    ${stopMs} ms`);
  } catch (err) {
    console.error("Benchmark failed:", err);
    process.exitCode = 1;
  } finally {
    try {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
    } catch (cleanupErr) {
      console.warn(`Warning: could not remove temp dir ${root}: ${cleanupErr.message}`);
    }
  }
}

await main();
