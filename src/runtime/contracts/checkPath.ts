import { highRiskRule } from "../../detectors/highRisk";
import { matchesPatterns } from "../../detectors/scope";
import { readSession } from "../../state/session";
import { getActiveContract } from "./lifecycle";
import { normalizeContractPath, type PathPolicyCheck } from "./types";

export async function checkPathAgainstActivePolicy(root: string, targetPath: string): Promise<PathPolicyCheck> {
  const repoPath = normalizeContractPath(targetPath, root);
  const existing = await readSession(root);
  if (!existing) {
    return { file: repoPath, status: "no_session", message: "No active Intent Contract session." };
  }
  const active = await getActiveContract(root);
  const contract = active.contract;
  const isIgnored = Boolean(contract.ignore?.some((pattern) => matchesPatterns(repoPath, [pattern])));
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
