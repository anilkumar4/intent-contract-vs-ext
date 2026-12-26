import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { sha256Hex, writePolicyLockfile } from "../../src/contract/federation";
import { loadEffectiveContractFromDisk } from "../../src/contract/loader";
import { simulatePolicy } from "../../src/architecture/simulate";
import { detectHighRiskFiles } from "../../src/detectors/highRisk";
import { formatEmergencyBanner, validateWaiverAgainstPolicy } from "../../src/state/waivers";
import type { Contract } from "../../src/contract/schema";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(prefix = "intent-p83-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  await execFileAsync("git", ["init"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: dir });
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  return dir;
}

describe("Phase 8.3 — Policy Federation, Secret Scanning, Break-Glass & Simulation", () => {
  it("loads federated extends policies and verifies SHA-256 lockfile digests (fail-closed on tamper)", async () => {
    const repo = await makeTempRepo("intent-p8-fed-");
    await fs.mkdir(path.join(repo, ".intent", "org"), { recursive: true });
    const baseYaml = "name: org-base\ntier: policy\nscope:\n  read_only:\n    - security/**\n";
    await fs.writeFile(path.join(repo, ".intent", "org", "base.yaml"), baseYaml, "utf8");
    const taskPath = path.join(repo, ".intent", "task.yaml");
    await fs.writeFile(
      taskPath,
      "name: task\nintent: Feature\nextends:\n  - org/base.yaml\nscope:\n  modify:\n    - src/**\n",
      "utf8"
    );
    await writePolicyLockfile(repo, { ".intent/org/base.yaml": sha256Hex(baseYaml) });

    const effective = await loadEffectiveContractFromDisk(repo, taskPath);
    expect(effective.contract.scope.read_only).toContain("security/**");

    // Tamper with extended policy; lockfile verification must reject it.
    await fs.writeFile(path.join(repo, ".intent", "org", "base.yaml"), `${baseYaml}# tampered\n`, "utf8");
    await expect(loadEffectiveContractFromDisk(repo, taskPath)).rejects.toThrow(/SHA-256 mismatch/);
  });

  it("scans added diff lines offline for provider secrets and high-entropy assignments with redaction", () => {
    const contract: Contract = {
      name: "sec",
      intent: "Secret scan",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: [],
      high_risk: { include: [], exclude: [], secrets: true },
      allow_exceptions: false
    };
    const fakeAws = "AKIA" + "IOSFODNN7EXAMPLE";
    const fakeEntropy = "Zx9Kp2Lm7Qr4Tv8Wy3Bn6Cj1";
    const findings = detectHighRiskFiles([
      {
        status: "M",
        file: "src/config.ts",
        additions: [
          { kind: "add", text: `export const id = "${fakeAws}";`, newLine: 1 },
          { kind: "add", text: `const api_key = "${fakeEntropy}";`, newLine: 2 },
          { kind: "add", text: `const label = "hello-world-placeholder";`, newLine: 3 }
        ],
        deletions: [],
        hunks: [],
        binary: false
      }
    ], contract);

    expect(findings.length).toBe(2);
    expect(findings[0].rule).toBe("secret_leak");
    expect(findings[0].message).not.toContain(fakeAws);
    expect(findings[0].message).toContain("AKIA****MPLE");
    expect(findings[1].message).not.toContain(fakeEntropy);
  });

  it("enforces break-glass emergency override ticket, TTL cap, and policy opt-in", () => {
    const now = Date.parse("2026-12-26T10:00:00Z");
    const lockedContract: Contract = {
      name: "strict",
      intent: "Strict",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      forbid: ["high_risk_files"],
      allow_exceptions: true,
      exceptions: { non_waivable_rules: ["high_risk_files"], allow_emergency_override: false }
    };
    expect(validateWaiverAgainstPolicy({
      id: "w1", reason: "outage", timestamp: new Date(now).toISOString(),
      expires_at: new Date(now + 3600_000).toISOString(), ticket: "INC-1", emergency: true
    }, { rule: "high_risk_files" }, lockedContract, undefined, now).allowed).toBe(false);

    const emergencyContract: Contract = {
      ...lockedContract,
      exceptions: {
        non_waivable_rules: ["high_risk_files"],
        allow_emergency_override: true,
        require_ticket_pattern: "^INC-\\d+$"
      }
    };
    expect(validateWaiverAgainstPolicy({
      id: "w1", reason: "outage", timestamp: new Date(now).toISOString(),
      expires_at: new Date(now + 48 * 3600_000).toISOString(), ticket: "INC-42", emergency: true
    }, { rule: "high_risk_files" }, emergencyContract, undefined, now).allowed).toBe(false);

    const ok = validateWaiverAgainstPolicy({
      id: "w1", reason: "outage", timestamp: new Date(now).toISOString(),
      expires_at: new Date(now + 2 * 3600_000).toISOString(), ticket: "INC-42", emergency: true
    }, { rule: "high_risk_files" }, emergencyContract, undefined, now);
    expect(ok.allowed).toBe(true);
    expect(formatEmergencyBanner([{
      id: "w1", reason: "outage", timestamp: new Date(now).toISOString(),
      ticket: "INC-42", emergency: true
    }])).toContain("BREAK-GLASS EMERGENCY OVERRIDE ACTIVE");
  });

  it("simulates a candidate policy against historical commits and reports hotspots", async () => {
    const repo = await makeTempRepo("intent-p8-sim-");
    await fs.mkdir(path.join(repo, ".intent"), { recursive: true });
    await fs.mkdir(path.join(repo, "src"), { recursive: true });
    await fs.writeFile(path.join(repo, "src", "auth.ts"), "export const a = 1;\n", "utf8");
    await fs.writeFile(
      path.join(repo, ".intent", "candidate.yaml"),
      "name: strict\ntier: policy\nscope:\n  read_only:\n    - src/auth.ts\n",
      "utf8"
    );
    await execFileAsync("git", ["add", "."], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: repo });

    await fs.writeFile(path.join(repo, "src", "auth.ts"), "export const a = 2;\n", "utf8");
    await execFileAsync("git", ["add", "src/auth.ts"], { cwd: repo });
    await execFileAsync("git", ["commit", "-m", "touch auth"], { cwd: repo });

    const sim = await simulatePolicy(repo, ".intent/candidate.yaml", { maxCommits: 5 });
    expect(sim.commitsAnalyzed).toBe(1);
    expect(sim.totalErrors).toBeGreaterThan(0);
    expect(sim.hotspots[0]).toMatchObject({ file: "src/auth.ts" });
  });
});
