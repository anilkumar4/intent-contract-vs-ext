import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import {
  discoverContracts,
  loadContract,
  loadEffectiveContractFromDisk,
  loadEffectiveContractFromTree
} from "../contract/loader";
import { ensureIntentMetadataIgnored } from "../contract/template";
import { detectFindingsForWorkspaceDetailed } from "../detectors";
import { auditArchitecture as runArchitectureAudit, type ArchitectureAnalysis } from "../detectors/architectureDrift";
import { writeDebtBaseline, type ArchDebtEntry } from "../architecture/graphAnalysis";
import type { Contract } from "../contract/schema";
import type { Finding, ParsedDiff } from "../detectors/types";
import { diffTrees } from "../git/diff";
import { gitBuffer, gitText } from "../git/cli";
import {
  captureBaseline,
  createIndexCandidateTree,
  createRevisionCandidateTree,
  createWorkingTreeSnapshot,
  releaseBaseline,
  type SnapshotMode
} from "../git/snapshot";
import { loadVirtualTreeFs } from "../git/virtualTree";
import { ensureSafeParentDirectories, revertFileToBaseline, revertHunkToBaseline } from "../git/revert";
import { restoreSymbolFromBaseline } from "../ast/tsSymbols";
import { matchesPatterns } from "../detectors/scope";
import { highRiskRule } from "../detectors/highRisk";
import { readSession, removeSession, writeSession, type ContractSession } from "../state/session";
import {
  addWaiver,
  filterActiveFindings,
  readCodeownersEntries,
  readWaiversForContract,
  validateWaiverAgainstPolicy,
  writePrWaiver,
  type Waiver
} from "../state/waivers";
import { formatFindingsForAgent } from "../state/formatViolations";
import { writeViolationSummary } from "../state/violations";
import { resolveRepoFile, toRepoPath } from "../util/paths";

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

export async function getActiveContract(root: string): Promise<ContractSummary> {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found. Start a contract first.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(session.activeContract, root);
  const policyTree = policyTreeHash(session);
  const yaml = (await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + repoPath])).toString("utf8");
  const effective = await loadEffectiveContractFromTree(root, policyTree, repoPath, yaml);
  return { path: repoPath, yaml, contract: effective.contract, session, activeTiers: effective.activeTiers };
}

export async function verifyIntentContract(
  root: string,
  options: VerificationOptions = {}
): Promise<VerificationResult> {
  const totalStart = Date.now();
  if (options.index && options.revision) throw new Error("--index and --revision cannot be used together.");
  let session = await readSession(root);
  if (session) session = await ensurePolicyBaselineRef(root, session);
  if ((options.index || options.revision) && !session) {
    throw new Error("--index and --revision require an active Intent Contract session.");
  }
  let policyTree: string;
  if (options.base) {
    policyTree = (await gitText(root, ["rev-parse", "--verify", options.base + "^{tree}"])).trim();
  } else if (session) {
    policyTree = policyTreeHash(session);
  } else {
    policyTree = (await gitText(root, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
  }

  const contractFile = options.contractPath
    ? normalizeContractPath(options.contractPath, root)
    : session?.activeContract;
  if (!contractFile) throw new Error("No active contract. Start one or pass --contract <path>.");
  const contractYaml = (await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + contractFile])).toString("utf8");
  const effective = await loadEffectiveContractFromTree(root, policyTree, contractFile, contractYaml);
  const contract = effective.contract;

  const snapshotStart = Date.now();
  const currentTree = options.index
    ? await createIndexCandidateTree(root, policyTree, session?.headSha ?? null)
    : options.revision
      ? await createRevisionCandidateTree(
        root,
        policyTree,
        session?.headSha ?? null,
        (await gitText(root, ["rev-parse", "--verify", "--end-of-options", options.revision + "^{commit}"])).trim()
      )
      : await createWorkingTreeSnapshot(root, contract.scope.read_only, { mode: options.snapshotMode });
  const snapshotMs = Date.now() - snapshotStart;

  const diffStart = Date.now();
  const diff = await diffTrees(root, policyTree, currentTree);
  const diffMs = Date.now() - diffStart;

  const detectStart = Date.now();
  const needsVirtualTree = Boolean((options.index || options.revision) && contract.architecture && contract.forbid.includes("architecture_drift"));
  const virtualFs = needsVirtualTree ? await loadVirtualTreeFs(root, currentTree) : undefined;
  const detailed = await detectFindingsForWorkspaceDetailed(
    root,
    policyTree,
    diff,
    contract,
    contractFile,
    root,
    virtualFs
  );
  const allFindings = detailed.findings;
  const architectureAnalysis = detailed.architectureAnalysis;
  const detectMs = Date.now() - detectStart;

  const waivers = await readWaiversForContract(root, contract.allow_exceptions);
  const codeowners = contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(root) : undefined;
  const findings = filterActiveFindings(allFindings, waivers, Date.now(), contract, codeowners);
  const isSideEffectFree = Boolean(options.base || options.index || options.revision);
  if (!isSideEffectFree) {
    try {
      await writeViolationSummary(root, allFindings, waivers, contract, codeowners);
    } catch {
      // Ignore if directory cannot be written
    }
  }
  const errorCount = findings.filter((finding) => finding.severity === "error").length;
  const warningCount = findings.filter((finding) => finding.severity === "warning").length;
  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    findings,
    allFindings,
    waivers,
    remediationInstructions: formatFindingsForAgent(findings),
    diff,
    contract,
    policyTree,
    currentTree,
    architectureAnalysis,
    timings: {
      snapshotMs,
      diffMs,
      detectMs,
      totalMs: Date.now() - totalStart
    }
  };
}

