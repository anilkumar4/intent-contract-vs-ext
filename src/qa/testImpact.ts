import path from "node:path";
import type { FileChange, Finding } from "../detectors/types";
import { makeFinding } from "../detectors/finding";

export interface TestImpactReport {
  modifiedProductionFiles: string[];
  modifiedTestFiles: string[];
  impactedTests: string[];
  untestedProductionFiles: string[];
}

export function analyzeTestImpact(changes: FileChange[], requireTestsForChanges = false): {
  report: TestImpactReport;
  findings: Finding[];
} {
  const modifiedProd: string[] = [];
  const modifiedTests: string[] = [];
  for (const change of changes) {
    if (change.status === "D") continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (isTestPath(file)) modifiedTests.push(file);
    else if (isProductionCodePath(file)) modifiedProd.push(file);
  }

  const untested: string[] = [];
  for (const prodFile of modifiedProd) {
    const stem = path.posix.basename(prodFile).replace(/\.[a-z0-9]+$/i, "").toLowerCase();
    const hasRelatedTest = modifiedTests.some((testFile) => {
      const testBase = path.posix.basename(testFile).toLowerCase();
      return stem.length > 1 && testBase.includes(stem);
    });
    if (!hasRelatedTest) untested.push(prodFile);
  }

  const findings: Finding[] = [];
  if (requireTestsForChanges) {
    for (const file of untested) {
      findings.push(makeFinding(
        "test_weakening", file, "missing_test_update", `Modified ${file} without related test update`, "warning",
        `Production file "${file}" changed with no corresponding test file update.`,
        1,
        "Add or update a test covering this behavior change, or disable require_tests_for_changes for this task.",
        `missing_test:${file}`
      ));
    }
  }

  return {
    report: {
      modifiedProductionFiles: modifiedProd.sort(),
      modifiedTestFiles: modifiedTests.sort(),
      impactedTests: modifiedTests.sort(),
      untestedProductionFiles: untested.sort()
    },
    findings
  };
}

function isTestPath(file: string): boolean {
  return /\.(?:test|spec)\.[a-z0-9]+$/i.test(file) ||
    /(?:^|\/)test_.+\.py$/i.test(file) ||
    /_test\.(?:py|go)$/i.test(file) ||
    /(?:Test|Tests)\.(?:java|kt|cs)$/i.test(file);
}

function isProductionCodePath(file: string): boolean {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|java|kt|cs|rs)$/i.test(file) &&
    !/(?:^|\/)(?:test|tests|__tests__|dist|out|build|node_modules)\//i.test(file) &&
    !isTestPath(file);
}
