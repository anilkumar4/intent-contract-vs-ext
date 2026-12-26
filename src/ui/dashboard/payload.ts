import type { Contract } from "../../contract/schema";
import type { ArchitectureAnalysis } from "../../detectors/architectureDrift";
import type { FileChange, Finding } from "../../detectors/types";
import { computeQaIntegritySummary, type QaIntegritySummary } from "../../qa/qaMetrics";
import { collectRepoTestSources } from "../../qa/repoTestScanner";
import { buildContractCoverageMatrix, checkRequirementTraceabilityAsync, type ContractCoverageRow } from "../../qa/traceability";
import type { ContractSession } from "../../state/session";
import { filterActiveFindings, type CodeownersInput, type Waiver } from "../../state/waivers";

export interface DashboardContext {
  root: string | undefined;
  session: ContractSession | undefined;
  contract: Contract | undefined;
  findings: Finding[];
  changes: FileChange[];
  waivers: Map<string, Waiver>;
  codeowners?: CodeownersInput;
  architectureAnalysis?: ArchitectureAnalysis;
}

export interface DashboardStatePayload {
  isActive: boolean;
  contractName: string;
  contractIntent: string;
  startedTime: string;
  errorCount: number;
  warningCount: number;
  scopeCount: number;
  testCount: number;
  testHint: string;
  depCount: number;
  archCount: number;
  archHint: string;
  changeCount: number;
  revertableCount: number;
  trend: number[];
  qaSummary: QaIntegritySummary;
  coverageMatrix: ContractCoverageRow[];
  activeFindings: Array<{
    id: string;
    severity: string;
    file: string;
    line?: number;
    detector: string;
    rule?: string;
    message: string;
    remediation: string;
  }>;
}

export async function buildDashboardPayload(
  ctx: DashboardContext,
  trendHistory: number[]
): Promise<DashboardStatePayload> {
  const isActive = Boolean(ctx.session && ctx.contract);
  const activeFindings = filterActiveFindings(ctx.findings, ctx.waivers, Date.now(), ctx.contract, ctx.codeowners);
  const errorCount = activeFindings.filter((f) => f.severity === "error").length;
  const warningCount = activeFindings.filter((f) => f.severity === "warning").length;

  if (isActive) {
    trendHistory.push(activeFindings.length);
    if (trendHistory.length > 20) trendHistory.splice(0, trendHistory.length - 20);
  }

  const scopeFindings = activeFindings.filter((f) => f.detector === "scope" || f.detector === "symbol_scope");
  const revertableScopeFiles = new Set(
    activeFindings
      .filter((f) => f.detector === "scope" && (f.rule === "outside_modify" || f.rule === "read_only"))
      .map((f) => f.file)
  );
  const testFindings = activeFindings.filter(
    (f) => f.detector === "test_weakening" || f.detector === "tautological_tests" || f.detector === "test_impact"
  );
  const depFindings = activeFindings.filter((f) => f.detector === "dependencies");
  const archFindings = activeFindings.filter((f) => f.detector === "architecture_drift");

  const reqs = ctx.contract?.requirements ?? [];
  const testSources = (reqs.length > 0 && ctx.root)
    ? await collectRepoTestSources(ctx.root, ctx.changes)
    : ctx.changes
      .filter((c) => c.status !== "D" && c.afterContent)
      .map((c) => ({ file: (c.newFile ?? c.file).replace(/\\/g, "/"), content: c.afterContent! }));
  const traceDetails = reqs.length > 0
    ? (await checkRequirementTraceabilityAsync(reqs, testSources)).details
    : [];

  const coverageMatrix = buildContractCoverageMatrix({
    changes: ctx.changes,
    findings: ctx.findings,
    waivers: ctx.waivers,
    requirements: reqs,
    traceDetails,
    architectureAnalysis: ctx.architectureAnalysis
  });

  return {
    isActive,
    contractName: ctx.contract?.name ?? "",
    contractIntent: ctx.contract?.intent ?? "",
    startedTime: ctx.session?.startedAt ? new Date(ctx.session.startedAt).toLocaleTimeString() : "N/A",
    errorCount,
    warningCount,
    scopeCount: scopeFindings.length,
    testCount: testFindings.length,
    testHint: formatTestFidelityHint(testFindings),
    depCount: depFindings.length,
    archCount: archFindings.length,
    archHint: ctx.contract?.architecture ? (ctx.contract.architecture.diagram ?? "Layered policy") : "Diagram policy disabled",
    changeCount: ctx.changes.length,
    revertableCount: revertableScopeFiles.size,
    trend: [...trendHistory],
    qaSummary: computeQaIntegritySummary(ctx.changes, activeFindings),
    coverageMatrix,
    activeFindings: activeFindings.map((f) => ({
      id: f.id,
      severity: f.severity,
      file: f.file,
      ...(f.line ? { line: f.line } : {}),
      detector: f.detector,
      ...(f.rule ? { rule: f.rule } : {}),
      message: f.message,
      remediation: f.remediation ?? "Review contract scope rules"
    }))
  };
}

export function formatTestFidelityHint(findings: Finding[]): string {
  if (findings.length === 0) return "No assertion losses or downgrades";
  const rules = new Set(findings.map((f) => f.rule));
  const categories: string[] = [];
  if (rules.has("matcher_downgrade") || rules.has("assertion_negation_flip")) categories.push("weakened matchers");
  if (rules.has("net_assertion_loss")) categories.push("deleted assertions");
  if (rules.has("test_skipped") || rules.has("disabled_test") || rules.has("test_runner_exclusion")) categories.push("skipped tests");
  if (rules.has("net_test_block_loss") || rules.has("deleted_test_file")) categories.push("deleted test blocks");
  if (rules.has("numeric_tolerance_widened")) categories.push("widened tolerances");
  if (rules.has("trivial_assertion") || rules.has("empty_test_block")) categories.push("trivial/empty tests");
  if (rules.has("snapshot_deleted") || rules.has("snapshot_modified") || rules.has("inline_snapshot_changed")) categories.push("modified snapshots");
  if (categories.length > 0) {
    const primary = categories.slice(0, 2).join(", ");
    return `Detected ${primary}${categories.length > 2 ? ", etc." : ""}`;
  }
  return "Weakened assertions or skipped tests";
}
