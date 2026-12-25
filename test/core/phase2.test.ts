import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { mergePolicyStack, PolicyMergeError } from "../../src/contract/merger";
import { parsePolicyDocument } from "../../src/contract/loader";
import { parseArchitectureDiagram } from "../../src/architecture/diagramParser";
import {
  buildAdjacencyMap,
  computeNodeMetrics,
  findCycles,
  findStaleDiagramEdges,
  findTransitivePath,
  freezeDebtEntry,
  readDebtBaseline,
  writeDebtBaseline
} from "../../src/architecture/graphAnalysis";
import { generateArchitectureFromCode } from "../../src/architecture/generator";
import { auditArchitecture } from "../../src/detectors/architectureDrift";
import { detectApiBreakingChanges } from "../../src/detectors/apiContract";
import { detectDestructiveMigrations } from "../../src/detectors/migrations";
import { detectMonorepoWorkspaces } from "../../src/detectors/monorepo";
import { highRiskRule } from "../../src/detectors/highRisk";
import { detectDeniedLicenses, detectDependencies } from "../../src/detectors/dependencies";
import { detectSymbolScope } from "../../src/detectors/symbolScope";
import {
  filterActiveFindings,
  readWaivers,
  validateWaiverAgainstPolicy,
  writePrWaiver
} from "../../src/state/waivers";
import { formatFindingsAsSarif } from "../../src/cli/sarif";
import { runCli } from "../../src/cli/index";
import { makeFinding } from "../../src/detectors/finding";
import type { Contract } from "../../src/contract/schema";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase2-test-"));
  tempDirs.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Intent Contract Test"]);
  git(root, ["config", "user.email", "intent-test@example.invalid"]);
  return root;
}

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
}