export async function startIntentContract(
  root: string,
  name: string,
  options: { force?: boolean } = {}
): Promise<ContractSummary> {
  const files = await discoverContracts(root);
  const candidates: Array<{ file: string; contract: Contract }> = [];
  const invalidMatches: Array<{ file: string; message: string }> = [];
  for (const file of files) {
    const baseName = path.basename(file, path.extname(file));
    try {
      const contract = await loadContract(file);
      if (contract.name === name || baseName === name) {
        candidates.push({ file, contract });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (baseName === name) {
        invalidMatches.push({ file, message });
      } else {
        try {
          const raw = await fs.readFile(file, "utf8");
          const parsed = parse(raw) as Record<string, unknown> | null;
          if (parsed && typeof parsed === "object" && parsed.name === name) {
            invalidMatches.push({ file, message });
          }
        } catch {
          // Ignore
        }
      }
    }
  }
  if (candidates.length === 0) {
    if (invalidMatches.length > 0) {
      throw new Error(`Contract "${name}" is invalid: ${invalidMatches[0].message}`);
    }
    throw new Error("No valid contract named \"" + name + "\" was found in .intent/.");
  }
  if (candidates.length > 1) {
    throw new Error("More than one contract matches \"" + name + "\". Use a unique contract name or filename.");
  }

  return withRepoLock(root, async () => {
    const previous = await readSession(root);
    if (previous && !options.force) {
      throw new Error("An Intent Contract session is already active. Use --force to replace its baseline, or stop it first.");
    }
    // Validate merged Tier 1/2/3 policy BEFORE capturing baseline or writing .state.json.
    await loadEffectiveContractFromDisk(root, candidates[0].file);
    await ensureIntentMetadataIgnored(root);
    const relative = toRepoPath(path.relative(root, candidates[0].file));
    const snapshot = await captureBaseline(root, candidates[0].contract.scope.read_only);
    const session: ContractSession = {
      ...snapshot,
      activeContract: relative,
      originalBaselineTreeHash: snapshot.baselineTreeHash
    };
    try {
      await writeSession(root, session);
    } catch (error) {
      await releaseBaseline(root, snapshot.baselineRef);
      throw error;
    }

    // Verify and ensure baseline ref is pinned in Git (D20 hardening)
    try {
      const verifiedRef = (await gitText(root, ["rev-parse", "--verify", session.baselineRef])).trim();
      if (!verifiedRef) {
        await gitText(root, ["update-ref", session.baselineRef, snapshot.baselineTreeHash]);
      }
    } catch {
      await gitText(root, ["update-ref", session.baselineRef, snapshot.baselineTreeHash]).catch(() => {});
    }

    if (previous) await releaseSessionBaselineRefs(root, previous);
    await pruneOrphanBaselineRefs(root, new Set([session.baselineRef, session.originalBaselineRef, session.amendedPolicyRef].filter(Boolean) as string[]));
    await unlinkIfPresent(path.join(root, ".intent", ".violations.md"));
    const baselineYaml = (await gitBuffer(root, ["cat-file", "blob", snapshot.baselineTreeHash + ":" + relative])).toString("utf8");
    const effective = await loadEffectiveContractFromTree(root, snapshot.baselineTreeHash, relative, baselineYaml);
    return { path: relative, yaml: baselineYaml, contract: effective.contract, session };
  });
}

export async function stopIntentContract(root: string): Promise<void> {
  return withRepoLock(root, async () => {
    const session = await readSession(root);
    // Remove session state first so any concurrent reader/check immediately knows session is stopped (D20)
    await removeSession(root);
    if (session) await releaseSessionBaselineRefs(root, session);
    await pruneOrphanBaselineRefs(root, new Set());
    await unlinkIfPresent(path.join(root, ".intent", ".violations.md"));
  });
}

export async function resolveGitDir(root: string): Promise<string> {
  const dotGitPath = path.join(root, ".git");
  try {
    const stat = await fs.stat(dotGitPath);
    if (stat.isDirectory()) return dotGitPath;
    if (stat.isFile()) {
      const text = await fs.readFile(dotGitPath, "utf8");
      const match = /^gitdir:\s*(.+?)\s*$/im.exec(text);
      if (match) return path.resolve(root, match[1]);
    }
  } catch {
    // Fall back to git rev-parse for subdirectories or custom GIT_DIR environments.
  }
  const resolved = (await gitText(root, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
  return path.resolve(root, resolved);
}

export async function resolveGitCommonDir(root: string): Promise<string> {
  const gitDir = await resolveGitDir(root);
  try {
    const rel = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).trim();
    if (rel) return path.resolve(gitDir, rel);
  } catch {
    // Standard repository or submodule without a commondir redirect.
  }
  return gitDir;
}

export async function withRepoLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const lockDir = await resolveGitDir(root);
  await fs.mkdir(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, "intent-contract.lock");
  const reclaimFile = `${lockFile}.reclaim`;
  const envTimeout = Number(process.env.INTENT_CONTRACT_LOCK_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 15_000;
  const staleMs = Math.max(timeoutMs * 2, 30_000);
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomBytes(12).toString("hex");
  let attempt = 0;
  let handle: fs.FileHandle | undefined;
  while (Date.now() < deadline) {
    try {
      handle = await fs.open(lockFile, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), "utf8").catch(() => {});
      break;
    } catch (err: unknown) {
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        ["EEXIST", "EPERM", "EBUSY", "EACCES"].includes((err as { code: string }).code)
      ) {
        try {
          const observedRaw = await fs.readFile(lockFile, "utf8").catch(() => "");
          const isStale = await isLockFileStale(lockFile, observedRaw, staleMs);
          if (isStale) {
            await reclaimStaleLock(lockFile, reclaimFile, observedRaw, staleMs);
            continue;
          }
        } catch {}
        const baseDelay = Math.min(150, 25 * Math.pow(1.4, attempt));
        const jitter = Math.random() * 20;
        attempt += 1;
        await new Promise((r) => setTimeout(r, Math.round(baseDelay + jitter)));
        continue;
      }
      throw err;
    }
  }
  if (!handle) {
    throw new Error(`Could not acquire lock on ${path.basename(lockDir)}/intent-contract.lock (timed out after ${timeoutMs}ms)`);
  }
  try {
    return await fn();
  } finally {
    try {
      await handle.close();
    } catch {}
    try {
      const currentRaw = await fs.readFile(lockFile, "utf8").catch(() => "");
      if (currentRaw) {
        const current = JSON.parse(currentRaw) as { token?: string };
        if (current.token === token) {
          await fs.unlink(lockFile).catch(() => {});
        }
      }
    } catch {
      // Never delete an unreadable/replaced lock file owned by another process.
    }
  }
}

