import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { type Waiver, isMissing, isWaiver, isWaiverActive, prWaiversDir, waiverPath } from "./types";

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
