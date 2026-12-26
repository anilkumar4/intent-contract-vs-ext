import type { FileChange } from "../../detectors/types";
import type { DiffCoverageResult, NormalizedTestReport, TestDeltaComparison } from "./types";

export {
  type DiffCoverageResult,
  type FileCoverageData,
  type NormalizedTestReport,
  type TestDeltaComparison
} from "./types";
export { parseTestReportContent, parseTestReportFile } from "./parsers";

export function compareTestReports(
  baseline: NormalizedTestReport,
  current: NormalizedTestReport,
  minCoveragePct?: number
): TestDeltaComparison {
  const reasons: string[] = [];

  if (baseline.format !== current.format) {
    reasons.push(
      `Mismatched report formats: baseline is "${baseline.format}" while current is "${current.format}".`
    );
    return {
      passed: false,
      reasons,
      baseline,
      current,
      delta: { executed: 0, skipped: 0 }
    };
  }

  const executedBase = baseline.totalTests - baseline.skippedTests;
  const executedCurr = current.totalTests - current.skippedTests;

  if (baseline.totalTests > 0 && executedCurr < executedBase) {
    reasons.push(`Executed test count dropped (${executedBase} → ${executedCurr}).`);
  }
  if (current.skippedTests > baseline.skippedTests) {
    reasons.push(`Skipped/disabled test count increased (${baseline.skippedTests} → ${current.skippedTests}).`);
  }
  if (current.failedTests > baseline.failedTests) {
    reasons.push(`Failed test count increased (${baseline.failedTests} → ${current.failedTests}).`);
  }

  let coverageDelta: number | undefined;
  if (baseline.lineCoveragePct !== undefined && current.lineCoveragePct !== undefined) {
    coverageDelta = Number((current.lineCoveragePct - baseline.lineCoveragePct).toFixed(2));
    if (coverageDelta < 0) {
      reasons.push(`Line coverage dropped (${baseline.lineCoveragePct.toFixed(2)}% → ${current.lineCoveragePct.toFixed(2)}%).`);
    }
  }

  let branchDelta: number | undefined;
  if (baseline.branchCoveragePct !== undefined && current.branchCoveragePct !== undefined) {
    branchDelta = Number((current.branchCoveragePct - baseline.branchCoveragePct).toFixed(2));
    if (branchDelta < 0) {
      reasons.push(`Branch coverage dropped (${baseline.branchCoveragePct.toFixed(2)}% → ${current.branchCoveragePct.toFixed(2)}%).`);
    }
  }

  let functionDelta: number | undefined;
  if (baseline.functionCoveragePct !== undefined && current.functionCoveragePct !== undefined) {
    functionDelta = Number((current.functionCoveragePct - baseline.functionCoveragePct).toFixed(2));
    if (functionDelta < 0) {
      reasons.push(`Function coverage dropped (${baseline.functionCoveragePct.toFixed(2)}% → ${current.functionCoveragePct.toFixed(2)}%).`);
    }
  }

  if (minCoveragePct !== undefined) {
    // Fail closed when a minimum coverage threshold is configured but coverage data is absent.
    if (current.lineCoveragePct === undefined) {
      reasons.push(
        `Minimum coverage threshold (${minCoveragePct}%) is required, but report format "${current.format}" contains no line coverage data.`
      );
    } else if (current.lineCoveragePct < minCoveragePct) {
      reasons.push(`Line coverage (${current.lineCoveragePct.toFixed(2)}%) is below minimum threshold (${minCoveragePct}%).`);
    }
  }

  return {
    passed: reasons.length === 0,
    reasons,
    baseline,
    current,
    delta: {
      executed: executedCurr - executedBase,
      skipped: current.skippedTests - baseline.skippedTests,
      ...(coverageDelta !== undefined ? { coveragePct: coverageDelta } : {}),
      ...(branchDelta !== undefined ? { branchCoveragePct: branchDelta } : {}),
      ...(functionDelta !== undefined ? { functionCoveragePct: functionDelta } : {})
    }
  };
}

/**
 * Computes real diff coverage by intersecting LCOV DA: / Cobertura <line hits>
 * instrumentation records with added line numbers from FileChange.additions.
 */
export function computeDiffCoverage(
  report: NormalizedTestReport,
  changes: FileChange[],
  minDiffCoveragePct?: number
): DiffCoverageResult {
  const reasons: string[] = [];
  if (!report.files || Object.keys(report.files).length === 0) {
    if (minDiffCoveragePct !== undefined) {
      reasons.push(`Diff coverage gate (${minDiffCoveragePct}%) requires per-file line coverage data, but none was present.`);
    }
    return {
      passed: reasons.length === 0,
      coveredLines: 0,
      totalTrackedAddedLines: 0,
      uncoveredByFile: {},
      reasons
    };
  }

  const normalizedEntries = Object.entries(report.files).map(([f, data]) => ({
    key: f.replace(/\\/g, "/").replace(/^\.\//, ""),
    data
  }));

  let covered = 0;
  let totalTracked = 0;
  const uncoveredByFile: Record<string, number[]> = {};

  for (const change of changes) {
    if (change.status === "D") continue;
    const rel = (change.newFile ?? change.file).replace(/\\/g, "/").replace(/^\.\//, "");
    const match = normalizedEntries.find(
      (entry) => entry.key === rel || entry.key.endsWith(`/${rel}`) || rel.endsWith(`/${entry.key}`)
    );
    if (!match) continue;

    for (const added of change.additions) {
      if (added.newLine === undefined) continue;
      const hits = match.data.lines[added.newLine];
      if (hits === undefined) continue;
      totalTracked += 1;
      if (hits > 0) {
        covered += 1;
      } else {
        if (!uncoveredByFile[rel]) uncoveredByFile[rel] = [];
        uncoveredByFile[rel].push(added.newLine);
      }
    }
  }

  const diffCoveragePct = totalTracked > 0 ? Number(((covered / totalTracked) * 100).toFixed(2)) : undefined;
  if (minDiffCoveragePct !== undefined && diffCoveragePct !== undefined && diffCoveragePct < minDiffCoveragePct) {
    reasons.push(`Diff coverage on added lines (${diffCoveragePct.toFixed(2)}%) is below threshold (${minDiffCoveragePct}%).`);
  }

  return {
    passed: reasons.length === 0,
    coveredLines: covered,
    totalTrackedAddedLines: totalTracked,
    ...(diffCoveragePct !== undefined ? { diffCoveragePct } : {}),
    uncoveredByFile,
    reasons
  };
}
