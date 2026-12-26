import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mergePolicyStack, PolicyMergeError } from "../../src/contract/merger";
import {
  discoverContracts,
  loadEffectiveContractFromTree,
  parsePolicyDocument,
  PolicyParseError
} from "../../src/contract/loader";
import { applyContractPolicyAdjustments, detectFindings } from "../../src/detectors";
import { highRiskRule } from "../../src/detectors/highRisk";
import { makeFinding } from "../../src/detectors/finding";
import type { FileChange } from "../../src/detectors/types";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
}

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase6-policy-"));
  tempDirs.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "t@example.invalid"]);
  return root;
}

describe("Phase 6 PR 1 — Fail-Closed Policy Kernel", () => {
  it("blocks downstream ignore and high_risk.exclude bypasses while allowing unrelated sibling paths", () => {
    const tier1 = parsePolicyDocument(`
schema_version: 2
tier: policy
name: org-policy
scope:
  read_only: ["src/auth/**"]
high_risk:
  packs: ["iac"]
  include: ["infra/**"]
forbid: [high_risk_files]
allow_exceptions: true
`, ".intent/policy.yaml");

    const ignoreSubset = parsePolicyDocument(`
name: task-ignore
intent: Try ignoring a nested auth file
scope:
  modify: ["src/**"]
ignore: ["src/auth/login.ts"]
allow_exceptions: true
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: ignoreSubset }
    })).toThrow(PolicyMergeError);

    const ignoreIntent = parsePolicyDocument(`
name: task-intent
intent: Try ignoring .intent
scope:
  modify: ["src/**"]
ignore: [".intent/policy.yaml"]
allow_exceptions: true
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: ignoreIntent }
    })).toThrow(PolicyMergeError);

    const ignoreWildcard = parsePolicyDocument(`
name: task-wild
intent: Try wildcard ignore
scope:
  modify: ["src/**"]
ignore: ["**/*"]
allow_exceptions: true
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: ignoreWildcard }
    })).toThrow(PolicyMergeError);

    const excludeSubset = parsePolicyDocument(`
name: task-excl
intent: Try excluding prod tf
scope:
  modify: ["src/**"]
high_risk:
  exclude: ["infra/prod.tf"]
allow_exceptions: true
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: excludeSubset }
    })).toThrow(PolicyMergeError);

    const excludePack = parsePolicyDocument(`
name: task-pack
intent: Try excluding k8s pack file
scope:
  modify: ["src/**"]
high_risk:
  exclude: ["k8s/deploy.yaml"]
allow_exceptions: true
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: excludePack }
    })).toThrow(PolicyMergeError);

    // Non-overlapping sibling directory ("src/author/**") must NOT falsely collide with "src/auth/**".
    const siblingTask = parsePolicyDocument(`
name: task-sibling
intent: Ignore unrelated src/author/**
scope:
  modify: ["src/**"]
ignore: ["src/author/**"]
allow_exceptions: true
`, ".intent/task.yaml");

    const merged = mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: siblingTask }
    });
    expect(merged.contract.ignore).toEqual(["src/author/**"]);

    // Runtime defense-in-depth: even if a crafted task exclude sneaks onto merged contract, upstream packs/include still win.
    const crafted = {
      ...merged.contract,
      high_risk: { ...merged.contract.high_risk, exclude: ["infra/p?od.tf", "k8s/*.yaml"] },
      ignore: ["src/a?th/login.ts", "infra/p?od.tf"]
    };
    expect(highRiskRule("infra/prod.tf", crafted)).toBe("custom_high_risk");
    expect(highRiskRule("k8s/app.yaml", crafted)).toBe("kubernetes");

    const roFinding = makeFinding("scope", "src/auth/login.ts", "read_only", "ev", "error", "RO");
    const hrFinding = makeFinding("high_risk_files", "infra/prod.tf", "custom_high_risk", "ev", "error", "HR");
    const adjusted = applyContractPolicyAdjustments([roFinding, hrFinding], crafted);
    expect(adjusted.map((f) => f.file)).toEqual(["src/auth/login.ts", "infra/prod.tf"]);
  });

  it("blocks downgrading built-in default-error rules and flipping allow_exceptions false -> true without exceptions block", () => {
    const tier1 = parsePolicyDocument(`
schema_version: 2
tier: policy
name: strict-policy
scope:
  read_only: ["src/core/**"]
forbid: [test_weakening, new_dependencies]
allow_exceptions: false
`, ".intent/policy.yaml");

    const downgradeTask = parsePolicyDocument(`
name: downgrade
intent: Downgrade read_only and test_weakening
scope:
  modify: ["src/**"]
severity_overrides:
  read_only: warning
  test_weakening: warning
allow_exceptions: false
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: downgradeTask }
    })).toThrow(PolicyMergeError);

    const flipExceptions = parsePolicyDocument(`
name: flip
intent: Turn on exceptions
scope:
  modify: ["src/**"]
allow_exceptions: true
`, ".intent/task.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: flipExceptions }
    })).toThrow(PolicyMergeError);

    // Runtime downgrade guard catches even unlisted error rules under multi-tier policy.
    const safeTask = parsePolicyDocument(`
name: safe
intent: Normal change
scope:
  modify: ["src/**"]
allow_exceptions: false
`, ".intent/task.yaml");
    const merged = mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: safeTask }
    });
    const runtimeTampered = {
      ...merged.contract,
      severity_overrides: { some_custom_error_rule: "warning" as const }
    };
    const errFinding = makeFinding("architecture_drift", "src/a.ts", "some_custom_error_rule", "ev", "error", "err");
    expect(applyContractPolicyAdjustments([errFinding], runtimeTampered)[0].severity).toBe("error");
  });

  it("merges architecture layers additively into hybrid mode and rejects layer widening or debt_baseline replacement", () => {
    const tier1 = parsePolicyDocument(`
schema_version: 2
tier: policy
name: arch-t1
scope:
  read_only: []
architecture:
  mode: diagram
  diagram: "docs/system.mmd"
  debt_baseline: ".intent/arch-debt.json"
  layers:
    - name: ui
      globs: ["src/ui/**"]
      can_depend_on: ["domain"]
forbid: [architecture_drift]
allow_exceptions: false
`, ".intent/policy.yaml");

    const tier2 = parsePolicyDocument(`
schema_version: 2
tier: qa
name: arch-t2
scope:
  read_only: []
architecture:
  mode: layered
  layers:
    - name: qa
      globs: ["test/**"]
      can_depend_on: ["ui", "domain"]
forbid: []
allow_exceptions: false
`, ".intent/qa.yaml");

    const task = parsePolicyDocument(`
name: task
intent: Add screen
scope:
  modify: ["src/ui/**"]
allow_exceptions: false
`, ".intent/task.yaml");

    const merged = mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier2: { path: ".intent/qa.yaml", document: tier2 },
      tier3: { path: ".intent/task.yaml", document: task }
    });
    expect(merged.contract.architecture?.mode).toBe("hybrid");
    expect(merged.contract.architecture?.diagram).toBe("docs/system.mmd");
    expect(merged.contract.architecture?.layers?.map((l) => l.name)).toEqual(["ui", "qa"]);

    const widenLayer = parsePolicyDocument(`
name: widen
intent: Widen ui deps
scope:
  modify: ["src/ui/**"]
architecture:
  mode: layered
  layers:
    - name: ui
      globs: ["src/ui/**"]
      can_depend_on: ["domain", "db"]
allow_exceptions: false
`, ".intent/widen.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/widen.yaml", document: widenLayer }
    })).toThrow(PolicyMergeError);

    const replaceDebt = parsePolicyDocument(`
name: debt
intent: Swap debt baseline
scope:
  modify: ["src/ui/**"]
architecture:
  debt_baseline: ".intent/empty-debt.json"
allow_exceptions: false
`, ".intent/debt.yaml");

    expect(() => mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/debt.yaml", document: replaceDebt }
    })).toThrow(PolicyMergeError);
  });

  it("enforces upstream scope.max_modify as an error finding", () => {
    const tier1 = parsePolicyDocument(`
schema_version: 2
tier: policy
name: bounded
scope:
  max_modify: ["src/features/**"]
forbid: []
allow_exceptions: false
`, ".intent/policy.yaml");

    const task = parsePolicyDocument(`
name: wide-task
intent: Edit broadly
scope:
  modify: ["src/**"]
allow_exceptions: false
`, ".intent/task.yaml");

    const merged = mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier3: { path: ".intent/task.yaml", document: task }
    });
    const changes: FileChange[] = [
      { status: "M", file: "src/features/a.ts", additions: [], deletions: [], binary: false },
      { status: "M", file: "src/core/b.ts", additions: [], deletions: [], binary: false }
    ];
    const findings = detectFindings({ changes }, merged.contract);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      detector: "scope",
      rule: "outside_max_modify",
      severity: "error",
      file: "src/core/b.ts"
    });
  });

  it("fails closed when baseline .intent/policy.yaml is malformed and hides canonical tier files from discoverContracts", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.writeFile(path.join(root, ".intent", "policy.yaml"), "name: broken\nscope: [invalid\n", "utf8");
    const taskYaml = "name: task\nintent: Work\nscope:\n  modify: [\"src/**\"]\nforbid: []\nallow_exceptions: false\n";
    await fs.writeFile(path.join(root, ".intent", "task.yaml"), taskYaml, "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "bad policy"]);
    const tree = git(root, ["rev-parse", "HEAD^{tree}"]).trim();

    await expect(
      loadEffectiveContractFromTree(root, tree, ".intent/task.yaml", taskYaml)
    ).rejects.toBeInstanceOf(PolicyParseError);

    const discovered = await discoverContracts(root);
    expect(discovered.map((p) => path.basename(p))).toEqual(["task.yaml"]);
  });

  it("validates negation-only scope.modify, hybrid architecture completeness, and ReDoS ticket regexes", () => {
    expect(() => parsePolicyDocument(`
name: neg-only
intent: Negation only
scope:
  modify: ["!src/secret.ts"]
forbid: []
allow_exceptions: false
`, "neg.yaml")).toThrow(PolicyParseError);

    expect(() => parsePolicyDocument(`
name: bad-hybrid
intent: Incomplete hybrid
scope:
  modify: ["src/**"]
architecture:
  mode: hybrid
  diagram: "docs/a.mmd"
forbid: [architecture_drift]
allow_exceptions: false
`, "hybrid.yaml")).toThrow(PolicyParseError);

    expect(() => parsePolicyDocument(`
name: redos
intent: Unsafe regex
scope:
  modify: ["src/**"]
exceptions:
  require_ticket_pattern: "(a+)+$"
forbid: []
allow_exceptions: true
`, "redos.yaml")).toThrow(PolicyParseError);
  });
});
