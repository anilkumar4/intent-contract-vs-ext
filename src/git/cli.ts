import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function gitText(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const result = await execFileAsync("git", ["-C", root, ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
  return result.stdout;
}

export async function gitBuffer(root: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const result = await execFileAsync("git", ["-C", root, ...args], {
    env: { ...process.env, ...env },
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
  return result.stdout as Buffer;
}

export async function gitStdin(root: string, args: string[], input: string | Buffer, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn("git", ["-C", root, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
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

/**
 * Fetches multiple Git objects in a single `git cat-file --batch` subprocess.
 * Objects missing, non-blob, or exceeding `maxBlobBytes` are omitted from the returned map.
 */
export async function readBlobsBatch(
  root: string,
  objectIds: string[],
  maxBlobBytes = 2 * 1024 * 1024
): Promise<Map<string, Buffer>> {
  const uniqueIds = [...new Set(objectIds)];
  const result = new Map<string, Buffer>();
  if (uniqueIds.length === 0) return result;

  return new Promise<Map<string, Buffer>>((resolve, reject) => {
    const child = spawn("git", ["-C", root, "cat-file", "--batch"], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stderrChunks: Buffer[] = [];
    let pending: Buffer = Buffer.alloc(0);
    let idx = 0;
    let remainingBytes = -1; // -1 means expecting a header line
    let skipTrailingNewline = false;
    let collectChunks: Buffer[] | undefined;
    let currentKey: string | undefined;

    const consume = (): void => {
      while (idx < uniqueIds.length) {
        if (skipTrailingNewline) {
          if (pending.length < 1) return;
          pending = pending.subarray(1);
          skipTrailingNewline = false;
          idx += 1;
          continue;
        }
        if (remainingBytes >= 0) {
          if (pending.length === 0) return;
          const take = Math.min(remainingBytes, pending.length);
          if (collectChunks) {
            collectChunks.push(pending.subarray(0, take));
          }
          pending = pending.subarray(take);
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
        const nl = pending.indexOf(0x0a);
        if (nl < 0) return;
        const header = pending.subarray(0, nl).toString("utf8");
        pending = pending.subarray(nl + 1);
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
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
      consume();
    });
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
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
