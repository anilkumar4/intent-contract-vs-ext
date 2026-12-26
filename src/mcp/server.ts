import readline from "node:readline";
import path from "node:path";
import packageManifest from "../../package.json";
import { findRepositoryRoot } from "../git/cli";
import { ContractEngine } from "../core/engine";
import { listCheckpoints, rollbackToCheckpoint, saveCheckpoint } from "../git/checkpoints";
import { analyzeTestImpact } from "../qa/testImpact";
import { checkPathAgainstActivePolicy, revertIntentSymbol } from "../runtime/contracts";
import { readSession } from "../state/session";

const engine = new ContractEngine();

const MCP_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26"];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export async function handleRpcMessage(message: string, root: string): Promise<string | undefined> {
  let request: JsonRpcRequest;
  try {
    request = JSON.parse(message) as JsonRpcRequest;
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, error: { code: -32600, message: "Invalid Request" } });
  }
  const isNotification = !Object.prototype.hasOwnProperty.call(request, "id");
  if (isNotification) return undefined;
  const id = request.id ?? null;
  try {
    let result: unknown;
    if (request.method === "initialize") {
      const requestedVersion = request.params?.protocolVersion;
      const protocolVersion = typeof requestedVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;
      result = {
        protocolVersion,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "intent-contract", version: packageManifest.version }
      };
    } else if (request.method === "ping") {
      result = {};
    } else if (request.method === "tools/list") {
      result = { tools: toolDefinitions };
    } else if (request.method === "resources/list") {
      result = { resources: resourceDefinitions };
    } else if (request.method === "resources/read") {
      result = await readResource(root, request.params ?? {});
    } else if (request.method === "prompts/list") {
      result = { prompts: promptDefinitions };
    } else if (request.method === "prompts/get") {
      result = getPrompt(request.params ?? {});
    } else if (request.method === "roots/list") {
      result = {
        roots: [{
          uri: `file://${root.replace(/\\/g, "/").replace(/^([A-Za-z]:)/, "/$1")}`,
          name: path.basename(root)
        }]
      };
    } else if (request.method === "tools/call") {
      try {
        result = await callTool(root, request.params ?? {});
      } catch (error) {
        result = {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true
        };
      }
    } else {
      return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + request.method } });
    }
    const response: JsonRpcResponse = { jsonrpc: "2.0", id, result };
    return JSON.stringify(response);
  } catch (error) {
    const response: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: error instanceof Error ? error.message : String(error) }
    };
    return JSON.stringify(response);
  }
}

export async function runMcpServer(workspacePath = process.cwd()): Promise<void> {
  const root = await findRepositoryRoot(workspacePath);
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of input) {
    if (!line.trim()) continue;
    const response = await handleRpcMessage(line, root);
    if (response) process.stdout.write(response + "\n");
  }
}

async function callTool(defaultRoot: string, params: Record<string, unknown>): Promise<unknown> {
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

export function workspaceArgument(argv: string[]): string {
  const index = argv.indexOf("--workspace");
  return index >= 0 && argv[index + 1] ? argv[index + 1] : process.cwd();
}

async function readResource(root: string, params: Record<string, unknown>): Promise<unknown> {
  const uri = params.uri;
  if (uri === "intent://active-contract") {
    const active = await engine.getActive(root);
    return { contents: [{ uri, mimeType: "application/x-yaml", text: active.yaml }] };
  }
  if (uri === "intent://violations") {
    const check = await engine.check(root);
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(check.findings, null, 2) }] };
  }
  throw new Error(`Unknown resource URI: ${String(uri)}`);
}

function getPrompt(params: Record<string, unknown>): unknown {
  const name = params.name;
  if (name === "safe_refactor") {
    return {
      description: "Refactor within the active Intent Contract boundary",
      messages: [{
        role: "user",
        content: { type: "text", text: "Call get_active_contract first, perform minimal edits inside scope.modify only, then call verify_intent_contract before completing." }
      }]
    };
  }
  if (name === "self_heal") {
    return {
      description: "Resolve active Intent Contract violations cleanly",
      messages: [{
        role: "user",
        content: { type: "text", text: "Call get_remediation_instructions, revert out-of-scope edits via self_heal_contract, fix any remaining in-scope errors, and re-verify." }
      }]
    };
  }
  throw new Error(`Unknown prompt: ${String(name)}`);
}

