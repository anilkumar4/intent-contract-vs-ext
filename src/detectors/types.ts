export type DetectorId =
  | "scope"
  | "symbol_scope"
  | "dependencies"
  | "high_risk_files"
  | "test_weakening"
  | "tautological_tests"
  | "test_impact"
  | "architecture_drift"
  | "api_contract"
  | "migrations";
export type Severity = "error" | "warning";
export type ChangeStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U";

export interface Finding {
  id: string;
  legacyId?: string;
  evidenceHash?: string;
  detector: DetectorId;
  rule?: string;
  severity: Severity;
  file: string;
  line?: number;
  message: string;
  evidence: string;
  remediation?: string;
}

export interface ArchitectureLayer {
  name: string;
  globs: string[];
  can_depend_on: string[];
}

export interface ForbiddenEdge {
  from: string;
  to: string;
  transitive?: boolean;
  reason?: string;
}

export interface ArchitectureRules {
  no_cycles?: boolean;
  public_api_only?: {
    enabled: boolean;
    entry_files: string[];
  };
  max_fan_out?: number;
}

export interface ArchitectureConfig {
  mode?: "layered" | "diagram" | "hybrid";
  diagram?: string;
  node_mappings?: Record<string, string[]>;
  default_policy: "deny_unlisted_edges" | "allow_unless_forbidden";
  layers?: ArchitectureLayer[];
  forbid_edges?: ForbiddenEdge[];
  rules?: ArchitectureRules;
  debt_baseline?: string;
}

export interface DependenciesPolicy {
  mode?: "forbid_all_changes" | "allowlist" | "policy";
  allowed_packages?: string[];
  banned_packages?: string[];
  denied_licenses?: string[];
  forbid_script_changes?: string[];
}

export interface ExceptionsPolicy {
  waivable_rules?: string[];
  non_waivable_rules?: string[];
  require_ticket_pattern?: string;
  require_approver_codeowners?: boolean;
  allow_emergency_override?: boolean;
  require_ttl?: boolean;
  max_waiver_ttl_hours?: number;
}

export type HighRiskPack =
  | "ci_cd"
  | "secrets"
  | "iac"
  | "containers"
  | "migrations"
  | "api_schemas"
  | "agent_configs";

export interface PolicyGuards {
  upstreamReadOnly: string[];
  upstreamMaxModify?: string[];
  upstreamHighRiskInclude: string[];
  upstreamHighRiskPacks: HighRiskPack[];
  upstreamIgnore: string[];
  upstreamNonWaivableRules: string[];
  upstreamAllowedWarnings: string[];
}

export interface Contract {
  schema_version?: 1 | 2;
  tier?: "policy" | "qa" | "task";
  extends?: string[];
  name: string;
  intent: string;
  scope: {
    modify: string[];
    max_modify?: string[];
    read_only: string[];
    modify_symbols?: string[];
    read_only_symbols?: string[];
  };
  architecture?: ArchitectureConfig;
  dependencies?: DependenciesPolicy;
  high_risk?: {
    packs?: HighRiskPack[];
    include?: string[];
    exclude?: string[];
    secrets?: boolean;
  };
  exceptions?: ExceptionsPolicy;
  forbid: Array<
    | "new_dependencies"
    | "test_weakening"
    | "high_risk_files"
    | "architecture_drift"
    | "api_breaking_changes"
    | "destructive_migrations"
  >;
  ignore?: string[];
  severity_overrides?: Record<string, Severity>;
  require_tests_for_changes?: boolean;
  requirements?: string[];
  allow_exceptions: boolean;
  /** Runtime-only upstream policy metadata populated by mergePolicyStack(). */
  _guards?: PolicyGuards;
}

export interface DiffLine {
  kind: "add" | "delete";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunkLine {
  kind: "context" | "add" | "delete";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  oldStart: number;
  newStart: number;
  lines: DiffHunkLine[];
}

export interface FileChange {
  status: ChangeStatus;
  file: string;
  oldFile?: string;
  newFile?: string;
  additions: DiffLine[];
  deletions: DiffLine[];
  hunks?: DiffHunk[];
  binary: boolean;
  beforeContent?: string;
  afterContent?: string;
}

export interface ParsedDiff {
  changes: FileChange[];
}
