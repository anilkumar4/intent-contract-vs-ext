import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { detectFindings } from "../detectors";
import { detectTestIntegrityV2 } from "../detectors/testIntegrityV2";
import { parseContract } from "../contract/loader";
import type { ChangeStatus, FileChange } from "../detectors/types";

export interface PolicyTestFixture {
  name: string;
  contract?: string;
  expect: "pass" | "fail";
  expect_rule?: string;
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

export async function runPolicyTestFile(root: string, fixtureFile = ".intent/policy.test.yaml"): Promise<PolicyTestSuiteResult> {
  const resolved = path.resolve(root, fixtureFile);
  const raw = await fs.readFile(resolved, "utf8");
  const parsed = parseYaml(raw) as { policy?: string; tests?: PolicyTestFixture[] };
  if (!parsed || !Array.isArray(parsed.tests)) {
    throw new Error(`Invalid policy test fixture ${fixtureFile}: expected a "tests" array.`);
  }

  let defaultContractYaml: string | undefined;
  if (parsed.policy) {
    defaultContractYaml = await fs.readFile(path.resolve(root, parsed.policy), "utf8");
  }

  const cases: PolicyTestCaseResult[] = [];
  for (const fixture of parsed.tests) {
    const contractPath = fixture.contract ? path.resolve(root, fixture.contract) : undefined;
    const contractYaml = contractPath
      ? await fs.readFile(contractPath, "utf8")
      : defaultContractYaml;
    if (!contractYaml) {
      throw new Error(`Policy test "${fixture.name}" requires "policy" at top level or "contract" on the test case.`);
    }
    const contract = parseContract(contractYaml, fixture.contract ?? parsed.policy ?? "policy.yaml");

    const fileChanges: FileChange[] = fixture.changes.map((item) => ({
      status: item.status ?? "M",
      file: item.file.replace(/\\/g, "/"),
      binary: false,
      beforeContent: item.before,
      afterContent: item.after,
      additions: (item.additions ?? []).map((text, idx) => ({ kind: "add" as const, text, newLine: idx + 1 })),
      deletions: (item.deletions ?? []).map((text, idx) => ({ kind: "delete" as const, text, oldLine: idx + 1 }))
    }));

    const findings = [
      ...detectFindings({ changes: fileChanges }, contract),
      ...(contract.forbid.includes("test_weakening") ? await detectTestIntegrityV2(fileChanges) : [])
    ];
    const hasError = findings.some((f) => f.severity === "error");
    const actual: "pass" | "fail" = hasError ? "fail" : "pass";

    let ok = actual === fixture.expect;
    let matchedRule: string | undefined;
    let reason: string | undefined;

    if (!ok) {
      reason = `Expected ${fixture.expect} but got ${actual} (${findings.length} finding(s)).`;
    } else if (fixture.expect_rule) {
      const ruleHit = findings.find((f) => f.rule === fixture.expect_rule || f.detector === fixture.expect_rule);
      if (ruleHit) {
        matchedRule = ruleHit.rule ?? ruleHit.detector;
      } else {
        ok = false;
        reason = `Expected rule "${fixture.expect_rule}" was not triggered.`;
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
