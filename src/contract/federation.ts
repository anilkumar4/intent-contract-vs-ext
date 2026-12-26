import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { contractSchema, type RawPolicyDocument } from "./schema";
import { gitBuffer } from "../git/cli";

export interface PolicyLockFile {
  version: 1;
  locked: Record<string, string>;
}

const MAX_EXTENDS_DEPTH = 5;
const POLICY_LOCK_RELATIVE = ".intent/policy.lock.json";

export function sha256Hex(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

export async function readPolicyLockfile(root: string): Promise<PolicyLockFile | undefined> {
  try {
    const raw = await fs.readFile(path.join(root, POLICY_LOCK_RELATIVE), "utf8");
    const parsed = JSON.parse(raw) as Partial<PolicyLockFile>;
    if (parsed && parsed.version === 1 && parsed.locked && typeof parsed.locked === "object") {
      return { version: 1, locked: { ...parsed.locked } };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function writePolicyLockfile(root: string, locked: Record<string, string>): Promise<string> {
  const filePath = path.join(root, POLICY_LOCK_RELATIVE);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(locked).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = locked[key];
  }
  const payload: PolicyLockFile = { version: 1, locked: sorted };
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return filePath;
}

function resolveExtendTarget(root: string, basePolicyPath: string, ref: string): string {
  const trimmed = ref.trim();
  if (/^(?:https?|oci|git\+https|ssh):/i.test(trimmed)) {
    throw new Error(`Remote policy extends "${trimmed}" requires a pinned local mirror in offline mode.`);
  }
  const baseDir = path.posix.dirname(basePolicyPath.replace(/\\/g, "/"));
  const joined = path.posix.normalize(trimmed.startsWith("/") ? trimmed.slice(1) : path.posix.join(baseDir, trimmed));
  if (!joined || joined.startsWith("..") || path.posix.isAbsolute(joined)) {
    throw new Error(`Unsafe policy extends path escaping repository: "${ref}"`);
  }
  const abs = path.resolve(root, joined);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Unsafe policy extends path escaping repository: "${ref}"`);
  }
  return joined;
}

function parseDoc(source: string, fileName: string): RawPolicyDocument {
  const raw = parseYaml(source);
  const parsed = contractSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".") || "policy"}: ${i.message}`).join("; ");
    throw new Error(`Invalid extended policy ${fileName}: ${details}`);
  }
  return parsed.data;
}

function verifyLockDigest(targetPath: string, content: string, lockfile: PolicyLockFile | undefined): void {
  if (!lockfile) return;
  const expected = lockfile.locked[targetPath];
  if (!expected) {
    throw new Error(`Extended policy "${targetPath}" is missing from ${POLICY_LOCK_RELATIVE} (fail-closed).`);
  }
  const actual = sha256Hex(content);
  if (actual !== expected.toLowerCase()) {
    throw new Error(`Extended policy "${targetPath}" SHA-256 mismatch (expected ${expected}, got ${actual}).`);
  }
}

export async function resolveExtendsFromDisk(
  root: string,
  basePath: string,
  document: RawPolicyDocument,
  seen = new Set<string>(),
  depth = 0
): Promise<Array<{ path: string; document: RawPolicyDocument }>> {
  const refs = document.extends ?? [];
  if (refs.length === 0) return [];
  if (depth >= MAX_EXTENDS_DEPTH) {
    throw new Error(`Policy extends depth limit (${MAX_EXTENDS_DEPTH}) exceeded at ${basePath}.`);
  }
  const lockfile = await readPolicyLockfile(root);
  const results: Array<{ path: string; document: RawPolicyDocument }> = [];
  for (const ref of refs) {
    const targetPath = resolveExtendTarget(root, basePath, ref);
    if (seen.has(targetPath)) {
      throw new Error(`Circular policy extends detected involving "${targetPath}".`);
    }
    seen.add(targetPath);
    const content = await fs.readFile(path.join(root, targetPath), "utf8");
    verifyLockDigest(targetPath, content, lockfile);
    const child = parseDoc(content, targetPath);
    const nested = await resolveExtendsFromDisk(root, targetPath, child, seen, depth + 1);
    results.push(...nested, { path: targetPath, document: child });
  }
  return results;
}

export async function resolveExtendsFromTree(
  root: string,
  policyTree: string,
  basePath: string,
  document: RawPolicyDocument,
  seen = new Set<string>(),
  depth = 0
): Promise<Array<{ path: string; document: RawPolicyDocument }>> {
  const refs = document.extends ?? [];
  if (refs.length === 0) return [];
  if (depth >= MAX_EXTENDS_DEPTH) {
    throw new Error(`Policy extends depth limit (${MAX_EXTENDS_DEPTH}) exceeded at ${basePath}.`);
  }
  let lockfile: PolicyLockFile | undefined;
  try {
    const lockBuf = await gitBuffer(root, ["cat-file", "blob", `${policyTree}:${POLICY_LOCK_RELATIVE}`]);
    const parsed = JSON.parse(lockBuf.toString("utf8")) as Partial<PolicyLockFile>;
    if (parsed && parsed.version === 1 && parsed.locked && typeof parsed.locked === "object") {
      lockfile = { version: 1, locked: { ...parsed.locked } };
    }
  } catch {
    lockfile = undefined;
  }
  const results: Array<{ path: string; document: RawPolicyDocument }> = [];
  for (const ref of refs) {
    const targetPath = resolveExtendTarget(root, basePath, ref);
    if (seen.has(targetPath)) {
      throw new Error(`Circular policy extends detected involving "${targetPath}".`);
    }
    seen.add(targetPath);
    const content = (await gitBuffer(root, ["cat-file", "blob", `${policyTree}:${targetPath}`])).toString("utf8");
    verifyLockDigest(targetPath, content, lockfile);
    const child = parseDoc(content, targetPath);
    const nested = await resolveExtendsFromTree(root, policyTree, targetPath, child, seen, depth + 1);
    results.push(...nested, { path: targetPath, document: child });
  }
  return results;
}
