export interface FileCoverageData {
  lines: Record<number, number>;
  linesFound: number;
  linesHit: number;
  branchesFound: number;
  branchesHit: number;
  functionsFound: number;
  functionsHit: number;
}

export interface NormalizedTestReport {
  format: "lcov" | "cobertura" | "junit" | "vitest_jest_json";
  totalTests: number;
  passedTests: number;
  skippedTests: number;
  failedTests: number;
  lineCoveragePct?: number;
  branchCoveragePct?: number;
  functionCoveragePct?: number;
  files?: Record<string, FileCoverageData>;
}

export interface TestDeltaComparison {
  passed: boolean;
  reasons: string[];
  baseline: NormalizedTestReport;
  current: NormalizedTestReport;
  delta: {
    executed: number;
    skipped: number;
    coveragePct?: number;
    branchCoveragePct?: number;
    functionCoveragePct?: number;
  };
}

export interface DiffCoverageResult {
  passed: boolean;
  coveredLines: number;
  totalTrackedAddedLines: number;
  diffCoveragePct?: number;
  uncoveredByFile: Record<string, number[]>;
  reasons: string[];
}

export function emptyFileCoverage(): FileCoverageData {
  return {
    lines: {},
    linesFound: 0,
    linesHit: 0,
    branchesFound: 0,
    branchesHit: 0,
    functionsFound: 0,
    functionsHit: 0
  };
}
