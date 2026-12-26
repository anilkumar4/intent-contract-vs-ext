#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import packageManifest from "../../package.json";
import { findRepositoryRoot } from "../git/cli";
import { ContractEngine } from "../core/engine";
import {
  checkPathAgainstActivePolicy,
  ensurePolicyBaselineRef,
  getActiveContract,
  normalizeContractPath,
  policyTreeHash
} from "../runtime/contracts";
import { listCheckpoints, rollbackToCheckpoint, saveCheckpoint } from "../git/checkpoints";
import { simulatePolicy } from "../architecture/simulate";
import { compareTestReports, parseTestReportFile } from "../qa/reportDelta";
import { runPolicyTestFile } from "../qa/policyTest";
import { createWorkingTreeSnapshot } from "../git/snapshot";
import { diffTrees } from "../git/diff";
import { detectFindingsForWorkspace } from "../detectors";
import { filterActiveFindings, formatEmergencyBanner, readCodeownersEntries, readWaiversForContract, revokeWaiver } from "../state/waivers";
import { runMcpServer } from "../mcp/server";
import { readSession } from "../state/session";
import { generateComplianceReport } from "../state/report";
import { verifySignedReceiptFile, writeSignedReceipt } from "../state/signedReceipt";
import { appendHistoryEntry, readHistoryEntries, summarizeHistory } from "../state/history";
import { formatHistoryExport, writeHistoryExport, type HistoryExportFormat } from "../state/historyExport";
import { installLocalGrammars, probeTreeSitterAvailability, resolveBundledTreeSitterWasmPath, TREE_SITTER_GRAMMAR_FILES } from "../ast/treeSitterAdapter";
import { evaluateQuarantineLedger, loadQuarantineLedger } from "../qa/quarantine";
import { evaluateMutationScoreOnChanges, parseMutationReportFile } from "../qa/mutationScore";
import { policyTreeHash as sessionPolicyTreeHash } from "../runtime/contracts";
import { installPreCommitHook, installPrePushHook } from "../config/agentConfig";
import { formatFindingsAsSarif } from "./sarif";
import type { Finding } from "../detectors/types";

type OutputFormat = "text" | "json" | "github" | "sarif";

interface CheckOptions {
  base?: string;
  contractPath?: string;
  format: OutputFormat;
  index?: boolean;
  revision?: string;
  explain?: boolean;
}

