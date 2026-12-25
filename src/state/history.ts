import fs from "node:fs/promises";
import path from "node:path";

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

export async function appendHistoryEntry(root: string, entry: DriftHistoryEntry): Promise<string> {
  const filePath = historyFilePath(root);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.appendFile(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return filePath;
}

export async function readHistoryEntries(root: string, limit = 100): Promise<DriftHistoryEntry[]> {
  const filePath = historyFilePath(root);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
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
