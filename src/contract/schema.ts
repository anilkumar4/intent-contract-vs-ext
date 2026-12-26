import { z } from "zod/v3";

export const FORBID_RULES = [
  "new_dependencies",
  "test_weakening",
  "high_risk_files",
  "architecture_drift",
  "api_breaking_changes",
  "destructive_migrations"
] as const;

export type ForbidRule = typeof FORBID_RULES[number];

export const HIGH_RISK_PACKS = [
  "ci_cd",
  "secrets",
  "iac",
  "containers",
  "migrations",
  "api_schemas",
  "agent_configs"
] as const;

export type HighRiskPack = typeof HIGH_RISK_PACKS[number];

export const architectureLayerSchema = z.object({
  name: z.string().trim().min(1),
  globs: z.array(z.string().trim().min(1)).min(1),
  can_depend_on: z.array(z.string().trim().min(1)).default([])
}).strict();

export const forbiddenEdgeSchema = z.object({
  from: z.string().trim().min(1),
  to: z.string().trim().min(1),
  transitive: z.boolean().optional(),
  reason: z.string().trim().min(1).optional()
}).strict();

export const architectureRulesSchema = z.object({
  no_cycles: z.boolean().optional(),
  public_api_only: z.object({
    enabled: z.boolean().default(true),
    entry_files: z.array(z.string().trim().min(1)).default(["index.ts", "index.js", "__init__.py"])
  }).strict().optional(),
  max_fan_out: z.number().int().positive().optional()
}).strict();

export const architectureConfigSchema = z.object({
  mode: z.enum(["layered", "diagram", "hybrid"]).optional(),
  diagram: z.string().trim().min(1).optional(),
  node_mappings: z.record(z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)).optional(),
  default_policy: z.enum(["deny_unlisted_edges", "allow_unless_forbidden"]).default("deny_unlisted_edges"),
  layers: z.array(architectureLayerSchema).optional(),
  forbid_edges: z.array(forbiddenEdgeSchema).optional(),
  rules: architectureRulesSchema.optional(),
  debt_baseline: z.string().trim().min(1).optional()
}).strict();

export const dependenciesPolicySchema = z.object({
  mode: z.enum(["forbid_all_changes", "allowlist", "policy"]).optional(),
  allowed_packages: z.array(z.string().trim().min(1)).optional(),
  banned_packages: z.array(z.string().trim().min(1)).optional(),
  denied_licenses: z.array(z.string().trim().min(1)).optional(),
  forbid_script_changes: z.array(z.string().trim().min(1)).optional()
}).strict();

export const exceptionsPolicySchema = z.object({
  waivable_rules: z.array(z.string().trim().min(1)).optional(),
  non_waivable_rules: z.array(z.string().trim().min(1)).optional(),
  require_ticket_pattern: z.string().trim().min(1).optional(),
  require_approver_codeowners: z.boolean().optional(),
  allow_emergency_override: z.boolean().optional(),
  require_ttl: z.boolean().optional(),
  max_waiver_ttl_hours: z.number().int().positive().optional()
}).strict();