async function isLockFileStale(lockFile: string, raw: string, staleMs: number): Promise<boolean> {
  if (raw) {
    try {
      const info = JSON.parse(raw) as { pid?: number; startedAt?: number };
      if (typeof info.pid === "number" && !isProcessAlive(info.pid)) return true;
      if (typeof info.startedAt === "number" && Date.now() - info.startedAt > staleMs) return true;
      return false;
    } catch {
      // Fall through to mtime check for malformed lock files.
    }
  }
  const stat = await fs.stat(lockFile);
  return Date.now() - stat.mtimeMs > staleMs;
}

async function reclaimStaleLock(lockFile: string, reclaimFile: string, observedRaw: string, staleMs: number): Promise<void> {
  let reclaimHandle: fs.FileHandle | undefined;
  try {
    reclaimHandle = await fs.open(reclaimFile, "wx");
  } catch {
    // Clear abandoned reclaim marker if older than 5s.
    try {
      const stat = await fs.stat(reclaimFile);
      if (Date.now() - stat.mtimeMs > 5_000) {
        await fs.unlink(reclaimFile).catch(() => {});
      }
    } catch {}
    return;
  }
  try {
    const currentRaw = await fs.readFile(lockFile, "utf8").catch(() => "");
    if (currentRaw !== observedRaw) return;
    if (await isLockFileStale(lockFile, currentRaw, staleMs)) {
      await fs.unlink(lockFile).catch(() => {});
    }
  } catch {} finally {
    try {
      await reclaimHandle.close();
    } catch {}
    await fs.unlink(reclaimFile).catch(() => {});
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return typeof err === "object" && err !== null && "code" in err && (err as { code: string }).code === "EPERM";
  }
}

