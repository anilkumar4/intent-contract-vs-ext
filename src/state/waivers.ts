import fs from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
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
  emergency?: boolean;
}

export function formatEmergencyBanner(waivers: Waiver[]): string | undefined {
  const emergency = waivers.filter((w) => w.emergency);
  if (emergency.length === 0) return undefined;
  const tickets = emergency.map((w) => w.ticket ?? "missing-ticket").join(", ");
  return `[BREAK-GLASS EMERGENCY OVERRIDE ACTIVE] ${emergency.length} emergency waiver(s) applied (tickets: ${tickets}). Review and rotate immediately.`;
}

export interface CodeownerRule {
  pattern: string;
  owners: Set<string>;
}

export type CodeownersInput = Set<string> | CodeownerRule[];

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
  codeowners?: CodeownersInput,
  now = Date.now()
): WaiverPolicyCheck {
  const exceptions = contract?.exceptions;
  if (!exceptions) {
    if (waiver.emergency) {
      return { allowed: false, reason: "Emergency break-glass overrides require exceptions.allow_emergency_override: true." };
    }
    return { allowed: true };
  }

  if (waiver.emergency) {
    if (!exceptions.allow_emergency_override) {
      return { allowed: false, reason: "Policy disables break-glass emergency overrides (allow_emergency_override is false)." };
    }
    if (!waiver.ticket || !waiver.ticket.trim()) {
      return { allowed: false, reason: "Break-glass emergency override requires a mandatory ticket ID." };
    }
    if (!waiver.expires_at) {
      return { allowed: false, reason: "Break-glass emergency override requires an explicit short expires_at TTL." };
    }
    const expiryMs = Date.parse(waiver.expires_at);
    const maxEmergencyHours = Math.min(24, exceptions.max_waiver_ttl_hours ?? 24);
    if (Number.isNaN(expiryMs) || expiryMs - now > maxEmergencyHours * 3600_000) {
      return { allowed: false, reason: `Break-glass emergency override TTL cannot exceed ${maxEmergencyHours} hour(s).` };
    }
    if (exceptions.require_ticket_pattern) {
      let pattern: RegExp;
      try {
        pattern = new RegExp(exceptions.require_ticket_pattern);
      } catch {
        return { allowed: false, reason: "Policy require_ticket_pattern is an invalid regex (fail-closed)." };
      }
      if (!pattern.test(waiver.ticket.trim())) {
        return { allowed: false, reason: `Emergency ticket "${waiver.ticket}" does not match ${exceptions.require_ticket_pattern}.` };
      }
    }
    return { allowed: true };
  }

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

  if (exceptions.require_ttl && !waiver.expires_at) {
    return { allowed: false, reason: "Policy requires waivers to define an expires_at TTL." };
  }

  if (exceptions.max_waiver_ttl_hours !== undefined) {
    if (!waiver.expires_at) {
      return {
        allowed: false,
        reason: `Policy limits waiver TTL to ${exceptions.max_waiver_ttl_hours}h; expires_at is required.`
      };
    }
    const expiryMs = Date.parse(waiver.expires_at);
    const grantedMs = Date.parse(waiver.timestamp);
    const maxAllowedMs = exceptions.max_waiver_ttl_hours * 3600_000;
    if (Number.isNaN(expiryMs) || (!Number.isNaN(grantedMs) && expiryMs - grantedMs > maxAllowedMs) || expiryMs - now > maxAllowedMs) {
      return {
        allowed: false,
        reason: `Waiver TTL exceeds policy maximum of ${exceptions.max_waiver_ttl_hours} hour(s).`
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
    const normalized = waiver.approver.trim().toLowerCase().replace(/^@/, "");
    if (!codeowners) {
      return { allowed: false, reason: "Policy requires CODEOWNERS approval, but CODEOWNERS is missing or unavailable (fail-closed)." };
    }
    if (codeowners instanceof Set) {
      if (codeowners.size === 0) {
        return { allowed: false, reason: "Policy requires CODEOWNERS approval, but CODEOWNERS is empty (fail-closed)." };
      }
      if (!codeowners.has(normalized) && !codeowners.has(`@${normalized}`)) {
        return { allowed: false, reason: `Approver "${waiver.approver}" is not listed in CODEOWNERS.` };
      }
    } else {
      if (codeowners.length === 0) {
        return { allowed: false, reason: "Policy requires CODEOWNERS approval, but CODEOWNERS is missing or empty (fail-closed)." };
      }
      const matchedOwners = matchCodeownersForFile(codeowners, finding.file);
      if (matchedOwners.size === 0) {
        return {
          allowed: false,
          reason: `No CODEOWNERS rule matches "${finding.file ?? "<unknown>"}" (fail-closed).`
        };
      }
      if (!matchedOwners.has(normalized) && !matchedOwners.has(`@${normalized}`)) {
        return {
          allowed: false,
          reason: `Approver "${waiver.approver}" is not an authorized CODEOWNER for "${finding.file ?? "<unknown>"}".`
        };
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
  codeowners?: CodeownersInput
): T[] {
  return findings.filter((finding) => {
    const waiver = findWaiverForFinding(finding, waivers);
    if (!waiver || !isWaiverActive(waiver, now)) return true;
    if (contract?.exceptions) {
      return !validateWaiverAgainstPolicy(waiver, finding, contract, codeowners, now).allowed;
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

export async function readCodeownersEntries(root: string): Promise<CodeownerRule[]> {
  for (const rel of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    try {
      const raw = await fs.readFile(path.join(root, rel), "utf8");
      const rules: CodeownerRule[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const cleaned = line.replace(/#.*$/, "").trim();
        if (!cleaned) continue;
        const parts = cleaned.split(/\s+/);
        if (parts.length < 2) continue;
        const pattern = parts[0];
        const owners = new Set<string>();
        for (const token of parts.slice(1)) {
          const normalized = token.trim().toLowerCase();
          if (normalized.startsWith("@") || normalized.includes("@")) {
            owners.add(normalized);
            owners.add(normalized.replace(/^@/, ""));
          }
        }
        if (owners.size > 0) {
          rules.push({ pattern, owners });
        }
      }
      return rules;
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
  }
  return [];
}

export function matchCodeownersForFile(rules: CodeownerRule[], filePath?: string): Set<string> {
  if (!filePath || rules.length === 0) return new Set();
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  let matched = new Set<string>();
  // GitHub CODEOWNERS uses last-matching-pattern-wins semantics.
  for (const rule of rules) {
    if (matchesCodeownerPattern(normalized, rule.pattern)) {
      matched = rule.owners;
    }
  }
  return matched;
}

function matchesCodeownerPattern(file: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().replace(/\\/g, "/");
  if (!pattern) return false;
  if (pattern === "*") return true;
  const anchored = pattern.startsWith("/");
  const stripped = anchored ? pattern.slice(1) : pattern;
  if (stripped.endsWith("/")) {
    const dir = stripped.replace(/\/+$/, "");
    const glob = anchored ? `${dir}/**` : `**/${dir}/**`;
    return picomatch.isMatch(file, glob, { dot: true }) || file.startsWith(`${dir}/`);
  }
  if (anchored || stripped.includes("/")) {
    return picomatch.isMatch(file, stripped, { dot: true })
      || picomatch.isMatch(file, `${stripped}/**`, { dot: true });
  }
  return picomatch.isMatch(file, `**/${stripped}`, { dot: true })
    || picomatch.isMatch(file, stripped, { dot: true });
}

export async function readCodeowners(root: string): Promise<Set<string>> {
  const rules = await readCodeownersEntries(root);
  const owners = new Set<string>();
  for (const rule of rules) {
    for (const owner of rule.owners) owners.add(owner);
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
  await withWaiverLock(root, async () => {
    const existing = await readLocalWaiversOnly(root);
    existing.set(waiver.id, { ...waiver, source: undefined });
    await atomicWriteFile(
      waiverPath(root),
      `${JSON.stringify([...existing.values()].sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`
    );
  });
}

export async function writePrWaiver(root: string, waiver: Waiver): Promise<string> {
  const safeId = waiver.id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "waiver";
  const filePath = path.join(prWaiversDir(root), `${safeId}.yaml`);
  await withWaiverLock(root, async () => {
    const payload = {
      id: waiver.id,
      reason: waiver.reason,
      timestamp: waiver.timestamp,
      ...(waiver.expires_at ? { expires_at: waiver.expires_at } : {}),
      ...(waiver.ticket ? { ticket: waiver.ticket } : {}),
      ...(waiver.approver ? { approver: waiver.approver } : {}),
      ...(waiver.rule ? { rule: waiver.rule } : {})
    };
    await atomicWriteFile(filePath, stringifyYaml(payload));
  });
  return filePath;
}

export async function revokeWaiver(root: string, id: string): Promise<boolean> {
  return withWaiverLock(root, async () => {
    let removed = false;
    const local = await readLocalWaiversOnly(root);
    if (local.delete(id)) {
      await atomicWriteFile(
        waiverPath(root),
        `${JSON.stringify([...local.values()].sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`
      );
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
  });
}

export async function extendWaiverTtl(
  root: string,
  id: string,
  extraHours = 24,
  maxTtlHours?: number
): Promise<Waiver | undefined> {
  if (!Number.isFinite(extraHours) || extraHours <= 0) {
    throw new Error("Extension hours must be a positive number.");
  }
  return withWaiverLock(root, async () => {
    const all = await readWaivers(root);
    const existing = all.get(id);
    if (!existing) return undefined;
    const now = Date.now();
    const baseMs = existing.expires_at && !Number.isNaN(Date.parse(existing.expires_at))
      ? Math.max(now, Date.parse(existing.expires_at))
      : now;
    const newExpiryMs = baseMs + extraHours * 3600_000;
    if (maxTtlHours !== undefined && newExpiryMs - now > maxTtlHours * 3600_000) {
      throw new Error(`Extending waiver "${id}" by ${extraHours}h exceeds policy max_waiver_ttl_hours (${maxTtlHours}h).`);
    }
    const updated: Waiver = {
      ...existing,
      expires_at: new Date(newExpiryMs).toISOString()
    };
    if (existing.source === "pr_yaml") {
      const safeId = updated.id.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 80) || "waiver";
      const filePath = path.join(prWaiversDir(root), `${safeId}.yaml`);
      const payload = {
        id: updated.id,
        reason: updated.reason,
        timestamp: updated.timestamp,
        expires_at: updated.expires_at,
        ...(updated.ticket ? { ticket: updated.ticket } : {}),
        ...(updated.approver ? { approver: updated.approver } : {}),
        ...(updated.rule ? { rule: updated.rule } : {})
      };
      await atomicWriteFile(filePath, stringifyYaml(payload));
    } else {
      const local = await readLocalWaiversOnly(root);
      local.set(updated.id, { ...updated, source: undefined });
      await atomicWriteFile(
        waiverPath(root),
        `${JSON.stringify([...local.values()].sort((a, b) => a.id.localeCompare(b.id)), null, 2)}\n`
      );
    }
    return updated;
  });
}

async function atomicWriteFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, content, "utf8");
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await fs.rename(tmpPath, filePath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY" || code === "EACCES") && attempt < 4) {
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
        continue;
      }
      await fs.rm(tmpPath, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

async function withWaiverLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = path.join(root, ".intent");
  await fs.mkdir(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, ".waivers.lock");
  const deadline = Date.now() + 10_000;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await fs.open(lockFile, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }), "utf8");
      await handle.close();
      acquired = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw error;
      try {
        const stat = await fs.stat(lockFile);
        if (Date.now() - stat.mtimeMs > 30_000) {
          await fs.rm(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for waiver lock (.intent/.waivers.lock).");
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lockFile, { force: true }).catch(() => undefined);
  }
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
