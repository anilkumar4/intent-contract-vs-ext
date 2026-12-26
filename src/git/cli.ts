import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitCommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

const DEFAULT_GIT_TIMEOUT_MS = 60_000;

function resolveTimeoutMs(options?: GitCommandOptions): number | undefined {
  if (typeof options?.timeoutMs === "number") {
    return options.timeoutMs > 0 ? options.timeoutMs : undefined;
  }
  const envVal = Number(process.env.INTENT_CONTRACT_GIT_TIMEOUT_MS);
  if (Number.isFinite(envVal)) {
    return envVal > 0 ? envVal : undefined;
  }
  return DEFAULT_GIT_TIMEOUT_MS;
}

function buildGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", ...env };
}

function buildGitArgs(root: string, args: string[]): string[] {
  return ["-C", root, "-c", "core.quotepath=false", ...args];
}

export async function gitText(
  root: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  options?: GitCommandOptions
): Promise<string> {
  const timeout = resolveTimeoutMs(options);
  const result = await execFileAsync("git", buildGitArgs(root, args), {
    env: buildGitEnv(env),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...(timeout ? { timeout } : {}),
    ...(options?.signal ? { signal: options.signal } : {})
  });
  return result.stdout;
}

export async function gitBuffer(
  root: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  options?: GitCommandOptions
): Promise<Buffer> {
  const timeout = resolveTimeoutMs(options);
  const result = await execFileAsync("git", buildGitArgs(root, args), {
    env: buildGitEnv(env),
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
    ...(timeout ? { timeout } : {}),
    ...(options?.signal ? { signal: options.signal } : {})
  });
  return result.stdout as Buffer;
}

export async function gitStdin(
  root: string,
  args: string[],
  input: string | Buffer,
  env?: NodeJS.ProcessEnv,
  options?: GitCommandOptions
): Promise<string> {
  const timeout = resolveTimeoutMs(options);
  return new Promise<string>((resolve, reject) => {
    const child = spawn("git", buildGitArgs(root, args), {
      env: buildGitEnv(env),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = (): void => {
      child.kill();
      const err = new Error(`git ${args.join(" ")} aborted.`);
      err.name = "AbortError";
      finishError(err);
    };
    const timer = timeout
      ? setTimeout(() => {
        child.kill();
        finishError(new Error(`git ${args.join(" ")} timed out after ${timeout}ms`));
      }, timeout)
      : undefined;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", finishError);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks).toString("utf8"));
      } else {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(`git ${args.join(" ")} failed with exit code ${code}${stderr ? `: ${stderr}` : ""}`));
      }
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when git exits early; close handler reports the real error.
    });
    child.stdin.end(input);
  });
}

/** O(1)-append byte queue avoiding O(N^2) Buffer.concat accumulation in streaming parsers. */
class ByteQueue {
  private readonly chunks: Buffer[] = [];
  private headIdx = 0;
  private headOffset = 0;
  private length = 0;

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }

  get size(): number {
    return this.length;
  }

  indexOf(byte: number): number {
    let scanned = 0;
    for (let i = this.headIdx; i < this.chunks.length; i += 1) {
      const chunk = this.chunks[i];
      const start = i === this.headIdx ? this.headOffset : 0;
      const found = chunk.indexOf(byte, start);
      if (found >= 0) return scanned + (found - start);
      scanned += chunk.length - start;
    }
    return -1;
  }

  consume(count: number, out?: Buffer[]): void {
    let remaining = Math.min(count, this.length);
    while (remaining > 0 && this.headIdx < this.chunks.length) {
      const chunk = this.chunks[this.headIdx];
      const available = chunk.length - this.headOffset;
      const take = Math.min(available, remaining);
      if (out) {
        out.push(chunk.subarray(this.headOffset, this.headOffset + take));
      }
      this.headOffset += take;
      this.length -= take;
      remaining -= take;
      if (this.headOffset >= chunk.length) {
        this.headIdx += 1;
        this.headOffset = 0;
      }
    }
    if (this.headIdx > 64 && this.headIdx * 2 >= this.chunks.length) {
      this.chunks.splice(0, this.headIdx);
      this.headIdx = 0;
    }
  }
}