describe("Phase 2 — 3-Tier Monotonic Policy Engine & Architect Controls", () => {
  it("merges Tier 1 + Tier 2 + Tier 3 monotonically and rejects weakening attempts", () => {
    const tier1 = parsePolicyDocument(`
schema_version: 2
tier: policy
name: org-policy
scope:
  read_only: [".github/workflows/**", "infra/prod/**"]
  read_only_symbols: ["src/auth/jwt.ts::verifyToken"]
architecture:
  mode: layered
  default_policy: deny_unlisted_edges
  layers:
    - name: ui
      globs: ["src/ui/**"]
      can_depend_on: [domain]
    - name: domain
      globs: ["src/domain/**"]
      can_depend_on: []
  rules:
    no_cycles: true
    max_fan_out: 10
dependencies:
  mode: allowlist
  allowed_packages: ["zod", "yaml"]
  banned_packages: ["left-pad"]
high_risk:
  include: ["secrets/**"]
exceptions:
  waivable_rules: ["outside_modify", "lockfile_changed"]
  non_waivable_rules: ["read_only", "architecture_drift"]
  require_ticket_pattern: "^(JIRA|GH)-[0-9]+$"
  allow_emergency_override: false
forbid: [high_risk_files, architecture_drift]
severity_overrides:
  outside_modify: error
allow_exceptions: true
`, ".intent/policy.yaml");

    const tier2 = parsePolicyDocument(`
schema_version: 2
tier: qa
name: qa-gate
scope:
  read_only: ["tests/fixtures/**"]
forbid: [test_weakening]
exceptions:
  waivable_rules: ["outside_modify"]
  non_waivable_rules: ["test_weakening"]
allow_exceptions: true
`, ".intent/qa.yaml");

    const tier3 = parsePolicyDocument(`
name: task-123
intent: Update UI button
scope:
  modify: ["src/ui/**"]
  modify_symbols: ["renderButton"]
dependencies:
  allowed_packages: ["zod", "lodash"]
forbid: []
allow_exceptions: true
`, ".intent/task-123.yaml");

    const merged = mergePolicyStack({
      tier1: { path: ".intent/policy.yaml", document: tier1 },
      tier2: { path: ".intent/qa.yaml", document: tier2 },
      tier3: { path: ".intent/task-123.yaml", document: tier3 }
    });

    expect(merged.activeTiers).toEqual(["policy", "qa", "task"]);
    expect(merged.contract.scope.read_only).toEqual(
      expect.arrayContaining([".github/workflows/**", "infra/prod/**", "tests/fixtures/**"])
    );
    expect(merged.contract.scope.read_only_symbols).toEqual(["src/auth/jwt.ts::verifyToken"]);
    expect(merged.contract.forbid).toEqual(
      expect.arrayContaining(["high_risk_files", "architecture_drift", "test_weakening"])
    );
    // Intersection of allowlists: only "zod" survives.
    expect(merged.contract.dependencies?.allowed_packages).toEqual(["zod"]);
    expect(merged.contract.dependencies?.banned_packages).toEqual(["left-pad"]);
    expect(merged.contract.exceptions?.waivable_rules).toEqual(["outside_modify"]);
    expect(merged.contract.exceptions?.non_waivable_rules).toEqual(
      expect.arrayContaining(["read_only", "architecture_drift", "test_weakening"])
    );

    const badTask = parsePolicyDocument(`
name: evil
intent: Weaken policy
scope:
  modify: ["src/ui/**"]
architecture:
  default_policy: allow_unless_forbidden
high_risk:
  exclude: ["secrets/**"]
exceptions:
  waivable_rules: ["read_only"]
  allow_emergency_override: true
ignore: [".github/workflows/**"]
severity_overrides:
  outside_modify: warning
allow_exceptions: true
`, ".intent/evil.yaml");

    expect(() =>
      mergePolicyStack({
        tier1: { path: ".intent/policy.yaml", document: tier1 },
        tier3: { path: ".intent/evil.yaml", document: badTask }
      })
    ).toThrow(PolicyMergeError);
  });

  it("parses Mermaid subgraphs and C4 boundary containers as logical groups", () => {
    const mermaidGraph = parseArchitectureDiagram(
      "docs/arch.mmd",
      `flowchart LR
  subgraph Core["Core Layer"]
    Domain["Domain [src/domain/**]"]
    Shared["Shared [src/shared/**]"]
  end
  UI["UI [src/ui/**]"] --> Domain
  Domain --> Shared`
    );
    expect(mermaidGraph.groups).toHaveLength(1);
    expect(mermaidGraph.groups?.[0].label).toBe("Core Layer");
    expect(mermaidGraph.groups?.[0].nodeIds).toEqual(expect.arrayContaining(["Domain", "Shared"]));
    expect(mermaidGraph.nodes.get("Domain")?.group).toBe("Core");

    const c4Graph = parseArchitectureDiagram(
      "docs/c4.mmd",
      `C4Container
  Container_Boundary(api_b, "API Boundary") {
    Container(api, "API", "TS")
    Container(worker, "Worker", "TS")
  }
  Rel(api, worker, "queues")`
    );
    expect(c4Graph.groups?.[0].id).toBe("api_b");
    expect(c4Graph.groups?.[0].nodeIds).toEqual(expect.arrayContaining(["api", "worker"]));
    expect(c4Graph.allowedEdges.has("api->worker")).toBe(true);
  });

  it("computes Tarjan SCC cycles, transitive BFS paths, metrics, and stale diagram edges", () => {
    const edges = new Set<`${string}->${string}`>(["A->B", "B->C", "C->A", "C->D", "D->E"]);
    const adj = buildAdjacencyMap(edges);
    const cycles = findCycles(adj);
    expect(cycles).toEqual([["A", "B", "C"]]);
    expect(findTransitivePath(adj, "A", "E")).toEqual(["A", "B", "C", "D", "E"]);
    expect(findTransitivePath(adj, "E", "A")).toBeUndefined();

    const metrics = computeNodeMetrics(["A", "B", "C", "D", "E"], edges, cycles);
    expect(metrics.get("C")).toMatchObject({ fanIn: 1, fanOut: 2, inCycle: true });
    expect(metrics.get("E")).toMatchObject({ fanIn: 1, fanOut: 0, inCycle: false });

    const graph = {
      nodes: new Map([["A", { id: "A", label: "A", globs: [] }]]),
      allowedEdges: new Set<`${string}->${string}`>(["A->B", "A->Z"])
    };
    expect(findStaleDiagramEdges(graph, new Set<`${string}->${string}`>(["A->B"]))).toEqual(["A->Z"]);
  });

  it("runs full-repo audit with forbid_edges (transitive), no_cycles, public_api_only, and debt ratchet", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, "src/ui"), { recursive: true });
    await fs.mkdir(path.join(root, "src/svc"), { recursive: true });
    await fs.mkdir(path.join(root, "src/db"), { recursive: true });
    await fs.writeFile(path.join(root, "src/ui/page.ts"), `import { runSvc } from "../svc/internal";\nexport const p = runSvc;\n`);
    await fs.writeFile(path.join(root, "src/svc/internal.ts"), `import { query } from "../db/client";\nexport const runSvc = query;\n`);
    await fs.writeFile(path.join(root, "src/db/client.ts"), `import { p } from "../ui/page";\nexport const query = () => p;\n`);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);
    const tree = git(root, ["rev-parse", "HEAD^{tree}"]).trim();

    const contract: Contract = {
      schema_version: 2,
      name: "arch-policy",
      intent: "audit",
      scope: { modify: ["**/*"], read_only: [], modify_symbols: [] },
      architecture: {
        mode: "layered",
        default_policy: "allow_unless_forbidden",
        layers: [
          { name: "ui", globs: ["src/ui/**"], can_depend_on: ["svc"] },
          { name: "svc", globs: ["src/svc/**"], can_depend_on: ["db"] },
          { name: "db", globs: ["src/db/**"], can_depend_on: [] }
        ],
        forbid_edges: [{ from: "ui", to: "db", transitive: true, reason: "No UI -> DB chain" }],
        rules: {
          no_cycles: true,
          public_api_only: { enabled: true, entry_files: ["index.ts"] },
          max_fan_out: 2
        },
        debt_baseline: ".intent/arch-debt.json"
      },
      forbid: ["architecture_drift"],
      allow_exceptions: false
    };

    const initial = await auditArchitecture(root, tree, contract);
    const rules = new Set(initial.findings.map((f) => f.rule));
    expect(rules.has("transitive_forbidden_edge")).toBe(true);
    expect(rules.has("architecture_cycle")).toBe(true);
    expect(rules.has("public_api_bypass")).toBe(true);

    // Freeze current debt and confirm re-audit reports 0 active violations.
    await writeDebtBaseline(
      root,
      ".intent/arch-debt.json",
      initial.violations.map((v) => ({
        rule: v.rule ?? "unlisted_edge",
        sourceNode: v.sourceNode,
        targetNode: v.targetNode,
        sourceFile: v.sourceFile,
        targetFile: v.targetFile
      }))
    );
    const frozenAudit = await auditArchitecture(root, tree, contract);
    expect(frozenAudit.violations).toEqual([]);
    expect((frozenAudit.frozenViolations ?? []).length).toBe(initial.violations.length);

    // Add a synthetic resolved entry to verify ratchet shrinking hint.
    await freezeDebtEntry(root, ".intent/arch-debt.json", {
      rule: "unlisted_edge",
      sourceNode: "legacy",
      targetNode: "old",
      sourceFile: "src/legacy.ts",
      targetFile: "src/old.ts"
    });
    const afterCheck = await auditArchitecture(root, tree, contract);
    expect(afterCheck.resolvedDebt).toHaveLength(1);
    const baseline = await readDebtBaseline(root, ".intent/arch-debt.json");
    expect((baseline?.entries.length ?? 0)).toBeGreaterThan(initial.violations.length);
  });

  it("generates Mermaid & Draw.io diagrams deterministically from source imports", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, "src/web"), { recursive: true });
    await fs.mkdir(path.join(root, "src/core"), { recursive: true });
    await fs.writeFile(path.join(root, "src/core/calc.ts"), "export const add = (a: number, b: number) => a + b;\n");
    await fs.writeFile(path.join(root, "src/web/app.ts"), `import { add } from "../core/calc";\nexport const res = add(1, 2);\n`);
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const mmd = await generateArchitectureFromCode(root, { format: "mermaid", depth: 2 });
    expect(mmd.content).toContain("flowchart LR");
    expect(mmd.edges).toEqual([{ from: "src/web", to: "src/core", count: 1 }]);
    const parsedBack = parseArchitectureDiagram("generated.mmd", mmd.content);
    expect(parsedBack.allowedEdges.has("src_web->src_core")).toBe(true);

    const drawio = await generateArchitectureFromCode(root, { format: "drawio", depth: 2 });
    expect(drawio.content).toContain("<mxfile");
    const parsedDrawio = parseArchitectureDiagram("generated.drawio", drawio.content);
    expect(parsedDrawio.allowedEdges.has("src_web->src_core")).toBe(true);
  });

  it("detects monorepo workspaces, API breaking changes, destructive migrations, risk packs, dep policies, and read_only_symbols", async () => {
    const root = await makeTempRepo();
    await fs.writeFile(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
    await fs.writeFile(path.join(root, "Cargo.toml"), `[workspace]\nmembers = ["crates/*"]\n`);
    const workspaces = await detectMonorepoWorkspaces(root);
    expect(workspaces.map((w) => w.tool)).toEqual(expect.arrayContaining(["pnpm", "npm", "cargo"]));

    // Offline license check
    await fs.mkdir(path.join(root, "node_modules/gpl-lib"), { recursive: true });
    await fs.writeFile(path.join(root, "node_modules/gpl-lib/package.json"), JSON.stringify({ name: "gpl-lib", license: "GPL-3.0" }));

    const policy: Contract = {
      name: "all-guards",
      intent: "check",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [], read_only_symbols: ["src/auth.ts::verifyJwt"] },
      high_risk: { packs: ["migrations", "api_schemas"], include: [], exclude: [] },
      dependencies: {
        mode: "allowlist",
        allowed_packages: ["zod"],
        banned_packages: ["left-pad"],
        denied_licenses: ["GPL-3.0"],
        forbid_script_changes: ["test"]
      },
      forbid: ["api_breaking_changes", "destructive_migrations", "high_risk_files"],
      allow_exceptions: false
    };

    expect(highRiskRule("migrations/001.sql", policy)).toBe("migration_sql");
    expect(highRiskRule("api/users.openapi.yaml", policy)).toBe("openapi_schema");
    expect(highRiskRule(".github/workflows/ci.yml", policy)).toBeUndefined();

    const apiFindings = await detectApiBreakingChanges([
      {
        status: "M",
        file: "src/sdk.ts",
        binary: false,
        additions: [],
        deletions: [],
        beforeContent: "export interface User { id: string; email: string; }\nexport function login(u: string): void {}\n",
        afterContent: "export interface User { id: string; }\nexport function login(u: string, otp: string): void {}\n"
      },
      {
        status: "M",
        file: "service.openapi.yaml",
        binary: false,
        additions: [],
        deletions: [],
        beforeContent: "paths:\n  /v1/users:\n    get: {}\n    delete: {}\n",
        afterContent: "paths:\n  /v1/users:\n    get: {}\n"
      },
      {
        status: "M",
        file: "schema.graphql",
        binary: false,
        additions: [],
        deletions: [],
        beforeContent: "type User {\n  id: ID!\n  name: String\n}\n",
        afterContent: "type User {\n  id: ID!\n}\n"
      },
      {
        status: "M",
        file: "user.proto",
        binary: false,
        additions: [],
        deletions: [],
        beforeContent: "message User {\n  string id = 1;\n}\n",
        afterContent: "message User {\n  string id = 2;\n}\n"
      }
    ], policy);
    const apiRules = new Set(apiFindings.map((f) => f.rule));
    expect(apiRules).toEqual(new Set([
      "breaking_member_removed",
      "breaking_param_added",
      "openapi_endpoint_removed",
      "graphql_breaking_change",
      "proto_field_tag_changed"
    ]));

    const migFindings = detectDestructiveMigrations([
      {
        status: "A",
        file: "migrations/002_drop.sql",
        binary: false,
        additions: [{ kind: "add", text: "DROP TABLE users;", newLine: 1 }],
        deletions: [],
        afterContent: "DROP TABLE users;"
      }
    ], policy);
    expect(migFindings.map((f) => f.rule)).toEqual(
      expect.arrayContaining(["migration_drop_table", "migration_missing_rollback"])
    );

    const depFindings = detectDependencies([
      {
        status: "M",
        file: "package.json",
        binary: false,
        additions: [],
        deletions: [],
        beforeContent: JSON.stringify({ dependencies: {}, scripts: { test: "vitest" } }),
        afterContent: JSON.stringify({ dependencies: { zod: "^3", "left-pad": "1", "evil": "1" }, scripts: { test: "true" } })
      }
    ], policy);
    expect(depFindings.map((f) => f.rule)).toEqual(
      expect.arrayContaining(["banned_dependency", "dependency_not_allowlisted", "script_changed"])
    );

    const licFindings = await detectDeniedLicenses(root, [
      {
        status: "M",
        file: "package.json",
        binary: false,
        additions: [],
        deletions: [],
        beforeContent: JSON.stringify({ dependencies: {} }),
        afterContent: JSON.stringify({ dependencies: { "gpl-lib": "1.0.0" } })
      }
    ], policy);
    expect(licFindings.map((f) => f.rule)).toEqual(["denied_license"]);

    const symFindings = detectSymbolScope([
      {
        status: "M",
        file: "src/auth.ts",
        binary: false,
        additions: [{ kind: "add", text: "return true;", newLine: 2 }],
        deletions: [],
        beforeContent: "export function verifyJwt() {\n  return false;\n}\n",
        afterContent: "export function verifyJwt() {\n  return true;\n}\n"
      }
    ], policy);
    expect(symFindings.map((f) => f.rule)).toEqual(["read_only_symbol"]);
  });

  it("enforces granular waiver policies, loads PR waiver YAML files, and exports valid SARIF 2.1.0", async () => {
    const root = await makeTempRepo();
    const policy: Contract = {
      name: "waiver-policy",
      intent: "test",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      exceptions: {
        waivable_rules: ["outside_modify"],
        non_waivable_rules: ["read_only"],
        require_ticket_pattern: "^JIRA-[0-9]+$",
        require_approver_codeowners: true
      },
      forbid: [],
      allow_exceptions: true
    };
    const owners = new Set(["@alice", "alice"]);

    const fAllowed = makeFinding("scope", "README.md", "outside_modify", "e", "warning", "Outside", 1, "fix", "README.md");
    const fBlocked = makeFinding("scope", ".env", "read_only", "e", "error", "RO", 1, "fix", ".env");

    expect(
      validateWaiverAgainstPolicy(
        { id: fBlocked.id, reason: "trying", timestamp: new Date().toISOString(), ticket: "JIRA-42", approver: "@alice" },
        fBlocked,
        policy,
        owners
      ).allowed
    ).toBe(false);

    expect(
      validateWaiverAgainstPolicy(
        { id: fAllowed.id, reason: "missing ticket", timestamp: new Date().toISOString(), approver: "@alice" },
        fAllowed,
        policy,
        owners
      ).allowed
    ).toBe(false);

    const validWaiver = {
      id: fAllowed.id,
      reason: "Approved docs update",
      timestamp: new Date().toISOString(),
      ticket: "JIRA-101",
      approver: "@alice"
    };
    await writePrWaiver(root, validWaiver);
    const loaded = await readWaivers(root);
    expect(loaded.get(fAllowed.id)?.source).toBe("pr_yaml");
    expect(filterActiveFindings([fAllowed, fBlocked], loaded, Date.now(), policy, owners)).toEqual([fBlocked]);

    const sarif = formatFindingsAsSarif([fBlocked], "0.6.0");
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].results[0]).toMatchObject({
      ruleId: "intent-contract/scope/read_only",
      level: "error"
    });
  });

  it("supports CLI audit, arch init, and check --format sarif", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, "src/ui"), { recursive: true });
    await fs.mkdir(path.join(root, "src/domain"), { recursive: true });
    await fs.writeFile(path.join(root, "src/domain/model.ts"), "export const x = 1;\n");
    await fs.writeFile(path.join(root, "src/ui/view.ts"), `import { x } from "../domain/model";\nexport const y = x;\n`);
    await fs.writeFile(
      path.join(root, ".intent/policy.yaml"),
      `schema_version: 2\ntier: policy\nname: repo\narchitecture:\n  mode: layered\n  default_policy: deny_unlisted_edges\n  layers:\n    - name: ui\n      globs: ["src/ui/**"]\n      can_depend_on: [domain]\n    - name: domain\n      globs: ["src/domain/**"]\n      can_depend_on: []\nforbid: [architecture_drift]\nscope:\n  read_only: []\n`
    );
    await fs.writeFile(
      path.join(root, ".intent/task.yaml"),
      `name: task\nintent: edit ui\nscope:\n  modify: ["src/ui/**"]\nforbid: []\n`
    );
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const auditCode = await runCli(["--workspace", root, "audit", "--format", "sarif"]);
    expect(auditCode).toBe(0);

    const archInitCode = await runCli(["--workspace", root, "arch", "init", "--format", "mermaid", "--output", "docs/gen.mmd"]);
    expect(archInitCode).toBe(0);
    const genContent = await fs.readFile(path.join(root, "docs/gen.mmd"), "utf8");
    expect(genContent).toContain("src_ui --> src_domain");

    expect(await runCli(["--workspace", root, "start", "task"])).toBe(0);
    expect(await runCli(["--workspace", root, "check", "--format", "sarif"])).toBe(0);
    expect(await runCli(["--workspace", root, "stop"])).toBe(0);
  });
});
