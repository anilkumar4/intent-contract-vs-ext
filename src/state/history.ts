import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_MAX_HISTORY_BYTES = 5 * 1024 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;

export interface DriftHistoryEntry {
  timestamp: string;
  contractName: string;
  errorCount: number;
  warningCount: number;
  waiverCount: number;
  archViolationCount: number;
  frozenDebtCount: number;
  totalMs?: number;
}

export interface DriftHistorySummary {
  count: number;
  avgErrors: number;
  avgWarnings: number;
  totalWaiversSeen: number;
  latestArchDebt: number;
}

export function historyFilePath(root: string): string {
  return path.join(root, ".intent", "history.jsonl");
}

function resolveMaxHistoryBytes(): number {
  const envVal = Number(process.env.INTENT_CONTRACT_HISTORY_MAX_BYTES);
  return Number.isFinite(envVal) && envVal > 0 ? envVal : DEFAULT_MAX_HISTORY_BYTES;
}

async function withHistoryLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const dir = path.join(root, ".intent");
  await fs.mkdir(dir, { recursive: true });
  const lockFile = path.join(dir, ".history.lock");
  const deadline = Date.now() + 5_000;
  let handle: fs.FileHandle | undefined;
  while (Date.now() < deadline) {
    try {
      handle = await fs.open(lockFile, "wx");
      break;
    } catch (err: unknown) {
      if (typeof err === "object" && err !== null && "code" in err && ["EEXIST", "EPERM", "EBUSY"].includes((err as { code: string }).code)) {
        const stat = await fs.stat(lockFile).catch(() => undefined);
        if (stat && Date.now() - stat.mtimeMs > 15_000) {
          await fs.unlink(lockFile).catch(() => {});
          continue;
        }
        await new Promise((r) => setTimeout(r, 25));
        continue;
      }
      throw err;
    }
  }
  try {
    return await fn();
  } finally {
    if (handle) {
      await handle.close().catch(() => {});
      await fs.unlink(lockFile).catch(() => {});
    }
  }
}

export async function appendHistoryEntry(
  root: string,
  entry: DriftHistoryEntry,
  maxBytes = resolveMaxHistoryBytes()
): Promise<string> {
  const filePath = historyFilePath(root);
  return withHistoryLock(root, async () => {
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (stat && stat.size >= maxBytes) {
      await fs.rename(filePath, `${filePath}.1`).catch(() => {});
    }
    await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
    return filePath;
  });
}

export async function readHistoryEntries(root: string, limit = 100): Promise<DriftHistoryEntry[]> {
  const filePath = historyFilePath(root);
  const raw = limit > 0 ? await readTailText(filePath, limit) : await readFullText(filePath);
  if (raw === undefined) return [];
  const entries: DriftHistoryEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as DriftHistoryEntry;
      if (parsed && typeof parsed.timestamp === "string" && typeof parsed.errorCount === "number") {
        entries.push(parsed);
      }
    } catch {
      continue;
    }
  }
  return limit > 0 ? entries.slice(-limit) : entries;
}

async function readFullText(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function readTailText(filePath: string, targetLines: number): Promise<string | undefined> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (stat.size === 0) return "";
    let pos = stat.size;
    let newlineCount = 0;
    const chunks: Buffer[] = [];
    while (pos > 0 && newlineCount <= targetLines) {
      const readLen = Math.min(TAIL_CHUNK_BYTES, pos);
      pos -= readLen;
      const buf = Buffer.allocUnsafe(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, pos);
      const slice = bytesRead === readLen ? buf : buf.subarray(0, bytesRead);
      chunks.unshift(slice);
      for (let i = 0; i < slice.length; i += 1) {
        if (slice[i] === 0x0a) newlineCount += 1;
      }
    }
    const text = Buffer.concat(chunks).toString("utf8");
    // Drop the potentially truncated first line if we stopped mid-file.
    if (pos > 0) {
      const firstNl = text.indexOf("\n");
      return firstNl >= 0 ? text.slice(firstNl + 1) : text;
    }
    return text;
  } finally {
    await handle.close().catch(() => {});
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export function summarizeHistory(entries: DriftHistoryEntry[]): DriftHistorySummary {
  if (entries.length === 0) {
    return { count: 0, avgErrors: 0, avgWarnings: 0, totalWaiversSeen: 0, latestArchDebt: 0 };
  }
  const sumErrors = entries.reduce((sum, e) => sum + e.errorCount, 0);
  const sumWarnings = entries.reduce((sum, e) => sum + e.warningCount, 0);
  const totalWaivers = entries.reduce((sum, e) => sum + e.waiverCount, 0);
  const latest = entries[entries.length - 1];
  return {
    count: entries.length,
    avgErrors: Number((sumErrors / entries.length).toFixed(2)),
    avgWarnings: Number((sumWarnings / entries.length).toFixed(2)),
    totalWaiversSeen: totalWaivers,
    latestArchDebt: latest.frozenDebtCount + latest.archViolationCount
  };
}