async function pruneOrphanBaselineRefs(root: string, activeRefs: Set<string>): Promise<void> {
  try {
    // Protect active session refs from ever being pruned as orphans (D20)
    const active = await readSession(root);
    if (active) {
      if (active.baselineRef) activeRefs.add(active.baselineRef);
      if (active.originalBaselineRef) activeRefs.add(active.originalBaselineRef);
      if (active.amendedPolicyRef) activeRefs.add(active.amendedPolicyRef);
    }
    const raw = await gitText(root, ["for-each-ref", "--format=%(refname)", "refs/intent-contract/baselines/"]);
    const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
    for (const ref of lines) {
      if (!activeRefs.has(ref)) {
        await gitText(root, ["update-ref", "-d", ref]).catch(() => {});
      }
    }
  } catch {
    // Ignore if git command fails
  }
}

export interface RevertOutOfScopeResult {
  reverted: string[];
  skippedNonScopeFiles: string[];
}

export interface OutOfScopePreview {
  scopeFiles: string[];
  skippedNonScopeFiles: string[];
}

function isScopeViolation(finding: Finding): boolean {
  return finding.detector === "scope" && (finding.rule === "outside_modify" || finding.rule === "read_only");
}

async function analyzeActiveScopeFiles(root: string) {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(session.activeContract, root);
  const policyTree = policyTreeHash(session);
  const contractYaml = (await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + repoPath])).toString("utf8");
  const effective = await loadEffectiveContractFromTree(root, policyTree, repoPath, contractYaml);
  const contract = effective.contract;
  const currentTree = await createWorkingTreeSnapshot(root, contract.scope.read_only);
  const diff = await diffTrees(root, policyTree, currentTree);
  const { findings: allFindings } = await detectFindingsForWorkspaceDetailed(root, policyTree, diff, contract, repoPath);
  const waivers = await readWaiversForContract(root, contract.allow_exceptions);
  const codeowners = contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(root) : undefined;
  const activeFindings = filterActiveFindings(allFindings, waivers, Date.now(), contract, codeowners);

  const scopeFiles = new Set<string>();
  const nonScopeFiles = new Set<string>();
  for (const finding of activeFindings) {
    if (isScopeViolation(finding)) {
      scopeFiles.add(finding.file);
    } else {
      nonScopeFiles.add(finding.file);
    }
  }
  for (const file of scopeFiles) {
    nonScopeFiles.delete(file);
  }
  return { policyTree, diff, scopeFiles, nonScopeFiles };
}

export async function previewOutOfScopeRevert(root: string): Promise<OutOfScopePreview> {
  const { scopeFiles, nonScopeFiles } = await analyzeActiveScopeFiles(root);
  return {
    scopeFiles: [...scopeFiles].sort(),
    skippedNonScopeFiles: [...nonScopeFiles].sort()
  };
}

