import type { ContractEngine } from "../core/engine";

export const resourceDefinitions = [
  { uri: "intent://active-contract", name: "Active Intent Contract", mimeType: "application/x-yaml", description: "Pinned YAML text of the active contract." },
  { uri: "intent://violations", name: "Active Contract Violations", mimeType: "application/json", description: "Current active findings from strict verification." }
];

export const promptDefinitions = [
  { name: "safe_refactor", description: "Guide an agent to refactor strictly inside the active contract boundary." },
  { name: "self_heal", description: "Guide an agent to revert out-of-scope edits and resolve remaining violations." }
];

export const toolDefinitions = [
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

export async function readResource(engine: ContractEngine, root: string, params: Record<string, unknown>): Promise<unknown> {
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

export function getPrompt(params: Record<string, unknown>): unknown {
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
