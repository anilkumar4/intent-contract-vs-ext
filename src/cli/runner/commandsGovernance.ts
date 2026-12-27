import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { simulatePolicy } from "../../architecture/simulate";
import { installPreCommitHook, installPrePushHook } from "../../config/agentConfig";
import type { ContractEngine } from "../../core/engine";
import { detectFindingsForWorkspace } from "../../detectors";
import { diffTrees } from "../../git/diff";
import { createWorkingTreeSnapshot } from "../../git/snapshot";
import { ensurePolicyBaselineRef, getActiveContract, policyTreeHash } from "../../runtime/contracts";
import { generateComplianceReport } from "../../state/report";
import { readSession } from "../../state/session";
import { verifySignedReceiptFile, writeSignedReceipt } from "../../state/signedReceipt";
import { filterActiveFindings, readCodeownersEntries, readWaiversForContract, revokeWaiver } from "../../state/waivers";
import { parseArchInitOptions, parseAuditOptions, parseReportOptions, requireValue, writeCheckResult } from "./io";

export async function runGovernanceCommand(
  command: string,
  filtered: string[],
  root: string,
  workspace: string,
  cliDir: string,
  engine: ContractEngine
): Promise<number | undefined> {
  if (command === "report") {
    const options = parseReportOptions(filtered.slice(1));
    if (options.verify) {
      const verified = await verifySignedReceiptFile(
        path.resolve(workspace, options.verify),
        options.publicKey ? path.resolve(workspace, options.publicKey) : undefined,
        { allowSelfSigned: options.allowSelfSigned }
      );
      if (verified.valid) {
        const trustNote = verified.untrustedSelfSigned ? " [UNTRUSTED self-signed]" : "";
        process.stdout.write(`Audit receipt signature VERIFIED${trustNote} (sha256=${verified.payloadSha256}).\n`);
        return 0;
      }
      process.stderr.write(`Audit receipt verification FAILED: ${verified.reason ?? "unknown error"}\n`);
      return 1;
    }
    const outputPath = options.output ? path.resolve(workspace, options.output) : undefined;
    const badgePath = options.badge ? path.resolve(workspace, options.badge) : undefined;
    const prCommentPath = options.prComment ? path.resolve(workspace, options.prComment) : undefined;
    const existing = await readSession(root);
    if (!existing) throw new Error("No active Intent Contract session was found. Start a contract session before exporting a report.");
    const session = await ensurePolicyBaselineRef(root, existing);
    const summary = await getActiveContract(root);
    const policyTree = policyTreeHash(session);
    const currentTree = await createWorkingTreeSnapshot(root, summary.contract.scope.read_only);
    const diff = await diffTrees(root, policyTree, currentTree);
    const allFindings = await detectFindingsForWorkspace(root, policyTree, diff, summary.contract, summary.path);
    const waivers = await readWaiversForContract(root, summary.contract.allow_exceptions, true);
    const codeowners = summary.contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(root) : undefined;
    const generatedPath = await generateComplianceReport({ root, session, contract: summary.contract, changes: diff.changes, findings: allFindings, waivers, codeowners }, { badgePath, prCommentPath });
    if (outputPath) { await fs.mkdir(path.dirname(outputPath), { recursive: true }); await fs.copyFile(generatedPath, outputPath); }
    if (options.signKey) {
      const targetMd = outputPath ?? generatedPath;
      const active = filterActiveFindings(allFindings, waivers, Date.now(), summary.contract, codeowners);
      const activeErrs = active.filter((f) => f.severity === "error").length;
      const activeWarns = active.filter((f) => f.severity === "warning").length;
      const receiptPath = await writeSignedReceipt(targetMd, {
        schemaVersion: 2, generatedAt: new Date().toISOString(), contractName: summary.contract.name,
        policyTreeHash: policyTree, baselineTreeHash: session.baselineTreeHash, currentTreeHash: currentTree,
        contractSha256: crypto.createHash("sha256").update(summary.yaml, "utf8").digest("hex"),
        headSha: session.headSha, activeTiers: summary.activeTiers,
        activeFindingIdsSha256: crypto.createHash("sha256").update(active.map((f) => f.id).sort().join("\n"), "utf8").digest("hex"),
        errorCount: activeErrs, warningCount: activeWarns, waiverCount: allFindings.length - active.length, passed: activeErrs === 0
      }, path.resolve(workspace, options.signKey));
      process.stdout.write(`Signed audit receipt generated: ${receiptPath}\n`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const reportMarkdown = await fs.readFile(generatedPath, "utf8").catch(() => "");
      if (reportMarkdown) {
        await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, `\n\n${reportMarkdown}\n`, "utf8").catch(() => {});
        process.stdout.write("Appended compliance certificate to GITHUB_STEP_SUMMARY.\n");
      }
    }
    process.stdout.write(`Compliance report generated: ${outputPath ?? generatedPath}\n`);
    return 0;
  }

  if (command === "waive") {
    const id = filtered[1];
    const reasonIdx = filtered.indexOf("--reason");
    if (!id || id.startsWith("-") || reasonIdx < 0) throw new Error("Usage: intent-contract waive <finding-id> --reason <text> [--ticket <id>] [--approver <owner>] [--ttl <hours>] [--emergency]");
    const reason = requireValue(filtered, reasonIdx + 1, "--reason");
    const ticketIdx = filtered.indexOf("--ticket");
    const approverIdx = filtered.indexOf("--approver");
    const ttlIdx = filtered.indexOf("--ttl");
    const ttlHours = ttlIdx >= 0 ? Number(requireValue(filtered, ttlIdx + 1, "--ttl")) : undefined;
    if (ttlHours !== undefined && (!Number.isFinite(ttlHours) || ttlHours <= 0)) throw new Error("--ttl must be a positive number of hours.");
    const now = Date.now();
    const checkResult = await engine.check(root);
    const matched = checkResult.allFindings.find((f) => f.id === id || f.legacyId === id);
    const findingContext = matched
      ? { rule: matched.rule, detector: matched.detector, file: matched.file }
      : {};
    const added = await engine.addWaiver(
      root,
      {
        id, reason, timestamp: new Date(now).toISOString(),
        ...(matched ? { rule: matched.rule } : {}),
        ...(ticketIdx >= 0 ? { ticket: requireValue(filtered, ticketIdx + 1, "--ticket") } : {}),
        ...(approverIdx >= 0 ? { approver: requireValue(filtered, approverIdx + 1, "--approver") } : {}),
        ...(ttlHours !== undefined ? { expires_at: new Date(now + ttlHours * 3600_000).toISOString() } : {}),
        ...(filtered.includes("--emergency") ? { emergency: true } : {})
      },
      findingContext
    );
    process.stdout.write(`Waiver saved for "${id}" (${added.pathKind}${added.filePath ? `: ${added.filePath}` : ""}).\n`);
    return 0;
  }

  if (command === "revoke-waiver") {
    const id = filtered[1];
    if (!id || id.startsWith("-")) throw new Error("Usage: intent-contract revoke-waiver <finding-id>");
    const removed = await revokeWaiver(root, id);
    process.stdout.write(removed ? `Revoked waiver "${id}".\n` : `No waiver found for "${id}".\n`);
    return removed ? 0 : 1;
  }

  if (command === "audit") {
    const options = parseAuditOptions(filtered.slice(1));
    const result = await engine.auditArchitecture(root, { policyPath: options.policyPath, saveBaseline: options.saveBaseline });
    writeCheckResult(result.analysis.findings, result.errorCount, result.warningCount, result.passed, options.format);
    if (options.format === "text") {
      const frozenCount = result.analysis.frozenViolations?.length ?? 0;
      const resolvedCount = result.analysis.resolvedDebt?.length ?? 0;
      process.stdout.write(
        `Architecture audit summary: ${result.analysis.graph.nodes.size} node(s), ${result.analysis.observedEdges?.length ?? 0} observed edge(s), ` +
        `${result.analysis.cycles?.length ?? 0} cycle(s), ${result.analysis.staleEdges?.length ?? 0} stale edge(s), ` +
        `${frozenCount} frozen debt item(s), ${resolvedCount} resolved debt item(s).\n`
      );
      if (result.savedBaselinePath) process.stdout.write(`Saved debt baseline: ${result.savedBaselinePath}\n`);
      if (resolvedCount > 0) process.stdout.write(`Tip: ${resolvedCount} legacy debt item(s) appear resolved — re-run with --save-baseline to shrink the ratchet.\n`);
    }
    return result.passed ? 0 : 1;
  }

  if (command === "arch") {
    if (filtered[1] !== "init") throw new Error("Usage: intent-contract arch init [--format mermaid|drawio] [--depth <n>] [--output <path>]");
    const options = parseArchInitOptions(filtered.slice(2));
    const generated = await engine.generateArchitecture(root, { format: options.format, depth: options.depth });
    const outPath = path.resolve(root, options.output ?? (options.format === "drawio" ? "docs/architecture.drawio" : "docs/architecture.mmd"));
    const rel = path.relative(root, outPath);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`Unsafe output path: ${options.output}`);
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, generated.content, "utf8");
    process.stdout.write(`Generated ${options.format} architecture diagram (${generated.nodes.length} node(s), ${generated.edges.length} edge(s)) at ${rel.replace(/\\/g, "/")}.\n`);
    return 0;
  }

  if (command === "hook") {
    const sub = filtered[1];
    if (sub === "install" || !sub) {
      const cliPath = path.resolve(cliDir, "cli.js");
      await installPreCommitHook(root, cliPath);
      await installPrePushHook(root, cliPath);
      process.stdout.write("Installed Git pre-commit and pre-push hooks.\n");
      return 0;
    }
    throw new Error("Usage: intent-contract hook install");
  }

  if (command === "simulate") {
    const policyIdx = filtered.indexOf("--policy");
    const policyPath = policyIdx >= 0 ? requireValue(filtered, policyIdx + 1, "--policy") : ".intent/policy.yaml";
    const sinceIdx = filtered.indexOf("--since");
    const since = sinceIdx >= 0 ? requireValue(filtered, sinceIdx + 1, "--since") : undefined;
    const limitIdx = filtered.indexOf("--limit");
    const maxCommits = limitIdx >= 0 ? Number.parseInt(requireValue(filtered, limitIdx + 1, "--limit"), 10) : 20;
    const formatIdx = filtered.indexOf("--format");
    const fmt = formatIdx >= 0 ? requireValue(filtered, formatIdx + 1, "--format") : "text";
    const result = await simulatePolicy(root, policyPath, { since, maxCommits: Number.isFinite(maxCommits) ? maxCommits : 20 });
    if (fmt === "json") process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else {
      process.stdout.write(`Simulation (${result.policyPath}): analyzed ${result.commitsAnalyzed} commit(s), ${result.totalErrors} error(s), ${result.totalWarnings} warning(s), ${result.suggestedDebt.length} suggested arch-debt entry(ies).\n`);
      for (const spot of result.hotspots.slice(0, 5)) process.stdout.write(`  hotspot: ${spot.file} (${spot.findings})\n`);
    }
    return 0;
  }

  return undefined;
}
