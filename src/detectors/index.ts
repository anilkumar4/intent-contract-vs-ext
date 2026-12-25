import picomatch from "picomatch";
import type { Contract, Finding, ParsedDiff } from "./types";
import { detectApiBreakingChanges } from "./apiContract";
import { detectDeniedLicenses, detectDependencies } from "./dependencies";
import { detectHighRiskFiles } from "./highRisk";
import { detectDestructiveMigrations } from "./migrations";
import { detectScope } from "./scope";
import { detectSymbolScope } from "./symbolScope";
import { detectTautologicalTests } from "./tautologicalTests";
import { detectTestWeakening } from "./testWeakening";
import { detectTestIntegrityV2 } from "./testIntegrityV2";
import { analyzeTestImpact } from "../qa/testImpact";
import { analyzeArchitectureDrift, type ArchitectureAnalysis } from "./architectureDrift";
import { isPureAgentSyncChange } from "../config/agentSync";

export interface DetailedWorkspaceDetection {
  findings: Finding[];
  architectureAnalysis: ArchitectureAnalysis;
}

export function applyContractPolicyAdjustments(findings: Finding[], contract: Contract): Finding[] {
  let result = findings;
  if (contract.ignore && contract.ignore.length > 0) {
    result = result.filter((f) => {
      const normalized = f.file.replace(/\\/g, "/");
      return !contract.ignore!.some((pattern) =>
        picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true })
      );
    });
  }
  if (contract.severity_overrides && Object.keys(contract.severity_overrides).length > 0) {
    result = result.map((finding) => {
      const ruleOverride = finding.rule ? contract.severity_overrides![finding.rule] : undefined;
      const override = ruleOverride ?? contract.severity_overrides![finding.detector];
      if (override === "error" || override === "warning") {
        return { ...finding, severity: override };
      }
      return finding;
    });
  }
  return result;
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
  return applyContractPolicyAdjustments(rawFindings, contract)
    .sort((a, b) => a.file.localeCompare(b.file) || a.detector.localeCompare(b.detector) || a.id.localeCompare(b.id));
}

export async function detectFindingsForWorkspaceDetailed(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile?: string,
  resolutionRoot = root
): Promise<DetailedWorkspaceDetection> {
  const effectiveChanges = diff.changes.filter((change) =>
    !isPureAgentSyncChange(change.newFile ?? change.file, change.status, change.beforeContent, change.afterContent, contract)
  );
  const [architectureAnalysis, apiFindings, licenseFindings, testV2Findings] = await Promise.all([
    analyzeArchitectureDrift(root, policyTree, diff, contract, contractFile, resolutionRoot),
    detectApiBreakingChanges(effectiveChanges, contract),
    detectDeniedLicenses(resolutionRoot, effectiveChanges, contract),
    contract.forbid.includes("test_weakening") ? detectTestIntegrityV2(effectiveChanges) : Promise.resolve([])
  ]);
  const findings = [
    ...detectFindings(diff, contract),
    ...applyContractPolicyAdjustments(apiFindings, contract),
    ...applyContractPolicyAdjustments(licenseFindings, contract),
    ...applyContractPolicyAdjustments(testV2Findings, contract),
    ...applyContractPolicyAdjustments(architectureAnalysis.findings, contract)
  ];
  const deduped = [...new Map(findings.map((finding) => [finding.id, finding])).values()]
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
