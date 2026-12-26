import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { applyContractPolicyAdjustments, detectFindings } from "../detectors";
import { detectApiBreakingChanges } from "../detectors/apiContract";
import { analyzeArchitectureDrift } from "../detectors/architectureDrift";
import { detectDeniedLicenses } from "../detectors/dependencies";
import { detectTestIntegrityV2 } from "../detectors/testIntegrityV2";
import { parseContract } from "../contract/loader";
import type { ChangeStatus, FileChange, Finding, Severity } from "../detectors/types";

export interface PolicyTestFixture {
  name: string;
  contract?: string;
  expect: "pass" | "fail";
  expect_rule?: string;
  expect_severity?: Severity;
  changes: Array<{
    status?: ChangeStatus;
    file: string;
    before?: string;
    after?: string;
    additions?: string[];
    deletions?: string[];
  }>;
}

export interface PolicyTestCaseResult {
  name: string;
  passed: boolean;
  expected: "pass" | "fail";
  actual: "pass" | "fail";
  matchedRule?: string;
  reason?: string;
}

export interface PolicyTestSuiteResult {
  passed: boolean;
  total: number;
  passedCount: number;
  failedCount: number;
  cases: PolicyTestCaseResult[];
}

function assertContainedInRepo(root: string, candidate: string, label: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(resolvedRoot, candidate);
  const rel = path.relative(resolvedRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Policy test ${label} escapes repository root: ${candidate}`);
  }
  return resolved;
}

function dedupeFindings(findings: Finding[]): Finding[] {
  return [
    ...new Map(
      findings.map((f) => [`${f.id}\0${f.detector}\0${f.rule ?? ""}\0${f.line ?? 0}`, f])
    ).values()
  ];
}

export async function runPolicyTestFile(root: string, fixtureFile = ".intent/policy.test.yaml"): Promise<PolicyTestSuiteResult> {
  const resolved = assertContainedInRepo(root, fixtureFile, "fixture file");
  const raw = await fs.readFile(resolved, "utf8");
  const parsed = parseYaml(raw) as { policy?: string; tests?: PolicyTestFixture[] };
  if (!parsed || !Array.isArray(parsed.tests)) {
    throw new Error(`Invalid policy test fixture ${fixtureFile}: expected a "tests" array.`);
  }

  let defaultContractYaml: string | undefined;
  let defaultPolicyPath = "policy.yaml";
  if (parsed.policy) {
    const policyResolved = assertContainedInRepo(root, parsed.policy, "policy path");
    defaultContractYaml = await fs.readFile(policyResolved, "utf8");
    defaultPolicyPath = parsed.policy;
  }

  const cases: PolicyTestCaseResult[] = [];
  for (const fixture of parsed.tests) {
    const contractPath = fixture.contract
      ? assertContainedInRepo(root, fixture.contract, `contract for "${fixture.name}"`)
      : undefined;
    const contractYaml = contractPath
      ? await fs.readFile(contractPath, "utf8")
      : defaultContractYaml;
    if (!contractYaml) {
      throw new Error(`Policy test "${fixture.name}" requires "policy" at top level or "contract" on the test case.`);
    }
    const contractFileLabel = fixture.contract ?? defaultPolicyPath;
    const contract = parseContract(contractYaml, contractFileLabel);

    const fileChanges: FileChange[] = fixture.changes.map((item) => ({
      status: item.status ?? "M",
      file: item.file.replace(/\\/g, "/"),
      binary: false,
      beforeContent: item.before,
      afterContent: item.after,
      additions: (item.additions ?? []).map((text, idx) => ({ kind: "add" as const, text, newLine: idx + 1 })),
      deletions: (item.deletions ?? []).map((text, idx) => ({ kind: "delete" as const, text, oldLine: idx + 1 }))
    }));

    const [apiFindings, licenseFindings, testV2Findings, archAnalysis] = await Promise.all([
      detectApiBreakingChanges(fileChanges, contract),
      detectDeniedLicenses(root, fileChanges, contract),
      contract.forbid.includes("test_weakening") ? detectTestIntegrityV2(fileChanges) : Promise.resolve([]),
      contract.architecture && contract.forbid.includes("architecture_drift")
        ? analyzeArchitectureDrift(root, "HEAD", { changes: fileChanges }, contract, contractFileLabel, root).catch(() => undefined)
        : Promise.resolve(undefined)
    ]);

    const findings = dedupeFindings([
      ...detectFindings({ changes: fileChanges }, contract),
      ...applyContractPolicyAdjustments(apiFindings, contract),
      ...applyContractPolicyAdjustments(licenseFindings, contract),
      ...applyContractPolicyAdjustments(testV2Findings, contract),
      ...(archAnalysis ? applyContractPolicyAdjustments(archAnalysis.findings, contract) : [])
    ]);

    const hasError = findings.some((f) => f.severity === "error");
    const actual: "pass" | "fail" = hasError ? "fail" : "pass";

    let ok = actual === fixture.expect;
    let matchedRule: string | undefined;
    let reason: string | undefined;

    if (!ok) {
      reason = `Expected ${fixture.expect} but got ${actual} (${findings.length} finding(s)).`;
    } else if (fixture.expect_rule) {
      const ruleHit = findings.find((f) =>
        (f.rule === fixture.expect_rule || f.detector === fixture.expect_rule) &&
        (!fixture.expect_severity || f.severity === fixture.expect_severity)
      );
      if (ruleHit) {
        matchedRule = ruleHit.rule ?? ruleHit.detector;
      } else {
        ok = false;
        reason = fixture.expect_severity
          ? `Expected rule "${fixture.expect_rule}" with severity "${fixture.expect_severity}" was not triggered.`
          : `Expected rule "${fixture.expect_rule}" was not triggered.`;
      }
    } else if (fixture.expect_severity) {
      const sevHit = findings.find((f) => f.severity === fixture.expect_severity);
      if (!sevHit) {
        ok = false;
        reason = `Expected at least one finding with severity "${fixture.expect_severity}".`;
      }
    }

    cases.push({ name: fixture.name, passed: ok, expected: fixture.expect, actual, matchedRule, reason });
  }

  const passedCount = cases.filter((c) => c.passed).length;
  return {
    passed: passedCount === cases.length,
    total: cases.length,
    passedCount,
    failedCount: cases.length - passedCount,
    cases
  };
}