const resourceDefinitions = [
  { uri: "intent://active-contract", name: "Active Intent Contract", mimeType: "application/x-yaml", description: "Pinned YAML text of the active contract." },
  { uri: "intent://violations", name: "Active Contract Violations", mimeType: "application/json", description: "Current active findings from strict verification." }
];

const promptDefinitions = [
  { name: "safe_refactor", description: "Guide an agent to refactor strictly inside the active contract boundary." },
  { name: "self_heal", description: "Guide an agent to revert out-of-scope edits and resolve remaining violations." }
];

const toolDefinitions = [
  {
    name: "get_active_contract",
    description: "Return the active Intent Contract and its exact file, symbol, forbidden-rule, and architecture boundaries.",
    inputSchema: { type: "object", properties: { workspace: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "verify_intent_contract",
    description: "Check the active contract against the current working tree and return findings with remediation instructions.",
    inputSchema: { type: "object", properties: { workspace: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "revert_out_of_scope_files",
    description: "Restore files with active scope violations to the active contract baseline without changing the Git staging index.",
    inputSchema: {
      type: "object",
      properties: {
        files: { type: "array", items: { type: "string" }, description: "Optional repository-relative subset of scope-violating files." },
        dryRun: { type: "boolean", description: "When true, preview which files would be reverted without modifying disk." },
        workspace: { type: "string" }
      },
      additionalProperties: false
    }
  },
  {
    name: "start_intent_contract",
    description: "Start a named contract from .intent/ when the user has instructed you to do so.",
    inputSchema: { type: "object", properties: { name: { type: "string" }, workspace: { type: "string" } }, required: ["name"], additionalProperties: false }
  },
  {
    name: "get_remediation_instructions",
    description: "Retrieve actionable step-by-step remediation instructions for all active contract findings to guide code correction.",
    inputSchema: { type: "object", properties: { workspace: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "self_heal_contract",
    description: "Automatically revert only out-of-scope and read-only scope violations back to the contract baseline, preserving in-scope files that require targeted fixes (such as test weakening or architecture drift).",
    inputSchema: { type: "object", properties: { workspace: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "check_path",
    description: "Check whether a repository-relative path is allowed, read-only, high-risk, ignored, or outside scope.modify.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, workspace: { type: "string" } }, required: ["path"], additionalProperties: false }
  },
  {
    name: "audit_architecture",
    description: "Run a full-repository architecture audit against .intent/policy.yaml.",
    inputSchema: { type: "object", properties: { policyPath: { type: "string" }, workspace: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "restore_symbol",
    description: "Restore a single TypeScript/JavaScript AST symbol back to the active contract baseline.",
    inputSchema: {
      type: "object",
      properties: { file: { type: "string" }, selector: { type: ["string", "number"] }, workspace: { type: "string" } },
      required: ["file", "selector"],
      additionalProperties: false
    }
  },
  {
    name: "get_qa_impact",
    description: "Analyze production files changed without corresponding test updates.",
    inputSchema: { type: "object", properties: { workspace: { type: "string" } }, additionalProperties: false }
  },
  {
    name: "checkpoint",
    description: "Save, list, or roll back commit-backed Intent Contract checkpoints.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "save", "rollback"] },
        name: { type: "string" },
        workspace: { type: "string" }
      },
      additionalProperties: false
    }
  }
];

if (require.main === module && /mcp-server\.(?:js|ts|cjs)$/i.test(path.basename(process.argv[1] ?? ""))) {
  void runMcpServer(workspaceArgument(process.argv.slice(2))).catch((error: unknown) => {
    process.stderr.write("Intent Contract MCP server failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  });
}
