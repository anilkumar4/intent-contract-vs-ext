import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { Contract } from "../detectors/types";

export interface Waiver {
  id: string;
  reason: string;
  timestamp: string;
  expires_at?: string;
  ticket?: string;
  approver?: string;
  rule?: string;
  source?: "local" | "pr_yaml";
}

export interface WaiverPolicyCheck {
  allowed: boolean;
  reason?: string;
}

export function isWaiverActive(waiver: Waiver, now = Date.now()): boolean {
  if (!waiver.expires_at) return true;
  const expiry = Date.parse(waiver.expires_at);
  if (Number.isNaN(expiry)) return false;
  return now < expiry;
}

export function validateWaiverAgainstPolicy(
  waiver: Waiver,
  finding: { rule?: string; detector?: string; file?: string },
  contract?: Contract,
  codeowners?: Set<string>
): WaiverPolicyCheck {
  const exceptions = contract?.exceptions;
  if (!exceptions) return { allowed: true };

  const ruleKeys = [finding.rule, waiver.rule, finding.detector].filter((v): v is string => Boolean(v));
  const nonWaivable = new Set(exceptions.non_waivable_rules ?? []);
  const blockedRule = ruleKeys.find((key) => nonWaivable.has(key));
  if (blockedRule) {
    return { allowed: false, reason: `Rule "${blockedRule}" is marked non-waivable by policy.` };
  }

  if (exceptions.waivable_rules && exceptions.waivable_rules.length > 0) {
    const waivable = new Set(exceptions.waivable_rules);
    const matched = ruleKeys.some((key) => waivable.has(key));
    if (!matched) {
      return {
        allowed: false,
        reason: `Finding rule (${ruleKeys.join("/") || "unknown"}) is not in exceptions.waivable_rules.`
      };
    }
  }

  if (exceptions.require_ticket_pattern) {
    if (!waiver.ticket || !waiver.ticket.trim()) {
      return { allowed: false, reason: `Policy requires a ticket matching ${exceptions.require_ticket_pattern}.` };
    }
    let pattern: RegExp;
    try {
      pattern = new RegExp(exceptions.require_ticket_pattern);
    } catch {
      return { allowed: false, reason: "Policy require_ticket_pattern is an invalid regex (fail-closed)." };
    }
    if (!pattern.test(waiver.ticket.trim())) {
      return { allowed: false, reason: `Ticket "${waiver.ticket}" does not match required pattern ${exceptions.require_ticket_pattern}.` };
    }
  }

  if (exceptions.require_approver_codeowners) {
    if (!waiver.approver || !waiver.approver.trim()) {
      return { allowed: false, reason: "Policy requires an approver listed in CODEOWNERS." };
    }
    if (codeowners && codeowners.size > 0) {
      const normalized = waiver.approver.trim().toLowerCase().replace(/^@/, "");
      const ok = codeowners.has(normalized) || codeowners.has(`@${normalized}`);
      if (!ok) {
        return { allowed: false, reason: `Approver "${waiver.approver}" is not listed in CODEOWNERS.` };
      }
    }
  }

  return { allowed: true };
}

export function findWaiverForFinding<T extends { id: string; legacyId?: string }>(
  finding: T,
  waivers: Map<string, Waiver>
): Waiver | undefined {
  return waivers.get(finding.id) ?? (finding.legacyId ? waivers.get(finding.legacyId) : undefined);
}

export function filterActiveFindings<T extends { id: string; legacyId?: string; rule?: string; detector?: string; file?: string }>(
  findings: T[],
  waivers: Map<string, Waiver>,
  now = Date.now(),
  contract?: Contract,
  codeowners?: Set<string>
): T[] {
  return findings.filter((finding) => {
    const waiver = findWaiverForFinding(finding, waivers);
    if (!waiver || !isWaiverActive(waiver, now)) return true;
    if (contract?.exceptions) {
      return !validateWaiverAgainstPolicy(waiver, finding, contract, codeowners).allowed;
    }
    return false;
  });
}

export async function readWaivers(root: string): Promise<Map<string, Waiver>> {
  const waivers = new Map<string, Waiver>();

  // 1. Load local .intent/waivers.json
  const filePath = waiverPath(root);
  try {
    const content = await fs.readFile(filePath, "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch (parseError) {
      throw new Error(`Failed to parse .intent/waivers.json: ${parseError instanceof Error ? parseError.message : String(parseError)}`);
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (isWaiver(item)) waivers.set(item.id, { ...item, source: "local" });
      }
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  // 2. Load git-tracked PR waiver files in .intent/waivers/*.yaml (override local entries with same id)
  const dirPath = prWaiversDir(root);
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile() || !/\.ya?ml$/i.test(entry.name)) continue;
      const raw = await fs.readFile(path.join(dirPath, entry.name), "utf8");
      const parsed = parseYaml(raw) as unknown;
      if (isWaiver(parsed)) {
        waivers.set(parsed.id, { ...parsed, source: "pr_yaml" });
      }
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  return waivers;
}

