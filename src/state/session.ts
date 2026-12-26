import fs from "node:fs/promises";
import path from "node:path";
import type { BaselineSnapshot } from "../git/snapshot";

export const SESSION_SCHEMA_VERSION = 1;

export interface ContractAmendment {
  timestamp: string;
  path: string;
  previousTree: string;
  newTree: string;
  reason: string;
}

export interface ContractSession extends BaselineSnapshot {
  schemaVersion?: number;
  activeContract: string;
  originalBaselineTreeHash?: string;
  originalBaselineRef?: string;
  amendedPolicyTreeHash?: string;
  amendedPolicyRef?: string;
  amendments?: ContractAmendment[];
}

export async function readSession(root: string): Promise<ContractSession | undefined> {
  try {
    const raw = await fs.readFile(sessionPath(root), "utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (parseError) {
      throw new Error(`Session state corrupt (.intent/.state.json): ${parseError instanceof Error ? parseError.message : String(parseError)}. Run stop and start to reset.`);
    }
    if (!isContractSession(parsed)) return undefined;
    if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== SESSION_SCHEMA_VERSION) {
      console.warn(
        `[Intent Contract] Session schemaVersion mismatch in .intent/.state.json (found ${parsed.schemaVersion}, expected ${SESSION_SCHEMA_VERSION}). Run stop and start if fields behave unexpectedly.`
      );
    }
    return parsed;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function writeSession(root: string, session: ContractSession): Promise<void> {
  const directory = path.join(root, ".intent");
  await fs.mkdir(directory, { recursive: true });
  const finalPath = sessionPath(root);
  const tmpPath = `${finalPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  const payload: ContractSession = { ...session, schemaVersion: SESSION_SCHEMA_VERSION };
  await fs.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  try {
    await renameWithRetry(tmpPath, finalPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => {});
    throw error;
  }
}

async function renameWithRetry(from: string, to: string, maxAttempts = 5): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await fs.rename(from, to);
      return;
    } catch (error: unknown) {
      const code = typeof error === "object" && error !== null && "code" in error ? (error as { code?: string }).code : undefined;
      if (attempt < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        await new Promise((r) => setTimeout(r, 40 * attempt));
        continue;
      }
      throw error;
    }
  }
}

export async function removeSession(root: string): Promise<void> {
  try {
    await fs.unlink(sessionPath(root));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function sessionPath(root: string): string {
  return path.join(root, ".intent", ".state.json");
}

function isContractSession(value: unknown): value is ContractSession {
  if (typeof value !== "object" || value === null) return false;
  const session = value as Record<string, unknown>;
  return typeof session.activeContract === "string" &&
    typeof session.baselineTreeHash === "string" &&
    (typeof session.headSha === "string" || session.headSha === null) &&
    typeof session.startedAt === "string" &&
    (typeof session.baselineRef === "string" || session.baselineRef === undefined) &&
    (typeof session.originalBaselineTreeHash === "string" || session.originalBaselineTreeHash === undefined) &&
    (typeof session.originalBaselineRef === "string" || session.originalBaselineRef === undefined);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
