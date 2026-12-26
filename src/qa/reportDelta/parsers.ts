import fs from "node:fs/promises";
import { type FileCoverageData, type NormalizedTestReport, emptyFileCoverage } from "./types";

export async function parseTestReportFile(filePath: string): Promise<NormalizedTestReport> {
  const content = await fs.readFile(filePath, "utf8");
  return parseTestReportContent(content, filePath);
}

export function parseTestReportContent(content: string, hint = ""): NormalizedTestReport {
  const trimmed = content.trim();
  if (
    trimmed.startsWith("TN:") ||
    trimmed.startsWith("SF:") ||
    trimmed.includes("\nSF:") ||
    hint.toLowerCase().endsWith(".info") ||
    hint.toLowerCase().includes("lcov")
  ) {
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

function parseLcov(content: string): NormalizedTestReport {
  let totalLF = 0;
  let totalLH = 0;
  let totalBRF = 0;
  let totalBRH = 0;
  let totalFNF = 0;
  let totalFNH = 0;
  const files: Record<string, FileCoverageData> = {};
  let currentFile: string | undefined;
  let currentData: FileCoverageData | undefined;

  const finalizeFile = (): void => {
    if (!currentFile || !currentData) return;
    if (currentData.linesFound === 0) {
      const entries = Object.values(currentData.lines);
      currentData.linesFound = entries.length;
      currentData.linesHit = entries.filter((h) => h > 0).length;
    }
    files[currentFile] = currentData;
    currentFile = undefined;
    currentData = undefined;
  };

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("SF:")) {
      finalizeFile();
      currentFile = line.slice(3).trim().replace(/\\/g, "/");
      currentData = files[currentFile] ?? emptyFileCoverage();
    } else if (line.startsWith("DA:") && currentData) {
      const [lineStr, hitStr] = line.slice(3).split(",");
      const lineNum = Number(lineStr);
      const hits = Number(hitStr);
      if (Number.isInteger(lineNum) && lineNum > 0 && Number.isFinite(hits)) {
        currentData.lines[lineNum] = (currentData.lines[lineNum] ?? 0) + hits;
      }
    } else if (line.startsWith("LF:")) {
      const val = Number(line.slice(3)) || 0;
      totalLF += val;
      if (currentData) currentData.linesFound += val;
    } else if (line.startsWith("LH:")) {
      const val = Number(line.slice(3)) || 0;
      totalLH += val;
      if (currentData) currentData.linesHit += val;
    } else if (line.startsWith("BRF:")) {
      const val = Number(line.slice(4)) || 0;
      totalBRF += val;
      if (currentData) currentData.branchesFound += val;
    } else if (line.startsWith("BRH:")) {
      const val = Number(line.slice(4)) || 0;
      totalBRH += val;
      if (currentData) currentData.branchesHit += val;
    } else if (line.startsWith("FNF:")) {
      const val = Number(line.slice(4)) || 0;
      totalFNF += val;
      if (currentData) currentData.functionsFound += val;
    } else if (line.startsWith("FNH:")) {
      const val = Number(line.slice(4)) || 0;
      totalFNH += val;
      if (currentData) currentData.functionsHit += val;
    } else if (line === "end_of_record") {
      finalizeFile();
    }
  }
  finalizeFile();

  // Fallback to DA: aggregates if LF/LH summary tags were omitted
  if (totalLF === 0) {
    for (const f of Object.values(files)) {
      totalLF += f.linesFound;
      totalLH += f.linesHit;
    }
  }

  return {
    format: "lcov",
    totalTests: 0,
    passedTests: 0,
    skippedTests: 0,
    failedTests: 0,
    lineCoveragePct: totalLF > 0 ? Number(((totalLH / totalLF) * 100).toFixed(2)) : 0,
    ...(totalBRF > 0 ? { branchCoveragePct: Number(((totalBRH / totalBRF) * 100).toFixed(2)) } : {}),
    ...(totalFNF > 0 ? { functionCoveragePct: Number(((totalFNH / totalFNF) * 100).toFixed(2)) } : {}),
    ...(Object.keys(files).length > 0 ? { files } : {})
  };
}

