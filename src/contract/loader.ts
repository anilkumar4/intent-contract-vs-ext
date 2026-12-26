import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import {
  contractSchema,
  normalizeTaskContract,
  type Contract,
  type RawPolicyDocument
} from "./schema";
import {
  mergePolicyStack,
  TIER1_POLICY_PATHS,
  TIER2_QA_PATHS,
  type MergedPolicyResult,
  type PolicyStack
} from "./merger";
import { findPackagePolicyCandidates } from "../detectors/monorepo";
import { resolveExtendsFromDisk, resolveExtendsFromTree } from "./federation";
import { gitBuffer } from "../git/cli";

export class PolicyParseError extends Error {
  public readonly fileName: string;

  constructor(fileName: string, message: string) {
    super(message);
    this.name = "PolicyParseError";
    this.fileName = fileName;
  }
}

export async function loadContract(filePath: string): Promise<Contract> {
  const source = await fs.readFile(filePath, "utf8");
  return parseContract(source, path.basename(filePath));
}

export function parsePolicyDocument(source: string, fileName = "contract.yaml"): RawPolicyDocument {
  let value: unknown;
  try {
    value = parse(source);
  } catch (error) {
    throw new PolicyParseError(fileName, `Invalid YAML in ${fileName}: ${errorMessage(error)}`);
  }
  const result = contractSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "contract"}: ${issue.message}`)
      .join("; ");
    throw new PolicyParseError(fileName, `Invalid contract in ${fileName}: ${details}`);
  }
  return result.data;
}

export function parseContract(source: string, fileName = "contract.yaml"): Contract {
  return normalizeTaskContract(parsePolicyDocument(source, fileName));
}

export async function loadEffectiveContractFromTree(
  root: string,
  policyTree: string,
  contractFile: string,
  contractYaml: string
): Promise<MergedPolicyResult> {
  const rawTaskDoc = parsePolicyDocument(contractYaml, contractFile);
  const taskExtends = await resolveExtendsFromTree(root, policyTree, contractFile, rawTaskDoc);
  const taskDoc = foldExtendedDocs(rawTaskDoc, taskExtends);
  const rootTier1 = await readTierFromTree(root, policyTree, TIER1_POLICY_PATHS, contractFile);
  const extendedRootTier1 = rootTier1
    ? { path: rootTier1.path, document: foldExtendedDocs(rootTier1.document, await resolveExtendsFromTree(root, policyTree, rootTier1.path, rootTier1.document)) }
    : undefined;
  const packageCandidates = await findPackagePolicyCandidates(root, contractFile);
  const pkgTier1 = packageCandidates.length > 0
    ? await readTierFromTree(root, policyTree, packageCandidates, contractFile)
    : undefined;
  const tier1 = resolveEffectiveTier1(extendedRootTier1, pkgTier1);
  const tier2 = await readTierFromTree(root, policyTree, TIER2_QA_PATHS, contractFile);
  const stack: PolicyStack = {
    ...(tier1 ? { tier1 } : {}),
    ...(tier2 ? { tier2 } : {}),
    tier3: { path: contractFile, document: taskDoc }
  };
  if (!tier1 && !tier2) {
    return {
      contract: normalizeTaskContract(taskDoc),
      activeTiers: ["task"],
      warnings: []
    };
  }
  return mergePolicyStack(stack);
}

function foldExtendedDocs(
  doc: RawPolicyDocument,
  extended: Array<{ path: string; document: RawPolicyDocument }>
): RawPolicyDocument {
  if (extended.length === 0) return doc;
  let base: RawPolicyDocument = extended[0].document;
  for (let i = 1; i < extended.length; i += 1) {
    const merged = mergePolicyStack({
      tier1: { path: extended[i - 1].path, document: base },
      tier3: extended[i]
    });
    const { _guards: _ignored, ...clean } = merged.contract;
    base = { ...clean, tier: base.tier ?? "policy" };
  }
  const merged = mergePolicyStack({
    tier1: { path: extended[extended.length - 1].path, document: base },
    tier3: { path: doc.name, document: doc }
  });
  const { _guards: _ignored, ...clean } = merged.contract;
  return { ...clean, tier: doc.tier };
}

function resolveEffectiveTier1(
  rootTier1: { path: string; document: RawPolicyDocument } | undefined,
  pkgTier1: { path: string; document: RawPolicyDocument } | undefined
): { path: string; document: RawPolicyDocument } | undefined {
  if (!rootTier1) return pkgTier1;
  if (!pkgTier1) return rootTier1;
  // Monotonically tighten root org policy with the nested package policy.
  const merged = mergePolicyStack({
    tier1: rootTier1,
    tier3: pkgTier1
  });
  const { _guards: _ignored, ...cleanContract } = merged.contract;
  return {
    path: pkgTier1.path,
    document: { ...cleanContract, tier: "policy" }
  };
}

function isCanonicalTierPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/");
  return (TIER1_POLICY_PATHS as readonly string[]).includes(normalized)
    || (TIER2_QA_PATHS as readonly string[]).includes(normalized);
}

function isMissingGitBlobError(error: unknown): boolean {
  const msg = errorMessage(error);
  return /does not exist in|Not a valid object name|exists on disk, but not in|fatal: Path '.*' does not exist/i.test(msg);
}

async function readTierFromTree(
  root: string,
  policyTree: string,
  candidates: readonly string[],
  activeContractFile: string
): Promise<{ path: string; document: RawPolicyDocument } | undefined> {
  const normalizedActive = activeContractFile.replace(/\\/g, "/");
  for (const candidate of candidates) {
    if (candidate === normalizedActive) return undefined;
    let buffer: Buffer;
    try {
      buffer = await gitBuffer(root, ["cat-file", "blob", `${policyTree}:${candidate}`]);
    } catch (error) {
      if (isMissingGitBlobError(error)) continue;
      throw error;
    }
    const document = parsePolicyDocument(buffer.toString("utf8"), candidate);
    if (document.tier === "policy" || document.tier === "qa" || isCanonicalTierPath(candidate)) {
      return { path: candidate, document };
    }
  }
  return undefined;
}

export async function loadEffectiveContractFromDisk(root: string, contractFilePath: string): Promise<MergedPolicyResult> {
  const relative = path.relative(root, contractFilePath).replace(/\\/g, "/");
  const rawTaskDoc = parsePolicyDocument(await fs.readFile(contractFilePath, "utf8"), relative);
  const taskDoc = foldExtendedDocs(rawTaskDoc, await resolveExtendsFromDisk(root, relative, rawTaskDoc));
  const rootTier1 = await readTierFromDisk(root, TIER1_POLICY_PATHS, relative);
  const extendedRootTier1 = rootTier1
    ? { path: rootTier1.path, document: foldExtendedDocs(rootTier1.document, await resolveExtendsFromDisk(root, rootTier1.path, rootTier1.document)) }
    : undefined;
  const packageCandidates = await findPackagePolicyCandidates(root, relative);
  const pkgTier1 = packageCandidates.length > 0
    ? await readTierFromDisk(root, packageCandidates, relative)
    : undefined;
  const tier1 = resolveEffectiveTier1(extendedRootTier1, pkgTier1);
  const tier2 = await readTierFromDisk(root, TIER2_QA_PATHS, relative);
  if (!tier1 && !tier2) {
    return {
      contract: normalizeTaskContract(taskDoc),
      activeTiers: ["task"],
      warnings: []
    };
  }
  return mergePolicyStack({
    ...(tier1 ? { tier1 } : {}),
    ...(tier2 ? { tier2 } : {}),
    tier3: { path: relative, document: taskDoc }
  });
}

async function readTierFromDisk(
  root: string,
  candidates: readonly string[],
  activeContractRelative: string
): Promise<{ path: string; document: RawPolicyDocument } | undefined> {
  for (const candidate of candidates) {
    if (candidate === activeContractRelative) return undefined;
    try {
      const raw = await fs.readFile(path.join(root, candidate), "utf8");
      const document = parsePolicyDocument(raw, candidate);
      if (document.tier === "policy" || document.tier === "qa" || isCanonicalTierPath(candidate)) {
        return { path: candidate, document };
      }
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
  }
  return undefined;
}

export async function discoverContracts(root: string): Promise<string[]> {
  const directory = path.join(root, ".intent");
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const files = entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => path.join(directory, entry.name))
    .sort((a, b) => a.localeCompare(b));

  const taskContracts: string[] = [];
  for (const file of files) {
    const relative = path.relative(root, file).replace(/\\/g, "/");
    if (isCanonicalTierPath(relative)) continue;
    try {
      const raw = await fs.readFile(file, "utf8");
      const doc = parse(raw) as Record<string, unknown> | null;
      if (doc && typeof doc === "object" && (doc.tier === "policy" || doc.tier === "qa")) {
        continue;
      }
    } catch {
      // Keep invalid files discoverable so error reporting surfaces them clearly.
    }
    taskContracts.push(file);
  }
  return taskContracts;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
