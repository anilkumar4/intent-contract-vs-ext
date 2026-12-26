import path from "node:path";
import { loadEffectiveContractFromDisk } from "../contract/loader";
import { detectFindingsForWorkspaceDetailed } from "../detectors";
import type { ArchDebtEntry } from "../architecture/graphAnalysis";
import { gitText } from "../git/cli";
import { diffTrees } from "../git/diff";

export interface SimulationOptions {
  since?: string;
  maxCommits?: number;
}

export interface SimulationCommitSummary {
  commit: string;
  errors: number;
  warnings: number;
  files: string[];
}

export interface SimulationResult {
  policyPath: string;
  commitsAnalyzed: number;
  totalErrors: number;
  totalWarnings: number;
  hotspots: Array<{ file: string; findings: number }>;
  suggestedDebt: ArchDebtEntry[];
  commits: SimulationCommitSummary[];
}

/**
 * Replays historical commits against a candidate policy file (zero working-tree mutations)
 * to estimate violation volume, hotspot files, and suggested brownfield arch-debt entries.
 */
export async function simulatePolicy(
  root: string,
  candidatePolicyPath: string,
  options: SimulationOptions = {}
): Promise<SimulationResult> {
  const absPolicy = path.isAbsolute(candidatePolicyPath)
    ? candidatePolicyPath
    : path.resolve(root, candidatePolicyPath);
  const relPolicy = path.relative(root, absPolicy).replace(/\\/g, "/");
  const effective = await loadEffectiveContractFromDisk(root, absPolicy);
  const contract = effective.contract;

  const limit = Math.max(1, Math.min(100, options.maxCommits ?? 20));
  const args = ["log", `--max-count=${limit}`, "--format=%H"];
  if (options.since) args.push(`--since=${options.since}`);
  const logRaw = (await gitText(root, args)).trim();
  const commits = logRaw ? logRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];

  let totalErrors = 0;
  let totalWarnings = 0;
  const hotspotCounts = new Map<string, number>();
  const debtMap = new Map<string, ArchDebtEntry>();
  const summaries: SimulationCommitSummary[] = [];

  for (const commit of commits) {
    let parentTree: string;
    let commitTree: string;
    try {
      commitTree = (await gitText(root, ["rev-parse", "--verify", `${commit}^{tree}`])).trim();
      parentTree = (await gitText(root, ["rev-parse", "--verify", `${commit}^^{tree}`])).trim();
    } catch {
      // Skip root commits or unreachable trees cleanly.
      continue;
    }
    const diff = await diffTrees(root, parentTree, commitTree);
    const detailed = await detectFindingsForWorkspaceDetailed(
      root,
      commitTree,
      diff,
      contract,
      relPolicy,
      root
    );
    const errors = detailed.findings.filter((f) => f.severity === "error").length;
    const warnings = detailed.findings.filter((f) => f.severity === "warning").length;
    totalErrors += errors;
    totalWarnings += warnings;
    const touchedFiles = new Set<string>();
    for (const f of detailed.findings) {
      touchedFiles.add(f.file);
      hotspotCounts.set(f.file, (hotspotCounts.get(f.file) ?? 0) + 1);
    }
    for (const v of detailed.architectureAnalysis.violations) {
      const entry: ArchDebtEntry = {
        rule: v.rule ?? "unlisted_edge",
        sourceNode: v.sourceNode,
        targetNode: v.targetNode,
        sourceFile: v.sourceFile,
        targetFile: v.targetFile
      };
      debtMap.set(JSON.stringify([entry.rule, entry.sourceNode, entry.targetNode, entry.sourceFile, entry.targetFile]), entry);
    }
    summaries.push({ commit: commit.slice(0, 12), errors, warnings, files: [...touchedFiles].sort() });
  }

  const hotspots = [...hotspotCounts.entries()]
    .map(([file, findings]) => ({ file, findings }))
    .sort((a, b) => b.findings - a.findings || a.file.localeCompare(b.file))
    .slice(0, 15);

  return {
    policyPath: relPolicy,
    commitsAnalyzed: summaries.length,
    totalErrors,
    totalWarnings,
    hotspots,
    suggestedDebt: [...debtMap.values()],
    commits: summaries
  };
}
