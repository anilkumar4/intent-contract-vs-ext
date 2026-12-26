import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gitText } from "../../git/cli";

export async function resolveGitDir(root: string): Promise<string> {
  const dotGitPath = path.join(root, ".git");
  try {
    const stat = await fs.stat(dotGitPath);
    if (stat.isDirectory()) return dotGitPath;
    if (stat.isFile()) {
      const text = await fs.readFile(dotGitPath, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/im.exec(text);
      if (match) return path.resolve(root, match[1]);
    }
  } catch {
    // Fall back to git rev-parse for subdirectories or custom GIT_DIR environments.
  }
  const resolved = (await gitText(root, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
  return path.resolve(root, resolved);
}

export async function resolveGitCommonDir(root: string): Promise<string> {
  const gitDir = await resolveGitDir(root);
  try {
    const rel = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim();
    if (rel) return path.resolve(gitDir, rel);
  } catch {
    // Standard repository or submodule without a commondir redirect.
  }
  return gitDir;
}

export async function withRepoLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = await resolveGitDir(root);
  await fs.mkdir(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, "intent-contract.lock");
  const reclaimFile = `${lockFile}.reclaim`;
  const envTimeout = Number(process.env.INTENT_CONTRACT_LOCK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 15_000;
  const staleMs = Math.max(timeoutMs * 2, 30_000);
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(12).toString("hex");
  let attempt = 0;
  let handle: fs.FileHandle | undefined;
  while (Date.now() < deadline) {
    try {
      handle = await fs.open(lockFile, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), "utf8").catch(() => {});
      break;
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        ["EEXIST", "EPERM", "EBUSY", "EACCES"].includes((err as { code: string }).code)
      ) {
        try {
          const observedRaw = await fs.readFile(lockFile, "utf8").catch(() => "");
          if (await isLockFileStale(lockFile, observedRaw, staleMs)) {
            await reclaimStaleLock(lockFile, reclaimFile, observedRaw, staleMs);
            continue;
          }
        } catch {}
        const baseDelay = Math.min(150, 25 * Math.pow(1.4, attempt));
        const jitter = Math.random() * 20;
        attempt += 1;
        await new Promise((r) => setTimeout(r, Math.round(baseDelay + jitter)));
        continue;
      }
      throw err;
    }
  }
  if (!handle) {
    throw new Error(`Could not acquire lock on ${path.basename(lockDir)}/intent-contract.lock (timed out after ${timeoutMs}ms)`);
  }
  try {
    return await fn();
  } finally {
    try {
      await handle.close();
    } catch {}
    try {
      const currentRaw = await fs.readFile(lockFile, "utf8").catch(() => "");
      if (currentRaw) {
        const current = JSON.parse(currentRaw) as { token?: string };
        if (current.token === token) {
          await fs.unlink(lockFile).catch(() => {});
        }
      }
    } catch {
      // Never delete an unreadable/replaced lock file owned by another process.
    }
  }
}

async function isLockFileStale(lockFile: string, raw: string, staleMs: number): Promise<boolean> {
  if (raw) {
    try {
      const info = JSON.parse(raw) as { pid?: number; startedAt?: number };
      if (typeof info.pid === "number" && !isProcessAlive(info.pid)) return true;
      if (typeof info.startedAt === "number" && Date.now() - info.startedAt > staleMs) return true;
      return false;
    } catch {
      // Fall through to mtime check for malformed lock files.
    }
  }
  const stat = await fs.stat(lockFile);
  return Date.now() - stat.mtimeMs > staleMs;
}

async function reclaimStaleLock(lockFile: string, reclaimFile: string, observedRaw: string, staleMs: number): Promise<void> {
  let reclaimHandle: fs.FileHandle | undefined;
  try {
    reclaimHandle = await fs.open(reclaimFile, "wx");
  } catch {
    try {
      const stat = await fs.stat(reclaimFile);
      if (Date.now() - stat.mtimeMs > 5_000) {
        await fs.unlink(reclaimFile).catch(() => {});
      }
    } catch {}
    return;
  }
  try {
    const currentRaw = await fs.readFile(lockFile, "utf8").catch(() => "");
    if (currentRaw !== observedRaw) return;
    if (await isLockFileStale(lockFile, currentRaw, staleMs)) {
      await fs.unlink(lockFile).catch(() => {});
    }
  } catch {} finally {
    try {
      await reclaimHandle.close();
    } catch {}
    await fs.unlink(reclaimFile).catch(() => {});
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return typeof err === "object" && err !== null && "code" in err && (err as { code: string }).code === "EPERM";
  }
}
