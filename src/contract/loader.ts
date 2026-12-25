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
import { gitBuffer } from "../git/cli";

export async function loadContract(filePath: string): Promise<Contract> {
  const source = await fs.readFile(filePath, "utf8");
  return parseContract(source, path.basename(filePath));
}

export function parsePolicyDocument(source: string, fileName = "contract.yaml"): RawPolicyDocument {
  let value: unknown;
  try {
    value = parse(source);
  } catch (error) {
    throw new Error(`Invalid YAML in ${fileName}: ${errorMessage(error)}`);
  }
  const result = contractSchema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "contract"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid contract in ${fileName}: ${details}`);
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
  const taskDoc = parsePolicyDocument(contractYaml, contractFile);
  const tier1 = await readTierFromTree(root, policyTree, TIER1_POLICY_PATHS, contractFile);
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

async function readTierFromTree(
  root: string,
  policyTree: string,
  candidates: readonly string[],
  activeContractFile: string
): Promise<{ path: string; document: RawPolicyDocument } | undefined> {
  const normalizedActive = activeContractFile.replace(/\\/g, "/");
  for (const candidate of candidates) {
    if (candidate === normalizedActive) return undefined;
    try {
      const buffer = await gitBuffer(root, ["cat-file", "blob", `${policyTree}:${candidate}`]);
      const document = parsePolicyDocument(buffer.toString("utf8"), candidate);
      if (document.tier === "policy" || document.tier === "qa" || candidate.includes("policy.") || candidate.includes("qa.")) {
        return { path: candidate, document };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function loadEffectiveContractFromDisk(root: string, contractFilePath: string): Promise<MergedPolicyResult> {
  const relative = path.relative(root, contractFilePath).replace(/\\/g, "/");
  const taskDoc = parsePolicyDocument(await fs.readFile(contractFilePath, "utf8"), relative);
  const tier1 = await readTierFromDisk(root, TIER1_POLICY_PATHS, relative);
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
      if (document.tier === "policy" || document.tier === "qa" || candidate.includes("policy.") || candidate.includes("qa.")) {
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
