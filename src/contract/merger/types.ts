import type { Contract, RawPolicyDocument } from "../schema";
import type { HighRiskPack } from "../../detectors/types";

export const TIER1_POLICY_PATHS = [".intent/policy.yaml", ".intent/policy.yml"] as const;
export const TIER2_QA_PATHS = [".intent/qa.yaml", ".intent/qa.yml"] as const;

export const DEFAULT_ERROR_RULES = new Set<string>([
  "symbol_scope",
  "high_risk_files",
  "test_weakening",
  "tautological_tests",
  "api_contract",
  "migrations",
  "read_only",
  "outside_max_modify",
  "read_only_symbol",
  "symbol_not_allowed",
  "script_changed",
  "banned_dependency",
  "dependency_not_allowlisted",
  "dependency_changed",
  "denied_license",
  "architecture_cycle",
  "breaking_export_removed",
  "breaking_param_added",
  "breaking_member_removed",
  "openapi_endpoint_removed",
  "graphql_breaking_change",
  "proto_breaking_change",
  "proto_field_tag_changed",
  "assertion_free_test",
  "self_mocking",
  "mock_system_under_test",
  "conditional_assertion",
  "swallowed_assertion_exception",
  "unawaited_async_assertion"
]);

export const HIGH_RISK_PACK_PROBES: Record<HighRiskPack, string[]> = {
  ci_cd: [".github/workflows/ci.yml", "CODEOWNERS", ".gitlab-ci.yml"],
  secrets: [".env", ".env.production", "certs/server.key", "secrets/api.json"],
  iac: ["infra/main.tf", "k8s/deploy.yaml", "helm/Chart.yaml"],
  containers: ["Dockerfile", "docker-compose.yml"],
  migrations: ["db/migrations/001_init.sql", "schema.prisma"],
  api_schemas: ["openapi.yaml", "schema.graphql", "api.proto"],
  agent_configs: [".mcp.json", "CLAUDE.md", "AGENTS.md", ".cursor/rules/intent-contract.mdc"]
};

export const BROAD_WILDCARDS = new Set(["**", "**/*", "*", "./**", "./**/*"]);

export class PolicyMergeError extends Error {
  public readonly violations: string[];

  constructor(violations: string[]) {
    super(`Monotonic policy violation(s):\n- ${violations.join("\n- ")}`);
    this.name = "PolicyMergeError";
    this.violations = violations;
  }
}

export interface PolicyStack {
  tier1?: { path: string; document: RawPolicyDocument };
  tier2?: { path: string; document: RawPolicyDocument };
  tier3: { path: string; document: RawPolicyDocument };
}

export interface MergedPolicyResult {
  contract: Contract;
  activeTiers: Array<"policy" | "qa" | "task">;
  warnings: string[];
}

export function uniqueStrings(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}