export async function revertOutOfScopeFilesDetailed(root: string, files?: string[]): Promise<RevertOutOfScopeResult> {
  const { policyTree, diff, scopeFiles, nonScopeFiles } = await analyzeActiveScopeFiles(root);
  const requested = files?.map((file) => normalizeContractPath(file, root));
  if (requested) {
    const invalid = requested.filter((file) => !scopeFiles.has(file));
    if (invalid.length > 0) {
      throw new Error("These files do not have active scope violations: " + invalid.join(", "));
    }
  }
  const selected = [...new Set(requested ?? [...scopeFiles])].sort();
  const revertedChanges = new Set<string>();
  const reverted: string[] = [];
  for (const file of selected) {
    const change = diff.changes.find((item) => item.file === file || item.oldFile === file || item.newFile === file);
    if (!change) continue;
    const changeKey = `${change.status}:${change.oldFile ?? ""}:${change.newFile ?? ""}:${change.file}`;
    if (revertedChanges.has(changeKey)) {
      reverted.push(file);
      continue;
    }
    await revertFileToBaseline(root, policyTree, change);
    revertedChanges.add(changeKey);
    reverted.push(file);
  }
  return {
    reverted,
    skippedNonScopeFiles: [...nonScopeFiles].sort()
  };
}

export async function revertOutOfScopeFiles(root: string, files?: string[]): Promise<string[]> {
  return (await revertOutOfScopeFilesDetailed(root, files)).reverted;
}

export async function revertIntentFile(root: string, file: string): Promise<void> {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(file, root);
  const policyTree = policyTreeHash(session);
  const active = await getActiveContract(root);
  const currentTree = await createWorkingTreeSnapshot(root, active.contract.scope.read_only);
  const diff = await diffTrees(root, policyTree, currentTree);
  const change = diff.changes.find((item) => item.file === repoPath || item.oldFile === repoPath || item.newFile === repoPath);
  if (!change) throw new Error("The file has no changes relative to the active baseline: " + repoPath);
  await revertFileToBaseline(root, policyTree, change);
}

export async function revertIntentHunk(root: string, file: string, targetLine: number): Promise<boolean> {
  const existing = await readSession(root);
  if (!existing) throw new Error("No active Intent Contract session was found.");
  const session = await ensurePolicyBaselineRef(root, existing);
  const repoPath = normalizeContractPath(file, root);
  const policyTree = policyTreeHash(session);
  const active = await getActiveContract(root);
  const currentTree = await createWorkingTreeSnapshot(root, active.contract.scope.read_only);
  const diff = await diffTrees(root, policyTree, currentTree);
  const change = diff.changes.find((item) => item.file === repoPath || item.oldFile === repoPath || item.newFile === repoPath);
  if (!change) throw new Error("The file has no changes relative to the active baseline: " + repoPath);
  return revertHunkToBaseline(root, policyTree, change, targetLine);
}

export async function revertIntentSymbol(
  root: string,
  file: string,
  selector: string | number
): Promise<{ restored: boolean; symbolName?: string; action?: string }> {
  return withRepoLock(root, async () => {
    const existing = await readSession(root);
    if (!existing) throw new Error("No active Intent Contract session was found.");
    const session = await ensurePolicyBaselineRef(root, existing);
    const repoPath = normalizeContractPath(file, root);
    const policyTree = policyTreeHash(session);
    const baselineSource = (await gitBuffer(root, ["cat-file", "blob", `${policyTree}:${repoPath}`])).toString("utf8");
    const absPath = resolveRepoFile(root, repoPath);
    await ensureSafeParentDirectories(root, path.dirname(absPath));
    const currentSource = await fs.readFile(absPath, "utf8");
    const result = await restoreSymbolFromBaseline(baselineSource, currentSource, repoPath, selector);
    if (result.restored) {
      await fs.writeFile(absPath, result.content, "utf8");
    }
    return {
      restored: result.restored,
      symbolName: result.symbolName,
      action: result.action
    };
  });
}

export interface PathPolicyCheck {
  file: string;
  status: "allowed" | "outside_modify" | "read_only" | "high_risk" | "no_session";
  message: string;
}

