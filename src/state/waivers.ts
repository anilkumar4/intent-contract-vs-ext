import fs from "node:fs/promises";
import path from "node:path";

export interface Waiver {
  id: string;
  reason: string;
  timestamp: string;
  expires_at?: string;
}

export function isWaiverActive(waiver: Waiver, now = Date.now()): boolean {
  if (!waiver.expires_at) return true;
  const expiry = Date.parse(waiver.expires_at);
  if (Number.isNaN(expiry)) return false;
  return now < expiry;
}

export function findWaiverForFinding<T extends { id: string; legacyId?: string }>(
  finding: T,
  waivers: Map<string, Waiver>
): Waiver | undefined {
  return waivers.get(finding.id) ?? (finding.legacyId ? waivers.get(finding.legacyId) : undefined);
}

export function filterActiveFindings<T extends { id: string; legacyId?: string }>(
  findings: T[],
  waivers: Map<string, Waiver>,
  now = Date.now()
): T[] {
  return findings.filter((finding) => {
    const waiver = findWaiverForFinding(finding, waivers);
    return !waiver || !isWaiverActive(waiver, now);
  });
}

export async function readWaivers(root: string): Promise<Map<string, Waiver>> {
  const filePath = waiverPath(root);
  try {
    const content = await fs.readFile(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (parseError) {
      throw new Error(`Failed to parse .intent/waivers.json: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
    }
    if (!Array.isArray(parsed)) return new Map();
    const waivers = new Map<string, Waiver>();
    for (const item of parsed) {
      if (isWaiver(item)) waivers.set(item.id, item);
    }
    return waivers;
  } catch (error) {
    if (isMissing(error)) return new Map();
    throw error;
  }
}

export async function readWaiversForContract(
  root: string,
  allowExceptions: boolean,
  includeExpired = false
): Promise<Map<string, Waiver>> {
  if (!allowExceptions) return new Map();
  const all = await readWaivers(root);
  if (includeExpired) return all;
  const active = new Map<string, Waiver>();
  const now = Date.now();
  for (const [id, waiver] of all) {
    if (isWaiverActive(waiver, now)) {
      active.set(id, waiver);
    }
  }
  return active;
}

export async function addWaiver(root: string, waiver: Waiver): Promise<void> {
  const waivers = await readWaivers(root);
  waivers.set(waiver.id, waiver);
  await fs.mkdir(path.dirname(waiverPath(root)), { recursive: true });
  await fs.writeFile(waiverPath(root), `${JSON.stringify([...waivers.values()].sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`, "utf8");
}

function waiverPath(root: string): string {
  return path.join(root, ".intent", "waivers.json");
}

function isWaiver(value: unknown): value is Waiver {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  const validBase = (
    typeof candidate.id === "string" &&
    candidate.id.trim().length > 0 &&
    typeof candidate.reason === "string" &&
    candidate.reason.trim().length > 0 &&
    typeof candidate.timestamp === "string" &&
    !Number.isNaN(Date.parse(candidate.timestamp))
  );
  if (!validBase) return false;
  if (candidate.expires_at !== undefined) {
    if (typeof candidate.expires_at !== "string" || Number.isNaN(Date.parse(candidate.expires_at))) {
      return false;
    }
  }
  return true;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
