import fs from "node:fs/promises";
import path from "node:path";
import { writeDebtBaseline, type ArchDebtEntry } from "../../architecture/graphAnalysis";
import { loadEffectiveContractFromDisk } from "../../contract/loader";
import { auditArchitecture as runArchitectureAudit } from "../../detectors/architectureDrift";
import { createWorkingTreeSnapshot } from "../../git/snapshot";
import { addWaiver, readCodeownersEntries, validateWaiverAgainstPolicy, writePrWaiver, type Waiver } from "../../state/waivers";
import { getActiveContract } from "./lifecycle";
import { normalizeContractPath, type ArchitectureAuditOptions, type ArchitectureAuditResult } from "./types";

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
