import fs from "node:fs/promises";
import path from "node:path";
import type { ContractEngine } from "../../core/engine";
import { listCheckpoints, rollbackToCheckpoint, saveCheckpoint } from "../../git/checkpoints";
import { checkPathAgainstActivePolicy, getActiveContract, normalizeContractPath } from "../../runtime/contracts";
import { appendHistoryEntry } from "../../state/history";
import { readSession } from "../../state/session";
import { formatEmergencyBanner } from "../../state/waivers";
import { parseCheckOptions, writeCheckResult } from "./io";

export async function runCoreCommand(command: string, filtered: string[], root: string, engine: ContractEngine): Promise<number | undefined> {
  if (command === "status") {
    const existing = await readSession(root);
    if (!existing) { process.stdout.write("No active Intent Contract session.\n"); return 0; }
    const active = await getActiveContract(root);
    const result = await engine.check(root);
    const fmt = filtered.includes("--format") && filtered[filtered.indexOf("--format") + 1] === "json" ? "json" : "text";
    if (fmt === "json") {
      process.stdout.write(JSON.stringify({
        active: true, contract: active.contract.name, path: active.path, baselineTreeHash: active.session.baselineTreeHash,
        passed: result.passed, errorCount: result.errorCount, warningCount: result.warningCount, waiverCount: result.waivers.size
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
    await fs.writeFile(outPath, [
      `name: ${safeName}`, `intent: "Describe the scoped change goal"`, "scope:", "  modify:", "    - src/**",
      "  read_only:", "    - .github/**", "forbid:", "  - new_dependencies", "  - test_weakening",
      "  - high_risk_files", "allow_exceptions: false", ""
    ].join("\n"), "utf8");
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
    if (emergencyBanner && options.format === "text") process.stderr.write(`${emergencyBanner}\n`);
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
      for (const f of result.findings) process.stdout.write(`  - [${f.severity}] ${f.file}:${f.line ?? 1} detector=${f.detector} rule=${f.rule ?? "default"}\n`);
    }
    if (process.env.INTENT_CONTRACT_HISTORY === "1") {
      await appendHistoryEntry(root, {
        timestamp: new Date().toISOString(), contractName: result.contract.name, errorCount: result.errorCount,
        warningCount: result.warningCount, waiverCount: result.waivers.size,
        archViolationCount: result.architectureAnalysis.violations.length,
        frozenDebtCount: result.architectureAnalysis.frozenViolations?.length ?? 0, totalMs: result.timings.totalMs
      }).catch(() => {});
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const banner = `## Intent Contract CI Status: ${result.passed ? "PASSED" : "FAILED"}\n` +
        `- **Active Errors**: ${result.errorCount}\n- **Active Warnings**: ${result.warningCount}\n- **Total Findings**: ${result.findings.length}\n\n` +
        (result.remediationInstructions ? `### Remediation Instructions\n\`\`\`\n${result.remediationInstructions}\n\`\`\`\n` : "");
      await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, banner, "utf8").catch(() => {});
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
      if (list.length === 0) process.stdout.write("No checkpoints saved.\n");
      else for (const item of list) process.stdout.write(`${item.name}\t${item.treeHash.slice(0, 12)}\n`);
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

  if (command === "stop") {
    await engine.stopSession(root);
    process.stdout.write("Stopped the active Intent Contract.\n");
    return 0;
  }
  return undefined;
}