export async function runCli(argv: string[], workingDirectory = process.cwd()): Promise<number> {
  const engine = new ContractEngine();
  const filtered = [...argv];
  let workspace = workingDirectory;
  const wsEqIndex = filtered.findIndex((arg) => arg.startsWith("--workspace="));
  const wsIndex = filtered.indexOf("--workspace");
  if (wsEqIndex >= 0) {
    const value = filtered[wsEqIndex].slice("--workspace=".length).trim();
    if (!value) {
      process.stderr.write("intent-contract: --workspace requires a value.\n");
      return 2;
    }
    workspace = path.resolve(workingDirectory, value);
    filtered.splice(wsEqIndex, 1);
  } else if (wsIndex >= 0) {
    const value = filtered[wsIndex + 1];
    if (!value || value.startsWith("-")) {
      process.stderr.write("intent-contract: --workspace requires a value.\n");
      return 2;
    }
    workspace = path.resolve(workingDirectory, value);
    filtered.splice(wsIndex, 2);
  }
  const command = filtered[0];
  if (command === "--version" || command === "-v") {
    process.stdout.write(`${packageManifest.version}\n`);
    return 0;
  }
  if (!command || command === "--help" || command === "-h") {
    writeUsage();
    return command ? 0 : 2;
  }
  if (filtered.includes("--help") || filtered.includes("-h")) {
    writeUsage();
    return 0;
  }

  try {
    const root = await findRepositoryRoot(workspace);
    if (command === "status") {
      const existing = await readSession(root);
      if (!existing) {
        process.stdout.write("No active Intent Contract session.\n");
        return 0;
      }
      const active = await getActiveContract(root);
      const result = await engine.check(root);
      const fmt = filtered.includes("--format") && filtered[filtered.indexOf("--format") + 1] === "json" ? "json" : "text";
      if (fmt === "json") {
        process.stdout.write(JSON.stringify({
          active: true,
          contract: active.contract.name,
          path: active.path,
          baselineTreeHash: active.session.baselineTreeHash,
          passed: result.passed,
          errorCount: result.errorCount,
          warningCount: result.warningCount,
          waiverCount: result.waivers.size
        }, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Active contract: ${active.contract.name} (${active.path})\n` +
          `Baseline: ${active.session.baselineTreeHash.slice(0, 12)}\n` +
          `Status: ${result.passed ? "PASSED" : "FAILED"} (${result.errorCount} error(s), ${result.warningCount} warning(s), ${result.waivers.size} waiver(s))\n`
        );
      }
      return 0;
    }
    if (command === "init") {
      const targetName = filtered.find((arg, idx) => idx > 0 && !arg.startsWith("-")) ?? "task";
      const safeName = targetName.replace(/[^A-Za-z0-9_-]/g, "-") || "task";
      const outPath = path.join(root, ".intent", `${safeName}.yaml`);
      try {
        await fs.access(outPath);
        throw new Error(`Contract file already exists: .intent/${safeName}.yaml`);
      } catch (err: unknown) {
        if (err instanceof Error && err.message.startsWith("Contract file already exists")) throw err;
      }
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      const starter = [
        `name: ${safeName}`,
        `intent: "Describe the scoped change goal"`,
        "scope:",
        "  modify:",
        "    - src/**",
        "  read_only:",
        "    - .github/**",
        "forbid:",
        "  - new_dependencies",
        "  - test_weakening",
        "  - high_risk_files",
        "allow_exceptions: false",
        ""
      ].join("\n");
      await fs.writeFile(outPath, starter, "utf8");
      process.stdout.write(`Created starter contract: .intent/${safeName}.yaml\n`);
      return 0;
    }
    if (command === "start") {
      const force = filtered.includes("--force") || filtered.includes("-f");
      const name = filtered.find((arg, idx) => idx > 0 && !arg.startsWith("-"));
      if (!name) throw new Error("Usage: intent-contract start <contract-name> [--force]");
      const started = await engine.startSession(root, name, { force });
      process.stdout.write("Started contract \"" + started.contract.name + "\" from " + started.path + ".\n");
      return 0;
    }
    if (command === "check") {
      const options = parseCheckOptions(filtered.slice(1));
      const result = await engine.check(root, options);
      const emergencyBanner = formatEmergencyBanner([...result.waivers.values()]);
      if (emergencyBanner && options.format === "text") {
        process.stderr.write(`${emergencyBanner}\n`);
      }
      writeCheckResult(result.findings, result.errorCount, result.warningCount, result.passed, options.format);
      if (options.explain && options.format === "text") {
        process.stdout.write(`\nRule Explanation (contract: ${result.contract.name}):\n`);
        process.stdout.write(`  scope.modify: ${result.contract.scope.modify.join(", ")}\n`);
        if (result.contract.scope.max_modify?.length) process.stdout.write(`  scope.max_modify: ${result.contract.scope.max_modify.join(", ")}\n`);
        if (result.contract.scope.read_only.length) process.stdout.write(`  scope.read_only: ${result.contract.scope.read_only.join(", ")}\n`);
        if (result.contract.ignore?.length) process.stdout.write(`  ignore: ${result.contract.ignore.join(", ")}\n`);
        if (result.contract.severity_overrides && Object.keys(result.contract.severity_overrides).length > 0) {
          process.stdout.write(`  severity_overrides: ${JSON.stringify(result.contract.severity_overrides)}\n`);
        }
        for (const f of result.findings) {
          process.stdout.write(`  - [${f.severity}] ${f.file}:${f.line ?? 1} detector=${f.detector} rule=${f.rule ?? "default"}\n`);
        }
      }
      if (process.env.INTENT_CONTRACT_HISTORY === "1") {
        await appendHistoryEntry(root, {
          timestamp: new Date().toISOString(),
          contractName: result.contract.name,
          errorCount: result.errorCount,
          warningCount: result.warningCount,
          waiverCount: result.waivers.size,
          archViolationCount: result.architectureAnalysis.violations.length,
          frozenDebtCount: result.architectureAnalysis.frozenViolations?.length ?? 0,
          totalMs: result.timings.totalMs
        }).catch(() => {});
      }

      if (process.env.GITHUB_STEP_SUMMARY) {
        try {
          const banner = `## 🛡️ Intent Contract CI Status: ${result.passed ? "✅ PASSED" : "❌ FAILED"}\n` +
            `- **Active Errors**: ${result.errorCount}\n` +
            `- **Active Warnings**: ${result.warningCount}\n` +
            `- **Total Findings**: ${result.findings.length}\n\n` +
            (result.remediationInstructions ? `### Remediation Instructions\n\`\`\`\n${result.remediationInstructions}\n\`\`\`\n` : "");
          await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, banner, "utf8");
        } catch {
          // Ignore
        }
      }

      return result.passed ? 0 : 1;
    }
    if (command === "history") {
      const limitIdx = filtered.indexOf("--limit");
      const limit = limitIdx >= 0 ? Number(requireValue(filtered, limitIdx + 1, "--limit")) : 50;
      const entries = await readHistoryEntries(root, Number.isFinite(limit) ? limit : 50);
      const exportIdx = filtered.indexOf("--export");
      if (exportIdx >= 0) {
        const exportFmt = requireValue(filtered, exportIdx + 1, "--export") as HistoryExportFormat;
        if (!["json", "csv", "sql", "sqlite", "parquet"].includes(exportFmt)) {
          throw new Error("--export must be json, csv, sql, sqlite, or parquet.");
        }
        const outIdx = filtered.indexOf("--output");
        if (outIdx >= 0) {
          const outPath = path.resolve(workspace, requireValue(filtered, outIdx + 1, "--output"));
          await writeHistoryExport(entries, exportFmt, outPath);
          process.stdout.write(`Exported ${entries.length} history entry(ies) as ${exportFmt} to ${outPath}.\n`);
        } else if (exportFmt === "sqlite" || exportFmt === "parquet") {
          throw new Error(`--output <path> is required for binary export format "${exportFmt}".`);
        } else {
          process.stdout.write(formatHistoryExport(entries, exportFmt));
        }
        return 0;
      }
      const summary = summarizeHistory(entries);
      if (filtered.includes("--format") && filtered[filtered.indexOf("--format") + 1] === "json") {
        process.stdout.write(JSON.stringify({ summary, entries }, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Drift History (${summary.count} check(s)): avgErrors=${summary.avgErrors}, avgWarnings=${summary.avgWarnings}, ` +
          `totalWaivers=${summary.totalWaiversSeen}, latestArchDebt=${summary.latestArchDebt}\n`
        );
      }
      return 0;
    }
    if (command === "quarantine") {
      const fileIdx = filtered.indexOf("--file");
      const ledgerFile = fileIdx >= 0 ? requireValue(filtered, fileIdx + 1, "--file") : ".intent/quarantine.yaml";
      const entries = await loadQuarantineLedger(root, ledgerFile);
      const evaluated = evaluateQuarantineLedger(entries);
      const formatIdx = filtered.indexOf("--format");
      const format = formatIdx >= 0 ? requireValue(filtered, formatIdx + 1, "--format") : "text";
      if (format === "json") {
        process.stdout.write(JSON.stringify(evaluated, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Quarantine Ledger: ${evaluated.active.length} active, ${evaluated.expired.length} expired, ${evaluated.invalid.length} invalid.\n`
        );
        for (const f of evaluated.findings) process.stdout.write(`- [${f.severity}] ${f.message}\n`);
      }
      return evaluated.expired.length === 0 && evaluated.invalid.length === 0 ? 0 : 1;
    }
    if (command === "mutation") {
      const reportIdx = filtered.indexOf("--report");
      if (reportIdx < 0) throw new Error("Usage: intent-contract mutation --report <path> [--min-kill-rate <pct>] [--format text|json]");
      const reportFile = path.resolve(workspace, requireValue(filtered, reportIdx + 1, "--report"));
      const minIdx = filtered.indexOf("--min-kill-rate");
      const minKillRate = minIdx >= 0 ? Number(requireValue(filtered, minIdx + 1, "--min-kill-rate")) : 80;
      const report = await parseMutationReportFile(reportFile);
      const active = await readSession(root).catch(() => undefined);
      const changes = active ? (await engine.check(root)).diff.changes : [];
      const evalResult = evaluateMutationScoreOnChanges(report, changes, Number.isFinite(minKillRate) ? minKillRate : 80);
      const formatIdx = filtered.indexOf("--format");
      const format = formatIdx >= 0 ? requireValue(filtered, formatIdx + 1, "--format") : "text";
      if (format === "json") {
        process.stdout.write(JSON.stringify(evalResult, null, 2) + "\n");
      } else {
        const modStr = evalResult.modifiedKillRatePct !== undefined ? `, modifiedKillRate=${evalResult.modifiedKillRatePct}%` : "";
        process.stdout.write(
          `Mutation Score (${report.tool}): ${evalResult.passed ? "PASSED" : "FAILED"} — overallKillRate=${evalResult.overallKillRatePct}%${modStr}, weakMutants=${evalResult.weakMutants.length}\n`
        );
      }
      return evalResult.passed ? 0 : 1;
    }
    if (command === "grammars") {
      const sub = filtered[1] ?? "status";
      if (sub === "status") {
        const wasmPath = await resolveBundledTreeSitterWasmPath();
        const probe = await probeTreeSitterAvailability({ repoRoot: root });
        const fmtIdx = filtered.indexOf("--format");
        const format = fmtIdx >= 0 ? requireValue(filtered, fmtIdx + 1, "--format") : "text";
        const payload = {
          runtimeBundled: Boolean(wasmPath),
          runtimeWasmPath: wasmPath ?? null,
          expectedGrammars: TREE_SITTER_GRAMMAR_FILES,
          discovered: Object.fromEntries(probe.grammarPaths)
        };
        if (format === "json") {
          process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
        } else {
          process.stdout.write(`Tree-sitter WASM runtime bundled: ${payload.runtimeBundled ? "yes" : "no"}\n`);
          process.stdout.write(`Discovered grammars (${probe.grammarPaths.size}/${Object.keys(TREE_SITTER_GRAMMAR_FILES).length}):\n`);
          for (const [lang, fileName] of Object.entries(TREE_SITTER_GRAMMAR_FILES)) {
            const found = probe.grammarPaths.get(lang as keyof typeof TREE_SITTER_GRAMMAR_FILES);
            process.stdout.write(`  - ${lang}: ${found ?? `missing (${fileName})`}\n`);
          }
        }
        return 0;
      }
      if (sub === "install") {
        const fromIdx = filtered.indexOf("--from");
        if (fromIdx < 0) {
          throw new Error("Usage: intent-contract grammars install --from <local-grammar-dir>");
        }
        const sourceDir = path.resolve(workspace, requireValue(filtered, fromIdx + 1, "--from"));
        const res = await installLocalGrammars(root, sourceDir);
        process.stdout.write(`Installed ${res.installed.length} grammar(s) into ${res.targetDir}: ${res.installed.join(", ") || "none"}.\n`);
        if (res.missing.length > 0) {
          process.stdout.write(`Not found in source directory: ${res.missing.join(", ")}.\n`);
        }
        return res.installed.length > 0 ? 0 : 1;
      }
      throw new Error("Usage: intent-contract grammars <status|install --from <dir>> [--format text|json]");
    }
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
      if (!existing) {
        throw new Error("No active Intent Contract session was found. Start a contract session before exporting a report.");
      }
      const session = await ensurePolicyBaselineRef(root, existing);
      const summary = await getActiveContract(root);
      const policyTree = policyTreeHash(session);
      const currentTree = await createWorkingTreeSnapshot(root, summary.contract.scope.read_only);
      const diff = await diffTrees(root, policyTree, currentTree);
      const allFindings = await detectFindingsForWorkspace(root, policyTree, diff, summary.contract, summary.path);
      const waivers = await readWaiversForContract(root, summary.contract.allow_exceptions, true);
      const codeowners = summary.contract.exceptions?.require_approver_codeowners
        ? await readCodeownersEntries(root)
        : undefined;

      const generatedPath = await generateComplianceReport({
        root,
        session,
        contract: summary.contract,
        changes: diff.changes,
        findings: allFindings,
        waivers,
        codeowners
      }, { badgePath, prCommentPath });

      if (outputPath) {
        await fs.mkdir(path.dirname(outputPath), { recursive: true });
        await fs.copyFile(generatedPath, outputPath);
      }

      if (options.signKey) {
        const targetMd = outputPath ?? generatedPath;
        const active = filterActiveFindings(allFindings, waivers, Date.now(), summary.contract, codeowners);
        const activeErrs = active.filter((f) => f.severity === "error").length;
        const activeWarns = active.filter((f) => f.severity === "warning").length;
        const activeWaivedCount = allFindings.length - active.length;
        const contractSha256 = crypto.createHash("sha256").update(summary.yaml, "utf8").digest("hex");
        const activeFindingIdsSha256 = crypto
          .createHash("sha256")
          .update(active.map((f) => f.id).sort().join("\n"), "utf8")
          .digest("hex");
        const receiptPath = await writeSignedReceipt(targetMd, {
          schemaVersion: 2,
          generatedAt: new Date().toISOString(),
          contractName: summary.contract.name,
          policyTreeHash: sessionPolicyTreeHash(session),
          baselineTreeHash: session.baselineTreeHash,
          currentTreeHash: currentTree,
          contractSha256,
          headSha: session.headSha,
          activeTiers: summary.activeTiers,
          activeFindingIdsSha256,
          errorCount: activeErrs,
          warningCount: activeWarns,
          waiverCount: activeWaivedCount,
          passed: activeErrs === 0
        }, path.resolve(workspace, options.signKey));
        process.stdout.write(`Signed audit receipt generated: ${receiptPath}\n`);
      }

      const stepSummaryFile = process.env.GITHUB_STEP_SUMMARY;
      if (stepSummaryFile) {
        try {
          const reportMarkdown = await fs.readFile(generatedPath, "utf8");
          await fs.appendFile(stepSummaryFile, `\n\n${reportMarkdown}\n`, "utf8");
          process.stdout.write("Appended compliance certificate to GITHUB_STEP_SUMMARY.\n");
        } catch {
          // Ignore
        }
      }

      process.stdout.write(`Compliance report generated: ${outputPath ?? generatedPath}\n`);
      return 0;
    }
    if (command === "verify-tests") {
      const args = filtered.slice(1);
      let baselineFile: string | undefined;
      let currentFile: string | undefined;
      let minCoverage: number | undefined;
      let format = "text";
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === "--baseline") baselineFile = requireValue(args, ++i, "--baseline");
        else if (args[i] === "--current") currentFile = requireValue(args, ++i, "--current");
        else if (args[i] === "--min-coverage") minCoverage = Number(requireValue(args, ++i, "--min-coverage"));
        else if (args[i] === "--format") format = requireValue(args, ++i, "--format");
        else throw new Error("Unknown verify-tests option: " + args[i]);
      }
      if (!baselineFile || !currentFile) {
        throw new Error("Usage: intent-contract verify-tests --baseline <report> --current <report> [--min-coverage <pct>] [--format text|json]");
      }
      const baseline = await parseTestReportFile(path.resolve(workspace, baselineFile));
      const current = await parseTestReportFile(path.resolve(workspace, currentFile));
      const result = compareTestReports(baseline, current, minCoverage);
      if (format === "json") {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(`Test delta gate ${result.passed ? "PASSED" : "FAILED"}.\n`);
        for (const reason of result.reasons) process.stdout.write(`- ${reason}\n`);
      }
      return result.passed ? 0 : 1;
    }
    if (command === "test-policy") {
      const args = filtered.slice(1);
      const formatIdx = args.indexOf("--format");
      const format = formatIdx >= 0 ? requireValue(args, formatIdx + 1, "--format") : "text";
      const fixtureArg = args.find((arg, idx) => !arg.startsWith("-") && (formatIdx < 0 || idx !== formatIdx + 1));
      const result = await runPolicyTestFile(root, fixtureArg ?? ".intent/policy.test.yaml");
      if (format === "json") {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(`Policy test suite ${result.passed ? "PASSED" : "FAILED"}: ${result.passedCount}/${result.total} case(s).\n`);
        for (const c of result.cases) {
          process.stdout.write(`  ${c.passed ? "PASS" : "FAIL"} ${c.name}${c.reason ? ` — ${c.reason}` : ""}\n`);
        }
      }
      return result.passed ? 0 : 1;
    }
    if (command === "check-path") {
      const target = filtered[1];
      if (!target) throw new Error("Usage: intent-contract check-path <file> [--strict] [--format json]");
      const strict = filtered.includes("--strict");
      const verdict = await checkPathAgainstActivePolicy(root, target);
      if (filtered.includes("--format") && filtered[filtered.indexOf("--format") + 1] === "json") {
        process.stdout.write(JSON.stringify(verdict, null, 2) + "\n");
      } else {
        process.stdout.write(`${verdict.message}\n`);
      }
      if (verdict.status === "read_only") return 1;
      if (strict && verdict.status === "outside_modify") return 1;
      return 0;
    }
    if (command === "waive") {
      const id = filtered[1];
      const reasonIdx = filtered.indexOf("--reason");
      if (!id || id.startsWith("-") || reasonIdx < 0) {
        throw new Error("Usage: intent-contract waive <finding-id> --reason <text> [--ticket <id>] [--approver <owner>] [--ttl <hours>] [--emergency]");
      }
      const reason = requireValue(filtered, reasonIdx + 1, "--reason");
      const ticketIdx = filtered.indexOf("--ticket");
      const approverIdx = filtered.indexOf("--approver");
      const ttlIdx = filtered.indexOf("--ttl");
      const ttlHours = ttlIdx >= 0 ? Number(requireValue(filtered, ttlIdx + 1, "--ttl")) : undefined;
      if (ttlHours !== undefined && (!Number.isFinite(ttlHours) || ttlHours <= 0)) {
        throw new Error("--ttl must be a positive number of hours.");
      }
      const now = Date.now();
      const added = await engine.addWaiver(root, {
        id,
        reason,
        timestamp: new Date(now).toISOString(),
        ...(ticketIdx >= 0 ? { ticket: requireValue(filtered, ticketIdx + 1, "--ticket") } : {}),
        ...(approverIdx >= 0 ? { approver: requireValue(filtered, approverIdx + 1, "--approver") } : {}),
        ...(ttlHours !== undefined ? { expires_at: new Date(now + ttlHours * 3600_000).toISOString() } : {}),
        ...(filtered.includes("--emergency") ? { emergency: true } : {})
      });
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
    if (command === "mcp") {
      await runMcpServer(root);
      return 0;
    }
    if (command === "checkpoint") {
      const sub = filtered[1];
      const active = await getActiveContract(root).catch(() => undefined);
      const ro = active?.contract.scope.read_only ?? [];
      if (sub === "save") {
        const name = filtered[2];
        if (!name) throw new Error("Usage: intent-contract checkpoint save <name>");
        const info = await saveCheckpoint(root, name, ro);
        process.stdout.write(`Saved checkpoint "${info.name}" (${info.treeHash.slice(0, 12)}).\n`);
        return 0;
      }
      if (sub === "list") {
        const list = await listCheckpoints(root);
        if (list.length === 0) {
          process.stdout.write("No checkpoints saved.\n");
        } else {
          for (const item of list) process.stdout.write(`${item.name}\t${item.treeHash.slice(0, 12)}\n`);
        }
        return 0;
      }
      if (sub === "rollback") {
        const name = filtered[2];
        if (!name) throw new Error("Usage: intent-contract checkpoint rollback <name>");
        const res = await rollbackToCheckpoint(root, name, ro);
        process.stdout.write(`Rolled back ${res.reverted.length} file(s) to checkpoint "${name}".\n`);
        return 0;
      }
      throw new Error("Usage: intent-contract checkpoint <save|list|rollback> [name]");
    }
    if (command === "revert") {
      const file = filtered[1];
      if (!file) throw new Error("Usage: intent-contract revert <file>");
      const repoPath = normalizeContractPath(file, root);
      await engine.revertFile(root, repoPath);
      process.stdout.write("Restored " + repoPath + " to the active Intent Contract baseline.\n");
      return 0;
    }
    if (command === "audit") {
      const options = parseAuditOptions(filtered.slice(1));
      const result = await engine.auditArchitecture(root, {
        policyPath: options.policyPath,
        saveBaseline: options.saveBaseline
      });
      writeCheckResult(result.analysis.findings, result.errorCount, result.warningCount, result.passed, options.format);
      if (options.format === "text") {
        const frozenCount = result.analysis.frozenViolations?.length ?? 0;
        const resolvedCount = result.analysis.resolvedDebt?.length ?? 0;
        const cycleCount = result.analysis.cycles?.length ?? 0;
        const staleCount = result.analysis.staleEdges?.length ?? 0;
        process.stdout.write(
          `Architecture audit summary: ${result.analysis.graph.nodes.size} node(s), ` +
          `${result.analysis.observedEdges?.length ?? 0} observed edge(s), ` +
          `${cycleCount} cycle(s), ${staleCount} stale edge(s), ` +
          `${frozenCount} frozen debt item(s), ${resolvedCount} resolved debt item(s).\n`
        );
        if (result.savedBaselinePath) {
          process.stdout.write(`Saved debt baseline: ${result.savedBaselinePath}\n`);
        }
        if (resolvedCount > 0) {
          process.stdout.write(`Tip: ${resolvedCount} legacy debt item(s) appear resolved — re-run with --save-baseline to shrink the ratchet.\n`);
        }
      }
      return result.passed ? 0 : 1;
    }
    if (command === "arch") {
      const sub = filtered[1];
      if (sub !== "init") throw new Error("Usage: intent-contract arch init [--format mermaid|drawio] [--depth <n>] [--output <path>]");
      const options = parseArchInitOptions(filtered.slice(2));
      const generated = await engine.generateArchitecture(root, { format: options.format, depth: options.depth });
      const defaultOut = options.format === "drawio" ? "docs/architecture.drawio" : "docs/architecture.mmd";
      const outPath = path.resolve(root, options.output ?? defaultOut);
      const rel = path.relative(root, outPath);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Unsafe output path: ${options.output}`);
      }
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, generated.content, "utf8");
      process.stdout.write(
        `Generated ${options.format} architecture diagram (${generated.nodes.length} node(s), ${generated.edges.length} edge(s)) at ${rel.replace(/\\/g, "/")}.\n`
      );
      return 0;
    }
    if (command === "stop") {
      await engine.stopSession(root);
      process.stdout.write("Stopped the active Intent Contract.\n");
      return 0;
    }
    if (command === "hook") {
      const sub = filtered[1];
      if (sub === "install" || !sub) {
        const cliPath = path.resolve(__dirname, "cli.js");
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
      if (fmt === "json") {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(
          `Simulation (${result.policyPath}): analyzed ${result.commitsAnalyzed} commit(s), ` +
          `${result.totalErrors} error(s), ${result.totalWarnings} warning(s), ` +
          `${result.suggestedDebt.length} suggested arch-debt entry(ies).\n`
        );
        for (const spot of result.hotspots.slice(0, 5)) {
          process.stdout.write(`  hotspot: ${spot.file} (${spot.findings})\n`);
        }
      }
      return 0;
    }
    if (command === "guide") {
      try {
        const localGuide = await fs.readFile(path.join(root, "docs", "vibe-coding-guide.md"), "utf8");
        process.stdout.write(localGuide + (localGuide.endsWith("\n") ? "" : "\n"));
        return 0;
      } catch {
        // Fall back to concise built-in summary when repo lacks local guide.
      }
      process.stdout.write(
        "Intent Contract Vibe Coding Guide:\n\n" +
        "Read the complete guide online:\n" +
        "  https://github.com/anilkumar4/intent-contract-vs-ext/blob/master/docs/vibe-coding-guide.md\n\n" +
        "Quick Workflow:\n" +
        "  1. Define task boundary:   .intent/<feature>.yaml\n" +
        "  2. Lock baseline snapshot: intent-contract start <feature>\n" +
        "  3. Install safety hooks:   intent-contract hook install\n" +
        "  4. Vibe code freely with:  Cursor, Claude Code, Copilot, or Antigravity\n" +
        "  5. Check violations:       intent-contract check\n" +
        "  6. Stage & push safely:    intent-contract check --index && git push\n" +
        "  7. Conclude session:       intent-contract stop\n"
      );
      return 0;
    }
    throw new Error("Unknown command: " + command);
  } catch (error) {
    process.stderr.write("intent-contract: " + (error instanceof Error ? error.message : String(error)) + "\n");
    return 2;
  }
}

function parseCheckOptions(args: string[]): CheckOptions {
  const options: CheckOptions = { format: "text" };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--base") options.base = requireValue(args, ++index, "--base");
    else if (arg === "--contract") options.contractPath = requireValue(args, ++index, "--contract");
    else if (arg === "--index") options.index = true;
    else if (arg === "--revision") options.revision = requireValue(args, ++index, "--revision");
    else if (arg === "--explain") options.explain = true;
    else if (arg === "--format") {
      const value = requireValue(args, ++index, "--format");
      if (value !== "text" && value !== "json" && value !== "github" && value !== "sarif") {
        throw new Error("--format must be text, json, github, or sarif.");
      }
      options.format = value;
    } else if (arg === "--help" || arg === "-h") {
      writeUsage();
      return options;
    } else throw new Error("Unknown check option: " + arg);
  }
  if (options.index && options.revision) throw new Error("--index and --revision cannot be used together.");
  return options;
}

interface ReportCliOptions {
  output?: string;
  badge?: string;
  prComment?: string;
  signKey?: string;
  verify?: string;
  publicKey?: string;
  allowSelfSigned?: boolean;
}

function parseReportOptions(args: string[]): ReportCliOptions {
  const options: ReportCliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--output") {
      options.output = requireValue(args, ++index, "--output");
    } else if (arg === "--badge") {
      options.badge = requireValue(args, ++index, "--badge");
    } else if (arg === "--pr-comment") {
      options.prComment = requireValue(args, ++index, "--pr-comment");
    } else if (arg === "--sign-key") {
      options.signKey = requireValue(args, ++index, "--sign-key");
    } else if (arg === "--verify") {
      options.verify = requireValue(args, ++index, "--verify");
    } else if (arg === "--public-key") {
      options.publicKey = requireValue(args, ++index, "--public-key");
    } else if (arg === "--allow-self-signed") {
      options.allowSelfSigned = true;
    } else if (arg === "--help" || arg === "-h") {
      writeUsage();
      return options;
    } else {
      throw new Error("Unknown report option: " + arg);
    }
  }
  return options;
}

interface AuditCliOptions {
  policyPath?: string;
  saveBaseline?: string;
  format: OutputFormat;
}

function parseAuditOptions(args: string[]): AuditCliOptions {
  const options: AuditCliOptions = { format: "text" };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--policy") options.policyPath = requireValue(args, ++index, "--policy");
    else if (arg === "--save-baseline") options.saveBaseline = requireValue(args, ++index, "--save-baseline");
    else if (arg === "--format") {
      const value = requireValue(args, ++index, "--format");
      if (value !== "text" && value !== "json" && value !== "github" && value !== "sarif") {
        throw new Error("--format must be text, json, github, or sarif.");
      }
      options.format = value;
    } else if (arg === "--help" || arg === "-h") {
      writeUsage();
      return options;
    } else {
      throw new Error("Unknown audit option: " + arg);
    }
  }
  return options;
}

interface ArchInitCliOptions {
  format: "mermaid" | "drawio";
  depth: number;
  output?: string;
}

function parseArchInitOptions(args: string[]): ArchInitCliOptions {
  const options: ArchInitCliOptions = { format: "mermaid", depth: 2 };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--format") {
      const value = requireValue(args, ++index, "--format");
      if (value !== "mermaid" && value !== "drawio") throw new Error("--format must be mermaid or drawio.");
      options.format = value;
    } else if (arg === "--depth") {
      const value = Number(requireValue(args, ++index, "--depth"));
      if (!Number.isFinite(value) || value < 1) throw new Error("--depth must be a positive integer.");
      options.depth = Math.floor(value);
    } else if (arg === "--output") {
      options.output = requireValue(args, ++index, "--output");
    } else if (arg === "--help" || arg === "-h") {
      writeUsage();
      return options;
    } else {
      throw new Error("Unknown arch init option: " + arg);
    }
  }
  return options;
}

function writeCheckResult(findings: Finding[], errors: number, warnings: number, passed: boolean, format: OutputFormat): void {
  if (format === "sarif") {
    process.stdout.write(JSON.stringify(formatFindingsAsSarif(findings), null, 2) + "\n");
    return;
  }
  if (format === "json") {
    process.stdout.write(JSON.stringify({ passed, errorCount: errors, warningCount: warnings, findings }, null, 2) + "\n");
    return;
  }
  if (format === "github") {
    for (const finding of findings) {
      const level = finding.severity === "error" ? "error" : "warning";
      const properties = "file=" + escapeProperty(finding.file) + (finding.line ? ",line=" + finding.line : "");
      process.stdout.write("::" + level + " " + properties + "::" + escapeData(finding.message) + "\n");
    }
    process.stdout.write("Intent Contract " + (passed ? "passed" : "failed") + ": " + errors + " error(s), " + warnings + " warning(s).\n");
    return;
  }

  process.stdout.write("Intent Contract " + (passed ? "passed" : "failed") + ": " + errors + " error(s), " + warnings + " warning(s).\n");
  if (findings.length === 0) {
    process.stdout.write("No findings.\n");
    return;
  }
  for (const finding of findings) {
    process.stdout.write(
      finding.severity.toUpperCase() + " " + finding.file + (finding.line ? ":" + finding.line : "") +
      " [" + (finding.rule ?? finding.detector) + "]: " + finding.message + "\n"
    );
    if (finding.evidence) process.stdout.write("  " + finding.evidence.replace(/\r?\n/g, " ") + "\n");
  }
}

function escapeProperty(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function requireValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith("--")) throw new Error(option + " requires a value.");
  return value;
}

function writeUsage(): void {
  process.stdout.write(
    "Intent Contract CLI\n\n" +
    "  intent-contract init [<name>]\n" +
    "  intent-contract status [--format text|json]\n" +
    "  intent-contract start <contract-name> [--force]\n" +
    "  intent-contract check [--base <git-ref>] [--contract <path>] [--format text|json|github|sarif] [--index | --revision <commit>] [--explain]\n" +
    "  intent-contract simulate [--policy <path>] [--since <timespec>] [--limit <n>] [--format text|json]\n" +
    "  intent-contract --version | -v\n" +
    "  intent-contract audit [--policy <path>] [--save-baseline <path>] [--format text|json|sarif]\n" +
    "  intent-contract arch init [--format mermaid|drawio] [--depth <n>] [--output <path>]\n" +
    "  intent-contract report [--output <path>] [--badge <path>] [--pr-comment <path>] [--sign-key <ed25519.pem>]\n" +
    "  intent-contract report --verify <receipt.json> [--public-key <pub.pem>]\n" +
    "  intent-contract history [--limit <n>] [--format text|json] [--export json|csv|sql|sqlite|parquet [--output <path>]]\n" +
    "  intent-contract grammars <status|install --from <dir>> [--format text|json]\n" +
    "  intent-contract quarantine [--file <path>] [--format text|json]\n" +
    "  intent-contract mutation --report <path> [--min-kill-rate <pct>] [--format text|json]\n" +
    "  intent-contract verify-tests --baseline <report> --current <report> [--min-coverage <pct>] [--format text|json]\n" +
    "  intent-contract test-policy [<fixture>] [--format text|json]\n" +
    "  intent-contract check-path <file> [--format json]\n" +
    "  intent-contract checkpoint <save|list|rollback> [name]\n" +
    "  intent-contract revert <file>\n" +
    "  intent-contract hook install\n" +
    "  intent-contract guide\n" +
    "  intent-contract stop\n" +
    "  intent-contract --workspace <repo-path> <command>\n"
  );
}

if (require.main === module) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write("intent-contract: " + (error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 2;
  });
}
