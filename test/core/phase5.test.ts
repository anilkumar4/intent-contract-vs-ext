import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  generateEd25519KeyPair,
  signAuditReceipt,
  verifyAuditReceiptObject,
  verifySignedReceiptFile,
  writeSignedReceipt
} from "../../src/state/signedReceipt";
import { appendHistoryEntry, readHistoryEntries, summarizeHistory } from "../../src/state/history";
import { generatePrCommentMarkdown } from "../../src/state/report";
import { runCli } from "../../src/cli/index";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase5-test-"));
  tempDirs.push(root);
  execFileSync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  execFileSync("git", ["-C", root, "config", "user.name", "Test"], { windowsHide: true });
  execFileSync("git", ["-C", root, "config", "user.email", "t@example.invalid"], { windowsHide: true });
  return root;
}

describe("Phase 5 — Enterprise Audit, Drift History, Release Workflow & Hardening", () => {
  it("signs and verifies Ed25519 audit receipts and catches tampering or wrong public keys", async () => {
    const keys = generateEd25519KeyPair();
    const otherKeys = generateEd25519KeyPair();
    const payload = {
      schemaVersion: 1 as const,
      generatedAt: "2026-12-25T12:00:00.000Z",
      contractName: "release-gate",
      policyTreeHash: "aaa111",
      baselineTreeHash: "bbb222",
      errorCount: 0,
      warningCount: 1,
      waiverCount: 0,
      passed: true,
      reportMarkdownSha256: "deadbeef"
    };

    const receipt = signAuditReceipt(payload, keys.privateKeyPem);
    expect(verifyAuditReceiptObject(receipt, keys.publicKeyPem).valid).toBe(true);
    expect(verifyAuditReceiptObject(receipt, otherKeys.publicKeyPem).valid).toBe(false);

    const tampered = { ...receipt, payload: { ...receipt.payload, errorCount: 5 } };
    expect(verifyAuditReceiptObject(tampered, keys.publicKeyPem).valid).toBe(false);

    const root = await makeTempRepo();
    const mdPath = path.join(root, "report.md");
    const privPath = path.join(root, "priv.pem");
    const pubPath = path.join(root, "pub.pem");
    await fs.writeFile(mdPath, "# Report\nPassed\n", "utf8");
    await fs.writeFile(privPath, keys.privateKeyPem, "utf8");
    await fs.writeFile(pubPath, keys.publicKeyPem, "utf8");

    const receiptPath = await writeSignedReceipt(
      mdPath,
      {
        schemaVersion: 1,
        generatedAt: payload.generatedAt,
        contractName: payload.contractName,
        policyTreeHash: payload.policyTreeHash,
        baselineTreeHash: payload.baselineTreeHash,
        errorCount: 0,
        warningCount: 0,
        waiverCount: 0,
        passed: true
      },
      privPath
    );

    expect((await verifySignedReceiptFile(receiptPath, pubPath)).valid).toBe(true);
    expect(await runCli(["--workspace", root, "report", "--verify", "report.json", "--public-key", "pub.pem"])).toBe(0);

    // Modifying companion markdown invalidates the signed receipt.
    await fs.writeFile(mdPath, "# Report\nTampered\n", "utf8");
    expect((await verifySignedReceiptFile(receiptPath, pubPath)).valid).toBe(false);
    expect(await runCli(["--workspace", root, "report", "--verify", "report.json", "--public-key", "pub.pem"])).toBe(1);
  });

  it("persists and summarizes historical drift entries in .intent/history.jsonl and CLI history", async () => {
    const root = await makeTempRepo();
    await appendHistoryEntry(root, {
      timestamp: "2026-12-25T10:00:00.000Z",
      contractName: "task-1",
      errorCount: 2,
      warningCount: 1,
      waiverCount: 0,
      archViolationCount: 1,
      frozenDebtCount: 3,
      totalMs: 420
    });
    await appendHistoryEntry(root, {
      timestamp: "2026-12-25T11:00:00.000Z",
      contractName: "task-1",
      errorCount: 0,
      warningCount: 1,
      waiverCount: 1,
      archViolationCount: 0,
      frozenDebtCount: 2,
      totalMs: 280
    });

    const entries = await readHistoryEntries(root);
    expect(entries).toHaveLength(2);
    expect(summarizeHistory(entries)).toEqual({
      count: 2,
      avgErrors: 1,
      avgWarnings: 1,
      totalWaiversSeen: 1,
      latestArchDebt: 2
    });
    expect(await runCli(["--workspace", root, "history"])).toBe(0);
  });

  it("removes external shields.io SVG badges from PR comments and ships release workflow + Remote-SSH docs", async () => {
    const comment = generatePrCommentMarkdown({
      root: "/repo",
      session: {
        activeContract: ".intent/t.yaml",
        baselineTreeHash: "abc",
        baselineRef: "refs/intent-contract/baselines/t",
        headSha: null,
        startedAt: new Date().toISOString()
      },
      contract: {
        name: "t",
        intent: "Verify offline-safe output",
        scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
        forbid: [],
        allow_exceptions: false
      },
      changes: [],
      findings: [],
      waivers: new Map()
    });
    expect(comment).not.toContain("img.shields.io");
    expect(comment).toContain("**Status:** passing");

    const releaseYml = await fs.readFile(path.resolve(__dirname, "../../.github/workflows/release.yml"), "utf8");
    expect(releaseYml).toContain("sha256sum");
    expect(releaseYml).toContain("softprops/action-gh-release@v2");

    const remoteGuide = await fs.readFile(path.resolve(__dirname, "../../docs/remote-ssh-troubleshooting.md"), "utf8");
    expect(remoteGuide).toContain("SignatureVerificationInternal");
    expect(remoteGuide).toContain("extensions.verifySignature");

    const readme = await fs.readFile(path.resolve(__dirname, "../../README.md"), "utf8");
    expect(readme).not.toContain("img.shields.io");
    expect(readme).toContain("remote-ssh-troubleshooting.md");
  });
});