export const contractSchema = z.object({
  schema_version: z.union([z.literal(1), z.literal(2)]).optional(),
  tier: z.enum(["policy", "qa", "task"]).optional(),
  name: z.string().trim().min(1),
  intent: z.string().trim().min(1).optional(),
  scope: z.object({
    modify: z.array(z.string().trim().min(1)).min(1).optional(),
    max_modify: z.array(z.string().trim().min(1)).min(1).optional(),
    read_only: z.array(z.string().trim().min(1)).default([]),
    modify_symbols: z.array(z.string().trim().min(1)).default([]),
    read_only_symbols: z.array(z.string().trim().min(1)).optional()
  }).strict(),
  architecture: architectureConfigSchema.optional(),
  dependencies: dependenciesPolicySchema.optional(),
  high_risk: z.object({
    packs: z.array(z.enum(HIGH_RISK_PACKS)).optional(),
    include: z.array(z.string().trim().min(1)).default([]),
    exclude: z.array(z.string().trim().min(1)).default([])
  }).strict().optional(),
  exceptions: exceptionsPolicySchema.optional(),
  forbid: z.array(z.enum(FORBID_RULES)).default([]),
  ignore: z.array(z.string().trim().min(1)).optional(),
  severity_overrides: z.record(z.string().trim().min(1), z.enum(["error", "warning"])).optional(),
  require_tests_for_changes: z.boolean().optional(),
  requirements: z.array(z.string().trim().min(1)).optional(),
  allow_exceptions: z.boolean().default(false)
}).strict().superRefine((contract, context) => {
  const isPolicyOrQa = contract.tier === "policy" || contract.tier === "qa";
  if (!isPolicyOrQa) {
    if (!contract.intent || contract.intent.trim().length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["intent"],
        message: "intent is required for task contracts"
      });
    }
    if (!contract.scope.modify || contract.scope.modify.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope", "modify"],
        message: "scope.modify must contain at least one pattern for task contracts"
      });
    } else if (!contract.scope.modify.some((pattern) => !pattern.startsWith("!"))) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scope", "modify"],
        message: "scope.modify must contain at least one positive (non-'!') pattern"
      });
    }
  }
  if (contract.forbid.includes("architecture_drift")) {
    const arch = contract.architecture;
    const mode = arch?.mode ?? (arch?.diagram ? (arch?.layers?.length ? "hybrid" : "diagram") : "layered");
    const hasDiagram = Boolean(arch?.diagram);
    const hasLayers = Boolean(arch?.layers && arch.layers.length > 0);
    const hasForbidEdges = Boolean(arch?.forbid_edges && arch.forbid_edges.length > 0);
    const hasRules = Boolean(arch?.rules?.no_cycles || arch?.rules?.public_api_only?.enabled || arch?.rules?.max_fan_out);
    if (!arch) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["architecture"],
        message: "architecture is required when forbid includes architecture_drift"
      });
    } else if (mode === "diagram" && !hasDiagram) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["architecture", "diagram"],
        message: "architecture.diagram is required when architecture mode is diagram"
      });
    } else if (mode === "layered" && !hasLayers && !hasForbidEdges && !hasRules) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["architecture", "layers"],
        message: "architecture.layers, forbid_edges, or rules is required in layered mode"
      });
    } else if (mode === "hybrid" && (!hasDiagram || !hasLayers)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["architecture"],
        message: "architecture.diagram and architecture.layers are both required in hybrid mode (use 'diagram' or 'layered' otherwise)"
      });
    }
  }
  if (contract.exceptions?.require_ticket_pattern) {
    const pattern = contract.exceptions.require_ticket_pattern;
    if (!isSafeRegexPattern(pattern)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["exceptions", "require_ticket_pattern"],
        message: "require_ticket_pattern is rejected because it is too long or contains nested quantifiers (ReDoS risk)"
      });
    } else {
      try {
        new RegExp(pattern);
      } catch {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["exceptions", "require_ticket_pattern"],
          message: "require_ticket_pattern must be a valid regular expression"
        });
      }
    }
  }
});

export function isSafeRegexPattern(pattern: string): boolean {
  if (pattern.length > 256) return false;
  // Reject classic catastrophic-backtracking nested quantifiers such as (a+)+, (a*)*, (\w+)+, ([^/]+)*
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) return false;
  return true;
}

export type Contract = z.infer<typeof contractSchema> & {
  intent: string;
  scope: {
    modify: string[];
    max_modify?: string[];
    read_only: string[];
    modify_symbols: string[];
    read_only_symbols?: string[];
  };
  _guards?: import("../detectors/types").PolicyGuards;
};

export type RawPolicyDocument = z.infer<typeof contractSchema>;

export const policyDocumentSchema = contractSchema;

export function normalizeTaskContract(raw: RawPolicyDocument): Contract {
  return {
    ...raw,
    intent: raw.intent ?? `Policy tier (${raw.tier ?? "policy"}): ${raw.name}`,
    scope: {
      modify: raw.scope.modify ?? ["**/*"],
      ...(raw.scope.max_modify ? { max_modify: [...raw.scope.max_modify] } : {}),
      read_only: raw.scope.read_only ?? [],
      modify_symbols: raw.scope.modify_symbols ?? [],
      ...(raw.scope.read_only_symbols ? { read_only_symbols: raw.scope.read_only_symbols } : {})
    }
  };
}
