import picomatch from "picomatch";
import type { Contract, Finding, ParsedDiff } from "./types";
import { detectApiBreakingChanges } from "./apiContract";
import { detectDeniedLicenses, detectDependencies } from "./dependencies";
import { detectHighRiskFiles, isUpstreamProtectedHighRiskFile } from "./highRisk";
import { detectDestructiveMigrations } from "./migrations";
import { detectScope } from "./scope";
import { detectSymbolScope } from "./symbolScope";
import { detectTautologicalTests } from "./tautologicalTests";
import { detectTestWeakening } from "./testWeakening";
import { detectTestIntegrityV2 } from "./testIntegrityV2";
import { analyzeTestImpact } from "../qa/testImpact";
import { analyzeArchitectureDrift, type ArchitectureAnalysis } from "./architectureDrift";
import { isPureAgentSyncChange } from "../config/agentSync";
import type { VirtualTreeFs } from "../git/virtualTree";

export interface DetailedWorkspaceDetection {
  findings: Finding[];
  architectureAnalysis: ArchitectureAnalysis;
}

export function applyContractPolicyAdjustments(findings: Finding[], contract: Contract): Finding[] {
  let result = findings;
  const guards = contract._guards;
  if (contract.ignore && contract.ignore.length > 0) {
    result = result.filter((f) => {
      const normalized = f.file.replace(/\\/g, "/");
      const matchedIgnore = contract.ignore!.some((pattern) =>
        picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true })
      );
      if (!matchedIgnore) return true;
      if (!guards) return false;
      // Upstream ignore may suppress normally; task ignore cannot suppress protected findings.
      const matchedUpstreamIgnore = guards.upstreamIgnore.some((pattern) =>
        picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true })
      );
      if (matchedUpstreamIgnore) return false;
      const isProtectedScope = f.rule === "read_only" || f.rule === "outside_max_modify";
      const isProtectedHighRisk = f.detector === "high_risk_files" && isUpstreamProtectedHighRiskFile(normalized, contract);
      const isProtectedNonWaivable = guards.upstreamNonWaivableRules.includes(f.detector)
        || (f.rule ? guards.upstreamNonWaivableRules.includes(f.rule) : false);
      return isProtectedScope || isProtectedHighRisk || isProtectedNonWaivable;
    });
  }
  if (contract.severity_overrides && Object.keys(contract.severity_overrides).length > 0) {
    result = result.map((finding) => {
      const ruleOverride = finding.rule ? contract.severity_overrides![finding.rule] : undefined;
      const override = ruleOverride ?? contract.severity_overrides![finding.detector];
      if (override === "error" || override === "warning") {
        // Under multi-tier policy, downstream overrides cannot downgrade built-in error findings
        // unless an upstream tier explicitly permitted warning for that rule/detector.
        if (guards && finding.severity === "error" && override === "warning") {
          const allowedWarnings = new Set(guards.upstreamAllowedWarnings);
          const allowed = (finding.rule && allowedWarnings.has(finding.rule)) || allowedWarnings.has(finding.detector);
          if (!allowed) return finding;
        }
        return { ...finding, severity: override };
      }
      return finding;
    });
  }
  return result;
}

function dedupeEmptyVsAssertionFree(findings: Finding[]): Finding[] {
  const emptyBlockKeys = new Set(
    findings
      .filter((f) => f.rule === "empty_test_block")
      .map((f) => `${f.file.replace(/\\/g, "/")}\0${f.line ?? 0}`)
  );
  if (emptyBlockKeys.size === 0) return findings;
  return findings.filter((f) => {
    if (f.rule !== "assertion_free_test") return true;
    const key = `${f.file.replace(/\\/g, "/")}\0${f.line ?? 0}`;
    return !emptyBlockKeys.has(key);
  });
}

export function detectFindings(diff: ParsedDiff, contract: Contract): Finding[] {
  const effectiveChanges = diff.changes.filter((change) =>
    !isPureAgentSyncChange(change.newFile ?? change.file, change.status, change.beforeContent, change.afterContent, contract)
  );
  const rawFindings = [
    ...detectScope(effectiveChanges, contract),
    ...detectSymbolScope(effectiveChanges, contract),
    ...detectDependencies(effectiveChanges, contract),
    ...detectHighRiskFiles(effectiveChanges, contract),
    ...detectDestructiveMigrations(effectiveChanges, contract),
    ...(contract.forbid.includes("test_weakening") ? [
      ...detectTestWeakening(effectiveChanges),
      ...detectTautologicalTests(effectiveChanges)
    ] : []),
    ...(contract.require_tests_for_changes ? analyzeTestImpact(effectiveChanges, true).findings : [])
  ];
  return dedupeEmptyVsAssertionFree(applyContractPolicyAdjustments(rawFindings, contract))
    .sort((a, b) => a.file.localeCompare(b.file) || a.detector.localeCompare(b.detector) || a.id.localeCompare(b.id));
}

export async function detectFindingsForWorkspaceDetailed(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile?: string,
  resolutionRoot = root,
  virtualFs?: VirtualTreeFs
): Promise<DetailedWorkspaceDetection> {
  const effectiveChanges = diff.changes.filter((change) =>
    !isPureAgentSyncChange(change.newFile ?? change.file, change.status, change.beforeContent, change.afterContent, contract)
  );
  const effectiveDiff: ParsedDiff = { changes: effectiveChanges };
  const [architectureAnalysis, apiFindings, licenseFindings, testV2Findings] = await Promise.all([
    analyzeArchitectureDrift(root, policyTree, effectiveDiff, contract, contractFile, resolutionRoot, virtualFs),
    detectApiBreakingChanges(effectiveChanges, contract),
    detectDeniedLicenses(resolutionRoot, effectiveChanges, contract),
    contract.forbid.includes("test_weakening") ? detectTestIntegrityV2(effectiveChanges) : Promise.resolve([])
  ]);
  // Re-run test impact with the resolved import graph so reverse-import tests clear stem-only warnings.
  const baseFindings = detectFindings(diff, contract).filter((f) => f.detector !== "test_impact");
  const impactFindings = contract.require_tests_for_changes
    ? analyzeTestImpact(effectiveChanges, true, { fileEdges: architectureAnalysis.fileEdges }).findings
    : [];
  const findings = [
    ...baseFindings,
    ...applyContractPolicyAdjustments(impactFindings, contract),
    ...applyContractPolicyAdjustments(apiFindings, contract),
    ...applyContractPolicyAdjustments(licenseFindings, contract),
    ...applyContractPolicyAdjustments(testV2Findings, contract),
    ...applyContractPolicyAdjustments(architectureAnalysis.findings, contract)
  ];
  const deduped = dedupeEmptyVsAssertionFree([
    ...new Map(
      findings.map((finding) => [`${finding.id}\0${finding.detector}\0${finding.rule ?? ""}\0${finding.line ?? 0}`, finding])
    ).values()
  ])
    .sort((a, b) => a.file.localeCompare(b.file) || a.detector.localeCompare(b.detector) || a.id.localeCompare(b.id));
  return { findings: deduped, architectureAnalysis };
}

export async function detectFindingsForWorkspace(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile?: string,
  resolutionRoot = root
): Promise<Finding[]> {
  return (await detectFindingsForWorkspaceDetailed(root, policyTree, diff, contract, contractFile, resolutionRoot)).findings;
}
