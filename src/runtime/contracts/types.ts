import fs from "node:fs/promises";
import path from "node:path";
import type { Contract } from "../../contract/schema";
import type { ArchitectureAnalysis } from "../../detectors/architectureDrift";
import type { Finding, ParsedDiff } from "../../detectors/types";
import type { SnapshotMode } from "../../git/snapshot";
import type { ContractSession } from "../../state/session";
import type { Waiver } from "../../state/waivers";
import { toRepoPath } from "../../util/paths";

export interface ContractSummary {
  path: string;
  yaml: string;
  contract: Contract;
  session: ContractSession;
  activeTiers?: Array<"policy" | "qa" | "task">;
}

export interface CheckTimings {
  snapshotMs: number;
  diffMs: number;
  detectMs: number;
  totalMs: number;
}

export interface VerificationOptions {
  base?: string;
  contractPath?: string;
  index?: boolean;
  revision?: string;
  snapshotMode?: SnapshotMode;
}

export interface VerificationResult {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  findings: Finding[];
  allFindings: Finding[];
  waivers: Map<string, Waiver>;
  remediationInstructions: string;
  diff: ParsedDiff;
  contract: Contract;
  policyTree: string;
  currentTree: string;
  architectureAnalysis: ArchitectureAnalysis;
  timings: CheckTimings;
}

export interface RevertOutOfScopeResult {
  reverted: string[];
  skippedNonScopeFiles: string[];
}

export interface OutOfScopePreview {
  scopeFiles: string[];
  skippedNonScopeFiles: string[];
}

export interface PathPolicyCheck {
  file: string;
  status: "allowed" | "outside_modify" | "read_only" | "high_risk" | "no_session";
  message: string;
}

export interface ArchitectureAuditOptions {
  policyPath?: string;
  saveBaseline?: string;
}

export interface ArchitectureAuditResult {
  passed: boolean;
  errorCount: number;
  warningCount: number;
  contract: Contract;
  policyTree: string;
  analysis: ArchitectureAnalysis;
  savedBaselinePath?: string;
}

export function normalizeContractPath(value: string, root = process.cwd()): string {
  const absolute = path.isAbsolute(value);
  let relative = absolute ? path.relative(root, value) : value;
  relative = toRepoPath(relative);
  if (!relative || relative.startsWith("/") || relative.split("/").some((segment) => segment === "..")) {
    throw new Error("Unsafe repository path: " + value);
  }
  return relative;
}

export function policyTreeHash(session: ContractSession): string {
  return session.amendedPolicyTreeHash ?? session.originalBaselineTreeHash ?? session.baselineTreeHash;
}

export async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }
}
