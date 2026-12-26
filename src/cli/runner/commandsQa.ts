import fs from "node:fs/promises";
import path from "node:path";
import { installLocalGrammars, probeTreeSitterAvailability, resolveBundledTreeSitterWasmPath, TREE_SITTER_GRAMMAR_FILES } from "../../ast/treeSitterAdapter";
import type { ContractEngine } from "../../core/engine";
import { evaluateMutationScoreOnChanges, parseMutationReportFile } from "../../qa/mutationScore";
import { runPolicyTestFile } from "../../qa/policyTest";
import { evaluateQuarantineLedger, loadQuarantineLedger } from "../../qa/quarantine";
import { compareTestReports, parseTestReportFile } from "../../qa/reportDelta";
import { readHistoryEntries, summarizeHistory } from "../../state/history";
import { formatHistoryExport, writeHistoryExport, type HistoryExportFormat } from "../../state/historyExport";
import { readSession } from "../../state/session";
import { requireValue } from "./io";

export async function runQaAndToolsCommand(
  command: string,
  filtered: string[],
  root: string,
  workspace: string,
  engine: ContractEngine
): Promise<number | undefined> {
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
    if (format === "json") process.stdout.write(JSON.stringify(evaluated, null, 2) + "\n");
    else {
      process.stdout.write(`Quarantine Ledger: ${evaluated.active.length} active, ${evaluated.expired.length} expired, ${evaluated.invalid.length} invalid.\n`);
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
    if (format === "json") process.stdout.write(JSON.stringify(evalResult, null, 2) + "\n");
    else {
      const modStr = evalResult.modifiedKillRatePct !== undefined ? `, modifiedKillRate=${evalResult.modifiedKillRatePct}%` : "";
      process.stdout.write(`Mutation Score (${report.tool}): ${evalResult.passed ? "PASSED" : "FAILED"} — overallKillRate=${evalResult.overallKillRatePct}%${modStr}, weakMutants=${evalResult.weakMutants.length}\n`);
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
      const payload = { runtimeBundled: Boolean(wasmPath), runtimeWasmPath: wasmPath ?? null, expectedGrammars: TREE_SITTER_GRAMMAR_FILES, discovered: Object.fromEntries(probe.grammarPaths) };
      if (format === "json") process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
      else {
        process.stdout.write(`Tree-sitter WASM runtime bundled: ${payload.runtimeBundled ? "yes" : "no"}\n`);
        process.stdout.write(`Discovered grammars (${probe.grammarPaths.size}/${Object.keys(TREE_SITTER_GRAMMAR_FILES).length}):\n`);
        for (const [lang, fileName] of Object.entries(TREE_SITTER_GRAMMAR_FILES)) {
          process.stdout.write(`  - ${lang}: ${probe.grammarPaths.get(lang as keyof typeof TREE_SITTER_GRAMMAR_FILES) ?? `missing (${fileName})`}\n`);
        }
      }
      return 0;
    }
    if (sub === "install") {
      const fromIdx = filtered.indexOf("--from");
      if (fromIdx < 0) throw new Error("Usage: intent-contract grammars install --from <local-grammar-dir>");
      const res = await installLocalGrammars(root, path.resolve(workspace, requireValue(filtered, fromIdx + 1, "--from")));
      process.stdout.write(`Installed ${res.installed.length} grammar(s) into ${res.targetDir}: ${res.installed.join(", ") || "none"}.\n`);
      if (res.missing.length > 0) process.stdout.write(`Not found in source directory: ${res.missing.join(", ")}.\n`);
      return res.installed.length > 0 ? 0 : 1;
    }
    throw new Error("Usage: intent-contract grammars <status|install --from <dir>> [--format text|json]");
  }

  if (command === "verify-tests") {
    const args = filtered.slice(1);
    let baselineFile: string | undefined; let currentFile: string | undefined; let minCoverage: number | undefined; let format = "text";
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === "--baseline") baselineFile = requireValue(args, ++i, "--baseline");
      else if (args[i] === "--current") currentFile = requireValue(args, ++i, "--current");
      else if (args[i] === "--min-coverage") minCoverage = Number(requireValue(args, ++i, "--min-coverage"));
      else if (args[i] === "--format") format = requireValue(args, ++i, "--format");
      else throw new Error("Unknown verify-tests option: " + args[i]);
    }
    if (!baselineFile || !currentFile) throw new Error("Usage: intent-contract verify-tests --baseline <report> --current <report> [--min-coverage <pct>] [--format text|json]");
    const result = compareTestReports(await parseTestReportFile(path.resolve(workspace, baselineFile)), await parseTestReportFile(path.resolve(workspace, currentFile)), minCoverage);
    if (format === "json") process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else {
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
    if (format === "json") process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    else {
      process.stdout.write(`Policy test suite ${result.passed ? "PASSED" : "FAILED"}: ${result.passedCount}/${result.total} case(s).\n`);
      for (const c of result.cases) process.stdout.write(`  ${c.passed ? "PASS" : "FAIL"} ${c.name}${c.reason ? ` — ${c.reason}` : ""}\n`);
    }
    return result.passed ? 0 : 1;
  }

  if (command === "guide") {
    try {
      const localGuide = await fs.readFile(path.join(root, "docs", "vibe-coding-guide.md"), "utf8");
      process.stdout.write(localGuide + (localGuide.endsWith("\n") ? "" : "\n"));
      return 0;
    } catch {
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
  }

  return undefined;
}
