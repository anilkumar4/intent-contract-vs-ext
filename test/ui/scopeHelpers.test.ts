import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse as parseYaml } from "yaml";

const warnings: string[] = [];
const errors: string[] = [];
const infos: string[] = [];

vi.mock("vscode", () => ({
  window: {
    activeTextEditor: undefined,
    showWarningMessage: vi.fn(async (msg: string) => {
      warnings.push(msg);
      return "Cancel";
    }),
    showErrorMessage: vi.fn(async (msg: string) => {
      errors.push(msg);
      return undefined;
    }),
    showInformationMessage: vi.fn(async (msg: string) => {
      infos.push(msg);
      return undefined;
    }),
    showInputBox: vi.fn(async () => undefined),
    showQuickPick: vi.fn(async () => undefined)
  },
  Uri: {
    file: (fsPath: string) => ({ scheme: "file", fsPath })
  }
}));

import * as vscode from "vscode";
import { addFileToScope, markFileReadOnly } from "../../src/ui/scopeHelpers";
import { writeSession, readSession, type ContractSession } from "../../src/state/session";
import { startIntentContract, policyTreeHash } from "../../src/runtime/contracts";

const tempDirs: string[] = [];

afterEach(async () => {
  warnings.length = 0;
  errors.length = 0;
  infos.length = 0;
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", windowsHide: true });
}

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-scopehelpers-test-"));
  tempDirs.push(root);
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "t@example.invalid"]);
  return root;
}

describe("scopeHelpers integrity guards", () => {
  it("refuses to remove the sole positive pattern from scope.modify (min(1) guard)", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    const contractPath = path.join(root, ".intent", "task.yaml");
    const initialYaml = [
      "name: task",
      "intent: Protect sole modify pattern",
      "scope:",
      "  modify:",
      "    - src/only.ts",
      "  read_only: []",
      "forbid: []",
      "allow_exceptions: false",
      ""
    ].join("\n");
    await fs.writeFile(contractPath, initialYaml, "utf8");
    await fs.writeFile(path.join(root, "src", "only.ts"), "export const x = 1;\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const started = await startIntentContract(root, "task");
    let reloaded = false;
    await markFileReadOnly(
      root,
      () => started.session,
      async () => { reloaded = true; },
      vscode.Uri.file(path.join(root, "src", "only.ts")) as vscode.Uri
    );

    expect(reloaded).toBe(false);
    expect(warnings.some((m) => m.includes("only modify pattern"))).toBe(true);
    const afterYaml = await fs.readFile(contractPath, "utf8");
    expect(afterYaml).toBe(initialYaml);
  });

  it("cleans up !negation overrides symmetrically, preserves YAML comments, and keeps originalBaselineTreeHash immutable", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    const contractPath = path.join(root, ".intent", "task.yaml");
    await fs.writeFile(
      contractPath,
      [
        "# Keep this header comment intact",
        "name: task",
        "intent: Test negation cleanup",
        "scope:",
        "  modify:",
        "    - src/**",
        '    - "!src/blocked.ts"',
        "  read_only:",
        "    - src/blocked.ts",
        "forbid: []",
        "allow_exceptions: false",
        ""
      ].join("\n"),
      "utf8"
    );
    await fs.writeFile(path.join(root, "src", "blocked.ts"), "export const b = 1;\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    const started = await startIntentContract(root, "task");
    const oldPolicyTree = started.session.originalBaselineTreeHash;
    let reloaded = false;
    await addFileToScope(
      root,
      () => started.session,
      async () => { reloaded = true; },
      vscode.Uri.file(path.join(root, "src", "blocked.ts")) as vscode.Uri
    );

    expect(reloaded).toBe(true);
    const updatedYaml = await fs.readFile(contractPath, "utf8");
    expect(updatedYaml).toContain("# Keep this header comment intact");
    const parsed = parseYaml(updatedYaml) as {
      scope: { modify: string[]; read_only: string[] };
    };
    expect(parsed.scope.modify).not.toContain("!src/blocked.ts");
    expect(parsed.scope.modify).toContain("src/blocked.ts");
    expect(parsed.scope.read_only).not.toContain("src/blocked.ts");

    const updatedSession = await readSession(root);
    expect(updatedSession?.originalBaselineTreeHash).toBe(oldPolicyTree);
    expect(updatedSession?.amendedPolicyTreeHash).toBeDefined();
    expect(policyTreeHash(updatedSession!)).toBe(updatedSession?.amendedPolicyTreeHash);
    expect(policyTreeHash(updatedSession!)).not.toBe(oldPolicyTree);
    expect(updatedSession?.amendments).toHaveLength(1);
  });

  it("rolls back contract YAML on disk when syncing the active Git baseline fails", async () => {
    const root = await makeTempRepo();
    await fs.mkdir(path.join(root, ".intent"), { recursive: true });
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    const contractPath = path.join(root, ".intent", "task.yaml");
    const originalYaml = [
      "name: task",
      "intent: Test rollback",
      "scope:",
      "  modify:",
      "    - src/a.ts",
      "  read_only: []",
      "forbid: []",
      "allow_exceptions: false",
      ""
    ].join("\n");
    await fs.writeFile(contractPath, originalYaml, "utf8");
    await fs.writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(path.join(root, "src", "b.ts"), "export const b = 2;\n", "utf8");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "init"]);

    // Point baselineTreeHash at a nonexistent Git object so updateContractInBaseline fails cleanly.
    const brokenSession: ContractSession = {
      activeContract: ".intent/task.yaml",
      baselineTreeHash: "0000000000000000000000000000000000000000",
      originalBaselineTreeHash: "0000000000000000000000000000000000000000",
      baselineRef: "refs/intent-contract/baselines/broken",
      headSha: null,
      startedAt: new Date().toISOString()
    };
    await writeSession(root, brokenSession);

    let reloaded = false;
    await addFileToScope(
      root,
      () => brokenSession,
      async () => { reloaded = true; },
      vscode.Uri.file(path.join(root, "src", "b.ts")) as vscode.Uri
    );

    expect(reloaded).toBe(false);
    expect(errors.some((m) => m.includes("Reverted contract update"))).toBe(true);
    expect(await fs.readFile(contractPath, "utf8")).toBe(originalYaml);
  });
});