/**
 * Fetches multiple Git objects in a single `git cat-file --batch` subprocess.
 * Objects missing, non-blob, or exceeding `maxBlobBytes` are omitted from the returned map.
 */
export async function readBlobsBatch(
  root: string,
  objectIds: string[],
  maxBlobBytes = 2 * 1024 * 1024,
  options?: GitCommandOptions
): Promise<Map<string, Buffer>> {
  const uniqueIds = [...new Set(objectIds)];
  const result = new Map<string, Buffer>();
  if (uniqueIds.length === 0) return result;
  const timeout = resolveTimeoutMs(options);

  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    const child = spawn("git", buildGitArgs(root, ["cat-file", "--batch"]), {
      env: buildGitEnv(),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stderrChunks: Buffer[] = [];
    const queue = new ByteQueue();
    let idx = 0;
    let remainingBytes = -1; // -1 means expecting a header line
    let skipTrailingNewline = false;
    let collectChunks: Buffer[] | undefined;
    let currentKey: string | undefined;
    let settled = false;

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onAbort = (): void => {
      child.kill();
      const err = new Error("git cat-file --batch aborted.");
      err.name = "AbortError";
      finishError(err);
    };
    const timer = timeout
      ? setTimeout(() => {
        child.kill();
        finishError(new Error(`git cat-file --batch timed out after ${timeout}ms`));
      }, timeout)
      : undefined;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onAbort);
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    const consume = (): void => {
      while (idx < uniqueIds.length) {
        if (skipTrailingNewline) {
          if (queue.size < 1) return;
          queue.consume(1);
          skipTrailingNewline = false;
          idx += 1;
          continue;
        }
        if (remainingBytes >= 0) {
          if (queue.size === 0) return;
          const take = Math.min(remainingBytes, queue.size);
          queue.consume(take, collectChunks);
          remainingBytes -= take;
          if (remainingBytes === 0) {
            if (collectChunks && currentKey !== undefined) {
              result.set(currentKey, Buffer.concat(collectChunks));
            }
            collectChunks = undefined;
            currentKey = undefined;
            remainingBytes = -1;
            skipTrailingNewline = true;
          }
          continue;
        }
        const nl = queue.indexOf(0x0a);
        if (nl < 0) return;
        const headerChunks: Buffer[] = [];
        queue.consume(nl, headerChunks);
        queue.consume(1);
        const header = Buffer.concat(headerChunks).toString("utf8");
        const key = uniqueIds[idx];
        const parts = header.split(" ");
        if (parts.length < 3 || parts[1] === "missing") {
          idx += 1;
          continue;
        }
        const type = parts[1];
        const size = Number.parseInt(parts[2], 10);
        if (!Number.isFinite(size) || size < 0) {
          idx += 1;
          continue;
        }
        remainingBytes = size;
        if (type === "blob" && size <= maxBlobBytes) {
          collectChunks = [];
          currentKey = key;
        } else {
          collectChunks = undefined;
          currentKey = undefined;
        }
        if (remainingBytes === 0) {
          if (collectChunks && currentKey !== undefined) {
            result.set(currentKey, Buffer.alloc(0));
          }
          collectChunks = undefined;
          currentKey = undefined;
          remainingBytes = -1;
          skipTrailingNewline = true;
        }
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      queue.push(chunk);
      consume();
    });
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", finishError);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        consume();
        resolve(result);
      } else {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(`git cat-file --batch failed with exit code ${code}${stderr ? `: ${stderr}` : ""}`));
      }
    });
    child.stdin.on("error", () => {
      // Ignore EPIPE when git exits early; close handler reports the real error.
    });
    child.stdin.end(uniqueIds.join("\n") + "\n");
  });
}

export async function findRepositoryRoot(directory: string): Promise<string> {
  return (await gitText(directory, ["rev-parse", "--show-toplevel"])).trim();
}

export async function optionalHeadSha(root: string): Promise<string | null> {
  try {
    return (await gitText(root, ["rev-parse", "HEAD"])).trim();
  } catch {
    return null;
  }
}