export async function readCodeowners(root: string): Promise<Set<string>> {
  const owners = new Set<string>();
  for (const rel of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    try {
      const raw = await fs.readFile(path.join(root, rel), "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const cleaned = line.replace(/#.*$/, "").trim();
        if (!cleaned) continue;
        const parts = cleaned.split(/\s+/);
        for (const token of parts.slice(1)) {
          const normalized = token.trim().toLowerCase();
          if (normalized.startsWith("@") || normalized.includes("@")) {
            owners.add(normalized);
            owners.add(normalized.replace(/^@/, ""));
          }
        }
      }
      if (owners.size > 0) return owners;
    } catch {
      continue;
    }
  }
  return owners;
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
  const existing = await readLocalWaiversOnly(root);
  existing.set(waiver.id, { ...waiver, source: undefined });
  await fs.mkdir(path.dirname(waiverPath(root)), { recursive: true });
  await fs.writeFile(waiverPath(root), `${JSON.stringify([...existing.values()].sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`, "utf8");
}

export async function writePrWaiver(root: string, waiver: Waiver): Promise<string> {
  const safeId = waiver.id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "waiver";
  const filePath = path.join(prWaiversDir(root), `${safeId}.yaml`);
  await fs.mkdir(prWaiversDir(root), { recursive: true });
  const payload = {
    id: waiver.id,
    reason: waiver.reason,
    timestamp: waiver.timestamp,
    ...(waiver.expires_at ? { expires_at: waiver.expires_at } : {}),
    ...(waiver.ticket ? { ticket: waiver.ticket } : {}),
    ...(waiver.approver ? { approver: waiver.approver } : {}),
    ...(waiver.rule ? { rule: waiver.rule } : {})
  };
  await fs.writeFile(filePath, stringifyYaml(payload), "utf8");
  return filePath;
}

export async function revokeWaiver(root: string, id: string): Promise<boolean> {
  let removed = false;
  const local = await readLocalWaiversOnly(root);
  if (local.delete(id)) {
    await fs.mkdir(path.dirname(waiverPath(root)), { recursive: true });
    await fs.writeFile(waiverPath(root), `${JSON.stringify([...local.values()].sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`, "utf8");
    removed = true;
  }
  const safeId = id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "waiver";
  try {
    await fs.unlink(path.join(prWaiversDir(root), `${safeId}.yaml`));
    removed = true;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  return removed;
}

export async function extendWaiverTtl(root: string, id: string, extraHours = 24): Promise<Waiver | undefined> {
  const all = await readWaivers(root);
  const existing = all.get(id);
  if (!existing) return undefined;
  const baseMs = existing.expires_at && !Number.isNaN(Date.parse(existing.expires_at))
    ? Math.max(Date.now(), Date.parse(existing.expires_at))
    : Date.now();
  const updated: Waiver = {
    ...existing,
    expires_at: new Date(baseMs + extraHours * 3600_000).toISOString()
  };
  if (existing.source === "pr_yaml") {
    await writePrWaiver(root, updated);
  } else {
    await addWaiver(root, updated);
  }
  return updated;
}

async function readLocalWaiversOnly(root: string): Promise<Map<string, Waiver>> {
  try {
    const content = await fs.readFile(waiverPath(root), "utf8");
    const parsed = JSON.parse(content) as unknown;
    if (!Array.isArray(parsed)) return new Map();
    const map = new Map<string, Waiver>();
    for (const item of parsed) {
      if (isWaiver(item)) map.set(item.id, item);
    }
    return map;
  } catch (error) {
    if (isMissing(error)) return new Map();
    throw error;
  }
}

function waiverPath(root: string): string {
  return path.join(root, ".intent", "waivers.json");
}

function prWaiversDir(root: string): string {
  return path.join(root, ".intent", "waivers");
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
  if (candidate.ticket !== undefined && typeof candidate.ticket !== "string") return false;
  if (candidate.approver !== undefined && typeof candidate.approver !== "string") return false;
  if (candidate.rule !== undefined && typeof candidate.rule !== "string") return false;
  return true;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