function parseCobertura(xml: string): NormalizedTestReport {
  const covTag = /<coverage\b([^>]*)>/i.exec(xml)?.[1] ?? "";
  const rateMatch = /\bline-rate=["']([\d.]+)["']/i.exec(covTag);
  const branchRateMatch = /\bbranch-rate=["']([\d.]+)["']/i.exec(covTag);
  const linesValid = Number(/\blines-valid=["'](\d+)["']/i.exec(covTag)?.[1] ?? 0);
  const linesCovered = Number(/\blines-covered=["'](\d+)["']/i.exec(covTag)?.[1] ?? 0);
  const branchesValid = Number(/\bbranches-valid=["'](\d+)["']/i.exec(covTag)?.[1] ?? 0);
  const branchesCovered = Number(/\bbranches-covered=["'](\d+)["']/i.exec(covTag)?.[1] ?? 0);

  const files: Record<string, FileCoverageData> = {};
  const classBlocks = xml.matchAll(/<class\b([^>]*)>([\s\S]*?)<\/class>/gi);
  for (const cls of classBlocks) {
    const filename = /\bfilename=["']([^"']+)["']/i.exec(cls[1])?.[1]?.replace(/\\/g, "/");
    if (!filename) continue;
    const data = files[filename] ?? emptyFileCoverage();
    for (const lineMatch of cls[2].matchAll(/<line\b([^>]*)\/?>/gi)) {
      const attrs = lineMatch[1];
      const num = Number(/\bnumber=["'](\d+)["']/i.exec(attrs)?.[1] ?? 0);
      const hits = Number(/\bhits=["'](\d+)["']/i.exec(attrs)?.[1] ?? 0);
      if (num > 0) {
        data.lines[num] = (data.lines[num] ?? 0) + hits;
        data.linesFound += 1;
        if (hits > 0) data.linesHit += 1;
      }
      const condCov = /\bcondition-coverage=["'][\d.]+%\s*\((\d+)\/(\d+)\)["']/i.exec(attrs);
      if (condCov) {
        data.branchesHit += Number(condCov[1]);
        data.branchesFound += Number(condCov[2]);
      }
    }
    files[filename] = data;
  }

  let pct: number;
  if (rateMatch) {
    pct = Number((Number(rateMatch[1]) * 100).toFixed(2));
  } else if (linesValid > 0) {
    pct = Number(((linesCovered / linesValid) * 100).toFixed(2));
  } else {
    const totals = Object.values(files).reduce((acc, f) => ({ found: acc.found + f.linesFound, hit: acc.hit + f.linesHit }), { found: 0, hit: 0 });
    pct = totals.found > 0 ? Number(((totals.hit / totals.found) * 100).toFixed(2)) : 0;
  }

  const branchCoveragePct = branchRateMatch
    ? Number((Number(branchRateMatch[1]) * 100).toFixed(2))
    : branchesValid > 0
      ? Number(((branchesCovered / branchesValid) * 100).toFixed(2))
      : undefined;

  return {
    format: "cobertura",
    totalTests: 0,
    passedTests: 0,
    skippedTests: 0,
    failedTests: 0,
    lineCoveragePct: pct,
    ...(branchCoveragePct !== undefined ? { branchCoveragePct } : {}),
    ...(Object.keys(files).length > 0 ? { files } : {})
  };
}

function parseJunit(xml: string): NormalizedTestReport {
  // Walk testsuite open/close tokens to count only LEAF <testsuite> nodes, avoiding
  // double-counting when nested <testsuite> wrappers roll up child totals.
  const tokenRe = /<(\/?)testsuite\b([^>]*?)(\/?)>/gi;
  interface SuiteFrame {
    attrs: string;
    hasChildSuite: boolean;
  }
  const stack: SuiteFrame[] = [];
  const leafAttrs: string[] = [];

  for (const match of xml.matchAll(tokenRe)) {
    const isClose = match[1] === "/";
    const attrs = match[2];
    const isSelfClosing = match[3] === "/";
    if (isClose) {
      const frame = stack.pop();
      if (frame && !frame.hasChildSuite) leafAttrs.push(frame.attrs);
    } else if (isSelfClosing) {
      if (stack.length > 0) stack[stack.length - 1].hasChildSuite = true;
      leafAttrs.push(attrs);
    } else {
      if (stack.length > 0) stack[stack.length - 1].hasChildSuite = true;
      stack.push({ attrs, hasChildSuite: false });
    }
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (!frame.hasChildSuite) leafAttrs.push(frame.attrs);
  }

  let total = 0;
  let skipped = 0;
  let failed = 0;
  for (const attrs of leafAttrs) {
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid Vitest/Jest JSON report: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Vitest/Jest JSON report: expected a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;
  const hasNumTotal = typeof obj.numTotalTests === "number" && Number.isFinite(obj.numTotalTests);
  const hasTestResults = Array.isArray(obj.testResults);
  if (!hasNumTotal && !hasTestResults) {
    throw new Error("Invalid Vitest/Jest JSON report: missing numeric 'numTotalTests' and 'testResults' array.");
  }

  const num = (key: string): number => (typeof obj[key] === "number" && Number.isFinite(obj[key] as number) ? (obj[key] as number) : 0);
  let total = hasNumTotal ? (obj.numTotalTests as number) : 0;
  let skipped = num("numPendingTests") + num("numSkippedTests") + num("numTodoTests");
  let failed = num("numFailedTests");
  let passed = typeof obj.numPassedTests === "number" ? obj.numPassedTests : Math.max(0, total - skipped - failed);

  if (!hasNumTotal && hasTestResults) {
    total = 0;
    passed = 0;
    skipped = 0;
    failed = 0;
    for (const suite of obj.testResults as Array<Record<string, unknown>>) {
      const assertions = Array.isArray(suite.assertionResults) ? (suite.assertionResults as Array<Record<string, unknown>>) : [];
      for (const a of assertions) {
        total += 1;
        if (a.status === "passed") passed += 1;
        else if (a.status === "failed") failed += 1;
        else skipped += 1;
      }
    }
  }

  return {
    format: "vitest_jest_json",
    totalTests: total,
    passedTests: passed,
    skippedTests: skipped,
    failedTests: failed
  };
}