export async function checkPathAgainstActivePolicy(root: string, targetPath: string): Promise<PathPolicyCheck> {
  const repoPath = normalizeContractPath(targetPath, root);
  const existing = await readSession(root);
  if (!existing) {
    return { file: repoPath, status: "no_session", message: "No active Intent Contract session." };
  }
  const active = await getActiveContract(root);
  const contract = active.contract;
  const isIgnored = Boolean(
    contract.ignore?.some((pattern) => matchesPatterns(repoPath, [pattern]))
  );
  const severityFor = (rule: string, detector: string, fallback: "error" | "warning"): "error" | "warning" => {
    const override = contract.severity_overrides?.[rule] ?? contract.severity_overrides?.[detector];
    return override === "error" || override === "warning" ? override : fallback;
  };
  const implicitReadOnly = [
    ".intent/**",
    ...(contract.architecture?.diagram ? [contract.architecture.diagram] : [])
  ];
  if (matchesPatterns(repoPath, implicitReadOnly) || matchesPatterns(repoPath, contract.scope.read_only)) {
    return {
      file: repoPath,
      status: "read_only",
      message: `BLOCKED: "${repoPath}" is protected read-only by Intent Contract "${contract.name}".`
    };
  }
  if (isIgnored) {
    return { file: repoPath, status: "allowed", message: `OK: "${repoPath}" is ignored by Intent Contract "${contract.name}".` };
  }
  if (contract.forbid.includes("high_risk_files") && highRiskRule(repoPath, contract)) {
    const sev = severityFor("high_risk_files", "high_risk_files", "warning");
    return {
      file: repoPath,
      status: "high_risk",
      message: `${sev === "error" ? "BLOCKED" : "WARNING"}: "${repoPath}" is classified as high-risk by Intent Contract "${contract.name}".`
    };
  }
  if (!matchesPatterns(repoPath, contract.scope.modify)) {
    const sev = severityFor("outside_modify", "scope", "warning");
    return {
      file: repoPath,
      status: "outside_modify",
      message: `${sev === "error" ? "BLOCKED" : "WARNING"}: "${repoPath}" is outside scope.modify for Intent Contract "${contract.name}".`
    };
  }
  const symbolHints = contract.scope.modify_symbols.filter((entry) => {
    const sep = entry.indexOf(":");
    return sep > 0 && matchesPatterns(repoPath, [entry.slice(0, sep)]);
  });
  if (symbolHints.length > 0) {
    return {
      file: repoPath,
      status: "allowed",
      message: `OK: "${repoPath}" is permitted (symbol-scoped to: ${symbolHints.join(", ")}) by Intent Contract "${contract.name}".`
    };
  }
  return { file: repoPath, status: "allowed", message: `OK: "${repoPath}" is permitted by Intent Contract "${contract.name}".` };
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

export async function ensurePolicyBaselineRef(root: string, session: ContractSession): Promise<ContractSession> {
  // Always verify and re-pin primary baselineRef if it was deleted or missing (D20 hardening against git gc)
  if (session.baselineRef) {
    let refOk = false;
    try {
      const verified = (await gitText(root, ["rev-parse", "--verify", session.baselineRef])).trim();
      if (verified) refOk = true;
    } catch {
      refOk = false;
    }

    if (!refOk) {
      try {
        await gitText(root, ["cat-file", "-e", `${session.baselineTreeHash}^{tree}`]);
        await gitText(root, ["update-ref", session.baselineRef, session.baselineTreeHash]);
      } catch {
        // Tree object is gone from git (e.g. pruned by git gc)
        await removeSession(root).catch(() => {});
        throw new Error(
          `The active contract baseline ref (${session.baselineRef}) was pruned from Git. The dead session was stopped. Run 'intent-contract start <contract>' to start a fresh session.`
        );
      }
    }
  }

  const policyTree = policyTreeHash(session);
  if (policyTree === session.baselineTreeHash) return session;
  const targetRef = session.amendedPolicyTreeHash ? session.amendedPolicyRef : session.originalBaselineRef;
  if (targetRef) {
    try {
      const pinnedTree = (await gitText(root, ["rev-parse", "--verify", `${targetRef}^{tree}`])).trim();
      if (pinnedTree === policyTree) return session;
    } catch {
      // Recreate a missing or stale ref below if the tree itself is still available.
    }
  }

  try {
    await gitText(root, ["cat-file", "-e", `${policyTree}^{tree}`]);
  } catch {
    throw new Error(
      `The active policy baseline ${policyTree} is no longer available in Git. Stop the session and start a new baseline with --force.`
    );
  }

  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  if (session.amendedPolicyTreeHash) {
    const amendedPolicyRef = session.amendedPolicyRef ?? `refs/intent-contract/baselines/amended-${suffix}`;
    await gitText(root, ["update-ref", amendedPolicyRef, policyTree]);
    const updated = { ...session, amendedPolicyRef };
    try {
      await writeSession(root, updated);
    } catch (error) {
      if (!session.amendedPolicyRef) await releaseBaseline(root, amendedPolicyRef);
      throw error;
    }
    return updated;
  }

  const originalBaselineRef = session.originalBaselineRef ?? `refs/intent-contract/baselines/policy-${suffix}`;
  await gitText(root, ["update-ref", originalBaselineRef, policyTree]);
  const updated = { ...session, originalBaselineRef };
  try {
    await writeSession(root, updated);
  } catch (error) {
    if (!session.originalBaselineRef) await releaseBaseline(root, originalBaselineRef);
    throw error;
  }
  return updated;
}

export async function releaseSessionBaselineRefs(root: string, session: ContractSession): Promise<void> {
  await releaseBaseline(root, session.baselineRef);
  if (session.originalBaselineRef && session.originalBaselineRef !== session.baselineRef) {
    await releaseBaseline(root, session.originalBaselineRef);
  }
  if (session.amendedPolicyRef && session.amendedPolicyRef !== session.baselineRef && session.amendedPolicyRef !== session.originalBaselineRef) {
    await releaseBaseline(root, session.amendedPolicyRef);
  }
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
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

export async function auditIntentArchitecture(
  root: string,
  options: ArchitectureAuditOptions = {}
): Promise<ArchitectureAuditResult> {
  const candidates = options.policyPath
    ? [normalizeContractPath(options.policyPath, root)]
    : [".intent/policy.yaml", ".intent/policy.yml"];
  let selectedPath: string | undefined;
  for (const candidate of candidates) {
    try {
      await fs.access(path.join(root, candidate));
      selectedPath = candidate;
      break;
    } catch {
      continue;
    }
  }
  if (!selectedPath) {
    throw new Error("No architecture policy file found. Create .intent/policy.yaml or pass --policy <path>.");
  }

  const effective = await loadEffectiveContractFromDisk(root, path.join(root, selectedPath));
  const contract = effective.contract;
  const policyTree = await createWorkingTreeSnapshot(root, contract.scope.read_only, { mode: "fast" });
  const analysis = await runArchitectureAudit(root, policyTree, contract, selectedPath, root);

  let savedBaselinePath: string | undefined;
  if (options.saveBaseline) {
    const entries: ArchDebtEntry[] = [...analysis.violations, ...(analysis.frozenViolations ?? [])].map((v) => ({
      rule: v.rule ?? "unlisted_edge",
      sourceNode: v.sourceNode,
      targetNode: v.targetNode,
      sourceFile: v.sourceFile,
      targetFile: v.targetFile
    }));
    savedBaselinePath = await writeDebtBaseline(root, options.saveBaseline, entries);
  }

  const errorCount = analysis.findings.filter((f) => f.severity === "error").length;
  const warningCount = analysis.findings.filter((f) => f.severity === "warning").length;
  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    contract,
    policyTree,
    analysis,
    ...(savedBaselinePath ? { savedBaselinePath } : {})
  };
}

export async function addContractWaiver(
  root: string,
  waiver: Waiver,
  finding: { rule?: string; detector?: string; file?: string } = {}
): Promise<{ pathKind: "local" | "pr_yaml"; filePath?: string }> {
  const active = await getActiveContract(root);
  if (!active.contract.allow_exceptions) {
    throw new Error("Active contract sets allow_exceptions: false; waivers are disallowed.");
  }
  const codeowners = active.contract.exceptions?.require_approver_codeowners
    ? await readCodeownersEntries(root)
    : undefined;
  const check = validateWaiverAgainstPolicy(waiver, finding, active.contract, codeowners);
  if (!check.allowed) {
    throw new Error(check.reason ?? "Waiver rejected by policy.");
  }
  if (active.contract.exceptions?.require_approver_codeowners) {
    const filePath = await writePrWaiver(root, waiver);
    return { pathKind: "pr_yaml", filePath };
  }
  await addWaiver(root, waiver);
  return { pathKind: "local" };
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
