import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parseDrawio, parseMermaid } from "../../src/architecture/diagramParser";
import { generateArchitectureFromCode } from "../../src/architecture/generator";
import {
  buildAdjacencyMap,
  debtKey,
  findAllTransitivePaths,
  findCycles
} from "../../src/architecture/graphAnalysis";
import { indexTreeImports } from "../../src/architecture/graphIndex";
import {
  analyzeArchitectureDrift,
  auditArchitecture,
  extractImportsForFile,
  SOURCE_EXTENSIONS
} from "../../src/detectors/architectureDrift";
import { gitText } from "../../src/git/cli";
import { checkPathAgainstActivePolicy, startIntentContract } from "../../src/runtime/contracts";
import type { Contract } from "../../src/contract/schema";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(prefix = "intent-p8-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  return dir;
}

describe("Phase 8.1 — Incremental Graph Index & Architecture Hardening", () => {
  it("detects self-loops, multi-path transitive chains, and uses collision-free debtKey", () => {
    const adj = buildAdjacencyMap(["A->A", "X->M1", "M1->Y", "X->M2", "M2->Y"]);
    expect(findCycles(adj)).toEqual([["A"]]);
    expect(findAllTransitivePaths(adj, "X", "Y", 5)).toEqual([
      ["X", "M1", "Y"],
      ["X", "M2", "Y"]
    ]);
    const k1 = debtKey({ rule: "r", sourceNode: "a|b", targetNode: "c", sourceFile: "x.ts", targetFile: "y.ts" });
    const k2 = debtKey({ rule: "r", sourceNode: "a", targetNode: "b|c", sourceFile: "x.ts", targetFile: "y.ts" });
    expect(k1).not.toBe(k2);
  });

  it("fixes Mermaid <-. regex bug, treats undirected links cleanly, and parses Draw.io swimlane groups", () => {
    const graph = parseMermaid([
      "flowchart LR",
      "A <-.- B",
      "C --- D"
    ].join("\n"));
    expect(graph.allowedEdges.has("B->A")).toBe(true);
    expect(graph.allowedEdges.has("A->B")).toBe(false);
    expect(graph.allowedEdges.has("C->D")).toBe(true);
    expect(graph.allowedEdges.has("D->C")).toBe(true);

    const drawio = parseDrawio(
      `<mxGraphModel><root>
        <mxCell id="0"/><mxCell id="1" parent="0"/>
        <mxCell id="lane1" value="Core" style="swimlane;" vertex="1" parent="1"/>
        <mxCell id="svc" value="Service [src/svc/**]" vertex="1" parent="lane1"/>
      </root></mxGraphModel>`
    );
    expect(drawio.groups?.[0]).toMatchObject({ id: "lane1", label: "Core", nodeIds: ["svc"] });
    expect(drawio.nodes.get("svc")?.group).toBe("lane1");
  });

  it("caches imports by Git blob SHA and detects full-graph cycles from untouched files during diff check", async () => {
    const repo = await makeTempRepo("intent-p8-graph-");
    await fs.mkdir(path.join(repo, "src", "a"), { recursive: true });
    await fs.mkdir(path.join(repo, "src", "b"), { recursive: true });
    await fs.mkdir(path.join(repo, "src", "c"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "a", "a.ts"), "import { b } from '../b/b';\nexport const a = b;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "b", "b.ts"), "import { c } from '../c/c';\nexport const b = c;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "c", "c.ts"), "import { a } from '../a/a';\nexport const c = a;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    const tree = (await gitText(repo, ["rev-parse", "HEAD^{tree}"])).trim();
    const ts = await import("typescript");

    const first = await indexTreeImports(repo, tree, SOURCE_EXTENSIONS, (f, content) => extractImportsForFile(f, content, ts));
    expect(first.cacheMisses).toBe(3);
    expect(first.cacheHits).toBe(0);

    const second = await indexTreeImports(repo, tree, SOURCE_EXTENSIONS, (f, content) => extractImportsForFile(f, content, ts));
    expect(second.cacheHits).toBe(3);
    expect(second.cacheMisses).toBe(0);

    const contract: Contract = {
      name: "arch",
      intent: "No cycles",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: ["architecture_drift"],
      allow_exceptions: false,
      architecture: {
        mode: "layered",
        default_policy: "allow_unless_forbidden",
        layers: [
          { name: "a", globs: ["src/a/**"], can_depend_on: ["b"] },
          { name: "b", globs: ["src/b/**"], can_depend_on: ["c"] },
          { name: "c", globs: ["src/c/**"], can_depend_on: ["a"] }
        ],
        rules: { no_cycles: true }
      }
    };

    // Only src/a/a.ts is in diff; b->c and c->a are untouched and must still be hydrated from graphIndex.
    const diff = {
      changes: [{
        status: "M" as const,
        file: "src/a/a.ts",
        oldFile: "src/a/a.ts",
        newFile: "src/a/a.ts",
        afterContent: "import { b } from '../b/b';\nexport const a = b + 1;\n",
        additions: [],
        deletions: [],
        hunks: [],
        binary: false
      }]
    };
    const res = await analyzeArchitectureDrift(repo, tree, diff, contract, ".intent/policy.yaml", repo);
    expect(res.cycles).toEqual([["a", "b", "c"]]);
    expect(res.findings.some((f) => f.rule === "architecture_cycle")).toBe(true);
  });

  it("enforces package-root public_api_only and reads auditArchitecture from policyTree", async () => {
    const repo = await makeTempRepo("intent-p8-pub-");
    await fs.mkdir(path.join(repo, "src", "billing", "internal", "deep"), { recursive: true });
    await fs.mkdir(path.join(repo, "src", "app"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "billing", "internal", "deep", "index.ts"), "export const secret = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "billing", "index.ts"), "export const ok = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "app", "main.ts"), "import { secret } from '../billing/internal/deep/index';\nexport const m = secret;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    const tree = (await gitText(repo, ["rev-parse", "HEAD^{tree}"])).trim();

    // Clean the working tree file so auditArchitecture MUST read from policyTree, not dirty disk.
    await fs.writeFile(path.join(repo, "src", "app", "main.ts"), "import { ok } from '../billing/index';\nexport const m = ok;\n", "utf8");

    const contract: Contract = {
      name: "pub",
      intent: "Public API only",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: ["architecture_drift"],
      allow_exceptions: false,
      architecture: {
        mode: "layered",
        default_policy: "allow_unless_forbidden",
        layers: [
          { name: "app", globs: ["src/app/**"], can_depend_on: ["billing"] },
          { name: "billing", globs: ["src/billing/**"], can_depend_on: [] }
        ],
        rules: {
          public_api_only: { enabled: true, entry_files: ["index.ts"] }
        }
      }
    };
    const audit = await auditArchitecture(repo, tree, contract, ".intent/policy.yaml", repo);
    expect(audit.findings.some((f) => f.rule === "public_api_bypass")).toBe(true);
  });

  it("excludes test files by default in generator and sorts suggested layers topologically", async () => {
    const repo = await makeTempRepo("intent-p8-gen-");
    await fs.mkdir(path.join(repo, "src", "app"), { recursive: true });
    await fs.mkdir(path.join(repo, "src", "shared"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "shared", "util.ts"), "export const u = 1;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "app", "main.ts"), "import { u } from '../shared/util';\nexport const m = u;\n", "utf8");
    await fs.writeFile(path.join(repo, "src", "app", "main.test.ts"), "export const t = 1;\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });

    const generated = await generateArchitectureFromCode(repo, { depth: 2 });
    expect(generated.nodes.find((n) => n.label === "src/app")?.files).toBe(1);
    const names = generated.suggestedLayers.map((l) => l.name);
    expect(names.indexOf("src_shared")).toBeLessThan(names.indexOf("src_app"));
  });

  it("honors ignore and symbol_scope hints in checkPathAgainstActivePolicy", async () => {
    const repo = await makeTempRepo("intent-p8-cp-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(
      path.join(repo, ".intent", "task.yaml"),
      "name: task\nintent: Scoped\nscope:\n  modify:\n    - src/**\n  modify_symbols:\n    - src/calc.ts:add\nignore:\n  - docs/tmp.md\n",
      "utf8"
    );
    await fs.writeFile(path.join(repo, "src", "calc.ts"), "export function add() { return 1; }\n", "utf8");
    await fs.writeFile(path.join(repo, "docs_placeholder.txt"), "x\n", "utf8");
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });
    await startIntentContract(repo, "task");

    expect((await checkPathAgainstActivePolicy(repo, "docs/tmp.md")).status).toBe("allowed");
    expect((await checkPathAgainstActivePolicy(repo, "src/calc.ts")).message).toContain("src/calc.ts:add");
  });
});
