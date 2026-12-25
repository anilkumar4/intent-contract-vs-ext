import fs from "node:fs/promises";

export interface NormalizedTestReport {
  format: "lcov" | "cobertura" | "junit" | "vitest_jest_json";
  totalTests: number;
  passedTests: number;
  skippedTests: number;
  failedTests: number;
  lineCoveragePct?: number;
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
  };
}

export async function parseTestReportFile(filePath: string): Promise<NormalizedTestReport> {
  const content = await fs.readFile(filePath, "utf8");
  return parseTestReportContent(content, filePath);
}

export function parseTestReportContent(content: string, hint = ""): NormalizedTestReport {
  const trimmed = content.trim();
  if (trimmed.startsWith("TN:") || trimmed.includes("\nSF:") || hint.toLowerCase().endsWith(".info") || hint.toLowerCase().includes("lcov")) {
    return parseLcov(content);
  }
  if (trimmed.startsWith("{")) {
    return parseVitestOrJestJson(trimmed);
  }
  if (/<coverage\b/i.test(trimmed)) {
    return parseCobertura(trimmed);
  }
  if (/<testsuites?\b/i.test(trimmed)) {
    return parseJunit(trimmed);
  }
  throw new Error(`Unsupported test/coverage report format: ${hint || "unknown"}`);
}

export function compareTestReports(
  baseline: NormalizedTestReport,
  current: NormalizedTestReport,
  minCoveragePct?: number
): TestDeltaComparison {
  const reasons: string[] = [];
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
  if (minCoveragePct !== undefined && current.lineCoveragePct !== undefined && current.lineCoveragePct < minCoveragePct) {
    reasons.push(`Line coverage (${current.lineCoveragePct.toFixed(2)}%) is below minimum threshold (${minCoveragePct}%).`);
  }

  return {
    passed: reasons.length === 0,
    reasons,
    baseline,
    current,
    delta: {
      executed: executedCurr - executedBase,
      skipped: current.skippedTests - baseline.skippedTests,
      ...(coverageDelta !== undefined ? { coveragePct: coverageDelta } : {})
    }
  };
}

function parseLcov(content: string): NormalizedTestReport {
  let found = 0;
  let hit = 0;
  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith("LF:")) found += Number(line.slice(3)) || 0;
    else if (line.startsWith("LH:")) hit += Number(line.slice(3)) || 0;
  }
  return {
    format: "lcov",
    totalTests: 0,
    passedTests: 0,
    skippedTests: 0,
    failedTests: 0,
    lineCoveragePct: found > 0 ? Number(((hit / found) * 100).toFixed(2)) : 0
  };
}

function parseCobertura(xml: string): NormalizedTestReport {
  const rateMatch = /<coverage[^>]*\bline-rate=["']([\d.]+)["']/i.exec(xml);
  const pct = rateMatch ? Number((Number(rateMatch[1]) * 100).toFixed(2)) : 0;
  return {
    format: "cobertura",
    totalTests: 0,
    passedTests: 0,
    skippedTests: 0,
    failedTests: 0,
    lineCoveragePct: pct
  };
}

function parseJunit(xml: string): NormalizedTestReport {
  let total = 0;
  let skipped = 0;
  let failed = 0;
  const tags = [...xml.matchAll(/<testsuite\b([^>]*)>/gi)];
  for (const match of tags) {
    const attrs = match[1];
    total += Number(/\btests=["'](\d+)["']/i.exec(attrs)?.[1] ?? 0);
    skipped += Number(/\b(?:skipped|disabled)=["'](\d+)["']/i.exec(attrs)?.[1] ?? 0);
    failed += Number(/\bfailures=["'](\d+)["']/i.exec(attrs)?.[1] ?? 0);
    failed += Number(/\berrors=["'](\d+)["']/i.exec(attrs)?.[1] ?? 0);
  }
  return {
    format: "junit",
    totalTests: total,
    passedTests: Math.max(0, total - skipped - failed),
    skippedTests: skipped,
    failedTests: failed
  };
}

function parseVitestOrJestJson(raw: string): NormalizedTestReport {
  const parsed = JSON.parse(raw) as {
    numTotalTests?: number;
    numPassedTests?: number;
    numPendingTests?: number;
    numSkippedTests?: number;
    numTodoTests?: number;
    numFailedTests?: number;
  };
  const total = parsed.numTotalTests ?? 0;
  const skipped = (parsed.numPendingTests ?? 0) + (parsed.numSkippedTests ?? 0) + (parsed.numTodoTests ?? 0);
  const failed = parsed.numFailedTests ?? 0;
  const passed = parsed.numPassedTests ?? Math.max(0, total - skipped - failed);
  return {
    format: "vitest_jest_json",
    totalTests: total,
    passedTests: passed,
    skippedTests: skipped,
    failedTests: failed
  };
}
