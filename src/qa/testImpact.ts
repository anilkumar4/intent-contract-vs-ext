import path from "node:path";
import type { FileChange, Finding } from "../detectors/types";
import type { ResolvedImportEdge } from "../detectors/architectureDrift";
import { makeFinding } from "../detectors/finding";

export interface TestImpactReport {
  modifiedProductionFiles: string[];
  modifiedTestFiles: string[];
  impactedTests: string[];
  untestedProductionFiles: string[];
}

export interface TestImpactOptions {
  fileEdges?: ResolvedImportEdge[];
}

export function analyzeTestImpact(
  changes: FileChange[],
  requireTestsForChanges = false,
  options: TestImpactOptions = {}
): {
  report: TestImpactReport;
  findings: Finding[];
} {
  const modifiedProd: string[] = [];
  const modifiedTests: string[] = [];
  const inlineEdges: ResolvedImportEdge[] = [];

  for (const change of changes) {
    if (change.status === "D") continue;
    const file = normalizeRepoPath(change.newFile ?? change.file);
    if (isTestPath(file)) {
      modifiedTests.push(file);
      if (change.afterContent && (!options.fileEdges || options.fileEdges.length === 0)) {
        for (const spec of extractRelativeImports(change.afterContent)) {
          const resolved = resolveRelativeCandidate(file, spec);
          if (resolved) {
            inlineEdges.push({ sourceFile: file, targetFile: resolved, line: 1, specifier: spec });
          }
        }
      }
    } else if (isProductionCodePath(file)) {
      modifiedProd.push(file);
    }
  }

  const allEdges = [...(options.fileEdges ?? []), ...inlineEdges];
  const reverseGraph = buildReverseImportGraph(allEdges);
  const modifiedTestSet = new Set(modifiedTests);
  const impactedSet = new Set<string>(modifiedTests);
  const untested: string[] = [];

  for (const prodFile of modifiedProd) {
    const graphImpactedTests = findReverseImpactedTests(prodFile, reverseGraph);
    for (const t of graphImpactedTests) impactedSet.add(t);

    const hasGraphTestUpdated = graphImpactedTests.some((t) => modifiedTestSet.has(t));
    if (hasGraphTestUpdated) continue;

    // Fallback when import graph doesn't cover the file: exact stem match only (never loose substring).
    const prodStem = fileStem(prodFile);
    const hasExactStemMatch = modifiedTests.some((testFile) => testStem(testFile) === prodStem && prodStem.length > 0);
    if (!hasExactStemMatch) {
      untested.push(prodFile);
    }
  }

  const findings: Finding[] = [];
  if (requireTestsForChanges) {
    for (const file of untested) {
      findings.push(makeFinding(
        "test_impact", file, "missing_test_update", `Modified ${file} without related test update`, "warning",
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
      impactedTests: [...impactedSet].sort(),
      untestedProductionFiles: untested.sort()
    },
    findings
  };
}

function buildReverseImportGraph(edges: ResolvedImportEdge[]): Map<string, Set<string>> {
  const reverse = new Map<string, Set<string>>();
  for (const edge of edges) {
    const src = normalizeRepoPath(edge.sourceFile);
    const dst = normalizeRepoPath(edge.targetFile);
    if (!reverse.has(dst)) reverse.set(dst, new Set());
    reverse.get(dst)!.add(src);
  }
  return reverse;
}

function findReverseImpactedTests(prodFile: string, reverseGraph: Map<string, Set<string>>): string[] {
  const start = normalizeRepoPath(prodFile);
  const visited = new Set<string>([start]);
  const queue: string[] = [start];
  const tests: string[] = [];

  const seedKeys = [start, stripExtension(start)];
  for (const seed of seedKeys) {
    const direct = reverseGraph.get(seed);
    if (!direct) continue;
    for (const importer of direct) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (current !== start && isTestPath(current)) {
      tests.push(current);
      continue;
    }
    const importers = reverseGraph.get(current) ?? reverseGraph.get(stripExtension(current));
    if (!importers) continue;
    for (const importer of importers) {
      if (!visited.has(importer)) {
        visited.add(importer);
        queue.push(importer);
      }
    }
  }
  return tests;
}

function extractRelativeImports(content: string): string[] {
  const specs: string[] = [];
  const re = /(?:from\s+["'](\.[^"']+)["']|require\s*\(\s*["'](\.[^"']+)["']\)|import\s*\(\s*["'](\.[^"']+)["']\))/g;
  for (const m of content.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3];
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveRelativeCandidate(fromFile: string, specifier: string): string | undefined {
  const dir = path.posix.dirname(fromFile);
  const joined = path.posix.normalize(path.posix.join(dir, specifier));
  if (joined.startsWith("..")) return undefined;
  return stripExtension(joined);
}

function normalizeRepoPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function stripExtension(file: string): string {
  return file.replace(/\.(?:[mc]?[jt]sx?|py|go|java|kt|cs|rs)$/i, "");
}

function fileStem(file: string): string {
  return path.posix.basename(file).replace(/\.[a-z0-9]+$/i, "").toLowerCase();
}

function testStem(file: string): string {
  return path.posix
    .basename(file)
    .replace(/\.(?:test|spec)\.[a-z0-9]+$/i, "")
    .replace(/^test_/, "")
    .replace(/_test\.(?:py|go)$/i, "")
    .replace(/(?:Tests?)\.(?:java|kt|cs)$/i, "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase();
}

function isTestPath(file: string): boolean {
  return /\.(?:test|spec)\.[a-z0-9]+$/i.test(file) ||
    /(?:^|\/)__tests__\//i.test(file) ||
    /(?:^|\/)test_.+\.py$/i.test(file) ||
    /_test\.(?:py|go)$/i.test(file) ||
    /(?:Test|Tests)\.(?:java|kt|cs)$/i.test(file);
}

function isProductionCodePath(file: string): boolean {
  return /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|py|go|java|kt|cs|rs)$/i.test(file) &&
    !/(?:^|\/)(?:test|tests|__tests__|dist|out|build|node_modules)\//i.test(file) &&
    !isTestPath(file);
}
