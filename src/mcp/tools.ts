import type { ContractEngine } from "../core/engine";
import { listCheckpoints, rollbackToCheckpoint, saveCheckpoint } from "../git/checkpoints";
import { findRepositoryRoot } from "../git/cli";
import { analyzeTestImpact } from "../qa/testImpact";
import { checkPathAgainstActivePolicy, revertIntentSymbol } from "../runtime/contracts";
import { readSession } from "../state/session";

export async function callTool(engine: ContractEngine, defaultRoot: string, params: Record<string, unknown>): Promise<unknown> {
  const name = params.name;
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (typeof name !== "string") throw new Error("tools/call requires a tool name.");
  const root = typeof args.workspace === "string" && args.workspace.trim()
    ? await findRepositoryRoot(args.workspace.trim())
    : defaultRoot;

  if (name === "get_active_contract") {
    const active = await engine.getActive(root);
    return toolResult({
      path: active.path,
      yaml: active.yaml,
      name: active.contract.name,
      intent: active.contract.intent,
      modify: active.contract.scope.modify,
      read_only: active.contract.scope.read_only,
      modify_symbols: active.contract.scope.modify_symbols ?? [],
      forbid: active.contract.forbid,
      architecture: active.contract.architecture
    });
  }
  if (name === "verify_intent_contract") {
    const verification = await engine.check(root);
    return toolResult({
      passed: verification.passed,
      errorCount: verification.errorCount,
      warningCount: verification.warningCount,
      findings: verification.findings,
      remediationInstructions: verification.remediationInstructions
    });
  }
  if (name === "revert_out_of_scope_files") {
    if (args.dryRun === true) {
      const preview = await engine.previewRevertOutOfScope(root);
      return toolResult({
        dryRun: true,
        scopeFiles: preview.scopeFiles,
        skippedNonScopeFiles: preview.skippedNonScopeFiles
      });
    }
    let files: string[] | undefined;
    if (args.files !== undefined) {
      if (!Array.isArray(args.files) || args.files.some((file) => typeof file !== "string")) {
        throw new Error("files must be an array of repository-relative paths.");
      }
      files = args.files as string[];
    }
    const result = await engine.revertOutOfScope(root, files);
    return toolResult({
      reverted: result.reverted,
      count: result.reverted.length,
      skippedNonScopeFiles: result.skippedNonScopeFiles
    });
  }
  if (name === "check_path") {
    if (typeof args.path !== "string" || !args.path.trim()) throw new Error("path is required.");
    const check = await checkPathAgainstActivePolicy(root, args.path.trim());
    return toolResult({ ...check });
  }
  if (name === "audit_architecture") {
    const policyPath = typeof args.policyPath === "string" && args.policyPath.trim() ? args.policyPath.trim() : undefined;
    const audit = await engine.auditArchitecture(root, { policyPath });
    return toolResult({
      passed: audit.passed,
      errorCount: audit.errorCount,
      warningCount: audit.warningCount,
      findings: audit.analysis.findings,
      cycles: audit.analysis.cycles,
      staleEdges: audit.analysis.staleEdges
    });
  }
  if (name === "restore_symbol") {
    if (typeof args.file !== "string" || !args.file.trim()) throw new Error("file is required.");
    if (typeof args.selector !== "string" && typeof args.selector !== "number") {
      throw new Error("selector (symbol name or 1-indexed line) is required.");
    }
    const restored = await revertIntentSymbol(root, args.file.trim(), args.selector);
    return toolResult({ ...restored });
  }
  if (name === "get_qa_impact") {
    const check = await engine.check(root);
    const impact = analyzeTestImpact(check.diff.changes, Boolean(check.contract.require_tests_for_changes), {
      fileEdges: check.architectureAnalysis.fileEdges
    });
    return toolResult({ ...impact });
  }
  if (name === "checkpoint") {
    const action = typeof args.action === "string" ? args.action : "list";
    if (action === "list") {
      return toolResult({ checkpoints: await listCheckpoints(root) });
    }
    if (typeof args.name !== "string" || !args.name.trim()) {
      throw new Error("name is required for checkpoint save/rollback.");
    }
    if (action === "save") {
      return toolResult({ saved: await saveCheckpoint(root, args.name.trim()) });
    }
    if (action === "rollback") {
      return toolResult({ ...(await rollbackToCheckpoint(root, args.name.trim())) });
    }
    throw new Error(`Unsupported checkpoint action: ${action}`);
  }
  if (name === "start_intent_contract") {
    if (typeof args.name !== "string" || !args.name.trim()) throw new Error("name must identify a contract in .intent/.");
    const session = await readSession(root);
    if (session) {
      throw new Error("An Intent Contract session is already active. Agents cannot re-start contracts or re-baseline away active violations.");
    }
    const active = await engine.startSession(root, args.name.trim());
    return toolResult({ started: true, name: active.contract.name, path: active.path, startedAt: active.session.startedAt });
  }
  if (name === "get_remediation_instructions") {
    const verification = await engine.check(root);
    return toolResult({
      passed: verification.passed,
      violationsCount: verification.findings.length,
      remediationInstructions: verification.remediationInstructions,
      findings: verification.findings
    });
  }
  if (name === "self_heal_contract") {
    const verificationBefore = await engine.check(root);
    if (verificationBefore.passed && verificationBefore.findings.length === 0) {
      return toolResult({
        healed: true,
        revertedFiles: [],
        skippedNonScopeFiles: [],
        message: "No active violations found. Contract is already compliant.",
        remainingViolations: 0,
        findings: []
      });
    }
    const revertResult = await engine.revertOutOfScope(root);
    const verificationAfter = await engine.check(root);
    const revertedCount = revertResult.reverted.length;
    const skippedCount = revertResult.skippedNonScopeFiles.length;
    let message: string;
    if (verificationAfter.passed) {
      message = revertedCount > 0
        ? `Successfully self-healed ${revertedCount} out-of-scope file(s).`
        : `No blocking errors found. Contract is passing with ${verificationAfter.findings.length} warning(s).`;
    } else if (revertedCount === 0) {
      message = `No out-of-scope files were reverted. Preserved ${skippedCount} in-scope file(s); ${verificationAfter.errorCount} non-scope error(s) require targeted code adjustment.`;
    } else {
      message = `Reverted ${revertedCount} out-of-scope file(s). Preserved ${skippedCount} in-scope file(s); ${verificationAfter.errorCount} error(s) remain requiring targeted code adjustment.`;
    }
    return toolResult({
      healed: verificationAfter.passed,
      revertedFiles: revertResult.reverted,
      skippedNonScopeFiles: revertResult.skippedNonScopeFiles,
      message,
      remainingViolations: verificationAfter.findings.length,
      findings: verificationAfter.findings
    });
  }
  throw new Error("Unknown Intent Contract tool: " + name);
}

function toolResult(value: Record<string, unknown>): unknown {
  return {
    content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
    structuredContent: value,
    isError: false
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
