import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  addWaiver,
  extendWaiverTtl,
  filterActiveFindings,
  matchCodeownersForFile,
  readCodeownersEntries,
  validateWaiverAgainstPolicy,
  type Waiver
} from "../../src/state/waivers";
import {
  computePublicKeyId,
  generateEd25519KeyPair,
  signAuditReceipt,
  verifyAuditReceiptObject,
  verifySignedReceiptFile,
  writeSignedReceipt
} from "../../src/state/signedReceipt";
import { ensureIntentMetadataIgnored } from "../../src/contract/template";
import { generateComplianceReport, generatePrCommentMarkdown } from "../../src/state/report";
import { makeFinding } from "../../src/detectors/finding";
import type { Contract } from "../../src/contract/schema";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "intent-phase6-trust-"));
  tempDirs.push(dir);
  return dir;
}

describe("Phase 6 PR 2 — Waiver & Receipt Trust", () => {
  it("enforces path-aware CODEOWNERS (last-match-wins) and fails closed when CODEOWNERS is missing or unmatched", async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, ".github"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".github", "CODEOWNERS"),
      [
        "docs/** @docs-owner",
        "src/payments/** @pay-owner",
        "src/payments/legacy.ts @legacy-owner"
      ].join("\n") + "\n",
      "utf8"
    );

    const rules = await readCodeownersEntries(root);
    expect(matchCodeownersForFile(rules, "src/payments/charge.ts").has("pay-owner")).toBe(true);
    expect(matchCodeownersForFile(rules, "src/payments/legacy.ts").has("legacy-owner")).toBe(true);
    expect(matchCodeownersForFile(rules, "src/payments/legacy.ts").has("pay-owner")).toBe(false);
    expect(matchCodeownersForFile(rules, "src/unowned/file.ts").size).toBe(0);

    const contract: Contract = {
      name: "t",
      intent: "Codeowners check",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      exceptions: { require_approver_codeowners: true },
      forbid: [],
      allow_exceptions: true
    };
    const payFinding = makeFinding("scope", "src/payments/charge.ts", "outside_modify", "ev", "warning", "Outside");
    const docsApproverWaiver: Waiver = {
      id: payFinding.id,
      reason: "Docs owner trying to waive payments",
      timestamp: new Date().toISOString(),
      approver: "@docs-owner"
    };
    const payApproverWaiver: Waiver = { ...docsApproverWaiver, approver: "@pay-owner" };

    expect(validateWaiverAgainstPolicy(docsApproverWaiver, payFinding, contract, rules).allowed).toBe(false);
    expect(validateWaiverAgainstPolicy(payApproverWaiver, payFinding, contract, rules).allowed).toBe(true);
    // Missing or empty CODEOWNERS must fail closed.
    expect(validateWaiverAgainstPolicy(payApproverWaiver, payFinding, contract, undefined).allowed).toBe(false);
    expect(validateWaiverAgainstPolicy(payApproverWaiver, payFinding, contract, []).allowed).toBe(false);
    expect(validateWaiverAgainstPolicy(payApproverWaiver, payFinding, contract, new Set()).allowed).toBe(false);
    expect(validateWaiverAgainstPolicy(payApproverWaiver, makeFinding("scope", "src/unowned/a.ts", "outside_modify", "ev", "warning", "Outside"), contract, rules).allowed).toBe(false);
  });

  it("enforces require_ttl, max_waiver_ttl_hours, and caps extendWaiverTtl", async () => {
    const root = await makeTempDir();
    const now = Date.now();
    const contract: Contract = {
      name: "t",
      intent: "TTL cap",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
      exceptions: { require_ttl: true, max_waiver_ttl_hours: 24 },
      forbid: [],
      allow_exceptions: true
    };
    const finding = makeFinding("scope", "src/a.ts", "outside_modify", "ev", "warning", "Outside");

    const permanent: Waiver = { id: finding.id, reason: "no expiry", timestamp: new Date(now).toISOString() };
    expect(validateWaiverAgainstPolicy(permanent, finding, contract, undefined, now).allowed).toBe(false);

    const tooLong: Waiver = {
      id: finding.id,
      reason: "7 days",
      timestamp: new Date(now).toISOString(),
      expires_at: new Date(now + 7 * 24 * 3600_000).toISOString()
    };
    expect(validateWaiverAgainstPolicy(tooLong, finding, contract, undefined, now).allowed).toBe(false);

    const valid: Waiver = {
      id: finding.id,
      reason: "12 hours",
      timestamp: new Date(now).toISOString(),
      expires_at: new Date(now + 12 * 3600_000).toISOString()
    };
    expect(validateWaiverAgainstPolicy(valid, finding, contract, undefined, now).allowed).toBe(true);

    await addWaiver(root, valid);
    await expect(extendWaiverTtl(root, finding.id, 24, 24)).rejects.toThrow(/max_waiver_ttl_hours/);
    const ok = await extendWaiverTtl(root, finding.id, 6, 24);
    expect(ok?.expires_at).toBeDefined();
  });

  it("ignores history.jsonl in .intent/.gitignore and closes report scorecard/PR comment waiver gaps", async () => {
    const root = await makeTempDir();
    await ensureIntentMetadataIgnored(root);
    const gitignore = await fs.readFile(path.join(root, ".intent", ".gitignore"), "utf8");
    expect(gitignore).toContain("history.jsonl");

    const f1 = makeFinding("high_risk_files", ".env", "environment_file", "ev", "error", "High risk");
    const expiredWaiver: Waiver = {
      id: f1.id,
      reason: "old",
      timestamp: "2025-01-01T00:00:00.000Z",
      expires_at: "2025-01-02T00:00:00.000Z"
    };
    const contract: Contract = {
      name: "r",
      intent: "Report parity",
      scope: { modify: ["src/**"], read_only: [], modify_symbols: [], read_only_symbols: ["src/auth.ts::verify"] },
      dependencies: { mode: "policy", banned_packages: ["bad-pkg"] },
      forbid: ["high_risk_files"],
      allow_exceptions: true
    };
    const ctx = {
      root,
      session: {
        activeContract: ".intent/r.yaml",
        baselineTreeHash: "abc123",
        baselineRef: "refs/intent-contract/baselines/r",
        headSha: null,
        startedAt: new Date().toISOString()
      },
      contract,
      changes: [{ status: "R" as const, file: "src/new.ts", oldFile: "src/old.ts", newFile: "src/new.ts", additions: [], deletions: [], binary: false }],
      findings: [f1],
      waivers: new Map([[expiredWaiver.id, expiredWaiver]])
    };

    const comment = generatePrCommentMarkdown(ctx);
    expect(comment).toContain("**Waivers Granted**: `0`");
    expect(comment).toContain("**Active Errors**: `1`");

    const reportPath = await generateComplianceReport(ctx);
    const reportMd = await fs.readFile(reportPath, "utf8");
    expect(reportMd).toContain("**High-Risk Files**");
    expect(reportMd).toContain("🔵 Renamed");
    expect(reportMd).toMatch(/\*\*AST Symbol Scope\*\* \| ✅ PASS/);
    expect(reportMd).toMatch(/\*\*Supply-Chain Security\*\* \| ✅ PASS/);

    // Expired waivers must not suppress findings.
    expect(filterActiveFindings([f1], ctx.waivers, Date.now(), contract)).toEqual([f1]);
  });

  it("hardens Ed25519 receipts: rejects self-signed by default, avoids overwriting non-.md reports, requires companion, and binds v2 fields", async () => {
    const keys = generateEd25519KeyPair();
    const receipt = signAuditReceipt({
      schemaVersion: 2,
      generatedAt: "2026-12-26T00:00:00.000Z",
      contractName: "gate",
      policyTreeHash: "p1",
      baselineTreeHash: "b1",
      currentTreeHash: "c1",
      contractSha256: "cs1",
      headSha: "h1",
      activeTiers: ["policy", "task"],
      activeFindingIdsSha256: "f1",
      errorCount: 0,
      warningCount: 0,
      waiverCount: 0,
      passed: true,
      reportMarkdownSha256: "r1"
    }, keys.privateKeyPem);

    expect(receipt.payload.keyId).toBe(computePublicKeyId(keys.publicKeyPem));
    expect(verifyAuditReceiptObject(receipt).valid).toBe(false);
    const selfCheck = verifyAuditReceiptObject(receipt, undefined, { allowSelfSigned: true });
    expect(selfCheck.valid).toBe(true);
    expect(selfCheck.untrustedSelfSigned).toBe(true);
    expect(verifyAuditReceiptObject(receipt, keys.publicKeyPem).valid).toBe(true);

    const root = await makeTempDir();
    const reportPath = path.join(root, "audit.txt");
    const privPath = path.join(root, "priv.pem");
    const pubPath = path.join(root, "pub.pem");
    await fs.writeFile(reportPath, "plain report\n", "utf8");
    await fs.writeFile(privPath, keys.privateKeyPem, "utf8");
    await fs.writeFile(pubPath, keys.publicKeyPem, "utf8");

    const receiptPath = await writeSignedReceipt(reportPath, {
      schemaVersion: 2,
      generatedAt: "2026-12-26T00:00:00.000Z",
      contractName: "gate",
      policyTreeHash: "p1",
      baselineTreeHash: "b1",
      errorCount: 0,
      warningCount: 0,
      waiverCount: 0,
      passed: true
    }, privPath);

    expect(receiptPath).toBe(`${reportPath}.receipt.json`);
    expect(await fs.readFile(reportPath, "utf8")).toBe("plain report\n");
    expect((await verifySignedReceiptFile(receiptPath, pubPath)).valid).toBe(true);

    await fs.rm(reportPath, { force: true });
    expect((await verifySignedReceiptFile(receiptPath, pubPath)).valid).toBe(false);
    expect((await verifySignedReceiptFile(receiptPath, pubPath, { allowMissingCompanion: true })).valid).toBe(true);
  });
});
