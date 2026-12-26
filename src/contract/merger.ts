import picomatch from "picomatch";
import type { Contract, RawPolicyDocument } from "./schema";
import { normalizeTaskContract } from "./schema";
import type { ArchitectureConfig, ArchitectureLayer, DependenciesPolicy, ExceptionsPolicy, ForbiddenEdge, HighRiskPack, PolicyGuards } from "../detectors/types";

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

const HIGH_RISK_PACK_PROBES: Record<HighRiskPack, string[]> = {
  ci_cd: [".github/workflows/ci.yml", "CODEOWNERS", ".gitlab-ci.yml"],
  secrets: [".env", ".env.production", "certs/server.key", "secrets/api.json"],
  iac: ["infra/main.tf", "k8s/deploy.yaml", "helm/Chart.yaml"],
  containers: ["Dockerfile", "docker-compose.yml"],
  migrations: ["db/migrations/001_init.sql", "schema.prisma"],
  api_schemas: ["openapi.yaml", "schema.graphql", "api.proto"],
  agent_configs: [".mcp.json", "CLAUDE.md", "AGENTS.md", ".cursor/rules/intent-contract.mdc"]
};

const BROAD_WILDCARDS = new Set(["**", "**/*", "*", "./**", "./**/*"]);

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

export function mergePolicyStack(stack: PolicyStack): MergedPolicyResult {
  const warnings: string[] = [];
  const violations: string[] = [];
  const upstreamDocs = [stack.tier1?.document, stack.tier2?.document].filter(
    (doc): doc is RawPolicyDocument => Boolean(doc)
  );
  const taskDoc = stack.tier3.document;
  const activeTiers: Array<"policy" | "qa" | "task"> = [
    ...(stack.tier1 ? ["policy" as const] : []),
    ...(stack.tier2 ? ["qa" as const] : []),
    "task"
  ];

  // Validate monotonic constraints: downstream tiers can only tighten, never loosen.
  const upstreamReadOnly = uniqueStrings(upstreamDocs.flatMap((doc) => doc.scope.read_only ?? []));
  const upstreamReadOnlySymbols = uniqueStrings(upstreamDocs.flatMap((doc) => doc.scope.read_only_symbols ?? []));
  const upstreamForbid = uniqueStrings(upstreamDocs.flatMap((doc) => doc.forbid ?? []));
  const upstreamNonWaivable = uniqueStrings(
    upstreamDocs.flatMap((doc) => doc.exceptions?.non_waivable_rules ?? [])
  );
  const upstreamIgnore = uniqueStrings(upstreamDocs.flatMap((doc) => doc.ignore ?? []));
  const upstreamIgnoreSet = new Set(upstreamIgnore);
  const upstreamHighRiskInclude = uniqueStrings(upstreamDocs.flatMap((doc) => doc.high_risk?.include ?? []));
  const upstreamHighRiskPacks = uniqueStrings(upstreamDocs.flatMap((doc) => doc.high_risk?.packs ?? [])) as HighRiskPack[];
  const upstreamMaxModifyLists = upstreamDocs
    .map((doc) => doc.scope.max_modify ?? [])
    .filter((list) => list.length > 0);
  const upstreamMaxModify = upstreamMaxModifyLists.length > 0
    ? upstreamMaxModifyLists[upstreamMaxModifyLists.length - 1]
    : undefined;
  const upstreamAllowedWarnings = uniqueStrings(
    upstreamDocs.flatMap((doc) =>
      Object.entries(doc.severity_overrides ?? {})
        .filter(([, sev]) => sev === "warning")
        .map(([rule]) => rule)
    )
  );
  const upstreamAllowedWarningsSet = new Set(upstreamAllowedWarnings);
  const taskIgnore = taskDoc.ignore ?? [];

  for (const doc of upstreamDocs) {
    // Task cannot downgrade upstream error severities to warning.
    for (const [rule, upstreamSeverity] of Object.entries(doc.severity_overrides ?? {})) {
      const taskSeverity = taskDoc.severity_overrides?.[rule];
      if (upstreamSeverity === "error" && taskSeverity === "warning") {
        violations.push(`severity_overrides.${rule}: task contract cannot downgrade upstream "error" to "warning".`);
      }
    }
    // Task cannot re-allow rules marked non-waivable upstream.
    for (const rule of upstreamNonWaivable) {
      if (taskDoc.exceptions?.waivable_rules?.includes(rule)) {
        violations.push(`exceptions.waivable_rules: task contract cannot make non-waivable rule "${rule}" waivable.`);
      }
    }
    // Task cannot re-enable emergency override when disabled upstream.
    if (doc.exceptions?.allow_emergency_override === false && taskDoc.exceptions?.allow_emergency_override === true) {
      violations.push("exceptions.allow_emergency_override: task contract cannot enable emergency override disabled by upstream policy.");
    }
    // Task cannot weaken deny_unlisted_edges to allow_unless_forbidden.
    if (
      doc.architecture?.default_policy === "deny_unlisted_edges" &&
      taskDoc.architecture?.default_policy === "allow_unless_forbidden"
    ) {
      violations.push("architecture.default_policy: task contract cannot weaken \"deny_unlisted_edges\" to \"allow_unless_forbidden\".");
    }
    // Task cannot override an upstream debt_baseline with a different file.
    if (
      doc.architecture?.debt_baseline &&
      taskDoc.architecture?.debt_baseline &&
      doc.architecture.debt_baseline !== taskDoc.architecture.debt_baseline
    ) {
      violations.push(`architecture.debt_baseline: task contract cannot replace upstream baseline "${doc.architecture.debt_baseline}".`);
    }
    // Task cannot widen an upstream layer's allowed dependencies.
    for (const taskLayer of taskDoc.architecture?.layers ?? []) {
      const upstreamLayer = doc.architecture?.layers?.find((l) => l.name === taskLayer.name);
      if (!upstreamLayer) continue;
      const upstreamAllowed = new Set(upstreamLayer.can_depend_on);
      const widened = taskLayer.can_depend_on.filter((dep) => !upstreamAllowed.has(dep));
      if (widened.length > 0) {
        violations.push(
          `architecture.layers[${taskLayer.name}].can_depend_on: task contract cannot add [${widened.join(", ")}] beyond upstream policy.`
        );
      }
    }
    // Task cannot exclude upstream high_risk.include patterns or upstream pack probes.
    for (const excludePattern of taskDoc.high_risk?.exclude ?? []) {
      const conflictsInclude = (doc.high_risk?.include ?? []).some((inc) =>
        patternsOverlapForBypass(inc, excludePattern)
      );
      const conflictsPack = (doc.high_risk?.packs ?? []).some((pack) =>
        HIGH_RISK_PACK_PROBES[pack].some((probe) => picomatch.isMatch(probe, excludePattern, { dot: true }))
      );
      if (conflictsInclude || conflictsPack || BROAD_WILDCARDS.has(excludePattern.trim())) {
        violations.push(`high_risk.exclude: pattern "${excludePattern}" attempts to weaken upstream high_risk policy.`);
      }
    }
    // Task cannot ignore upstream read_only paths (or catch-all globs when upstream tiers exist).
    for (const ignorePattern of taskIgnore) {
      if (upstreamIgnoreSet.has(ignorePattern)) continue;
      const conflictsRo = upstreamReadOnly.some((ro) => patternsOverlapForBypass(ro, ignorePattern));
      const conflictsImplicit = ignorePattern === ".intent" || ignorePattern.startsWith(".intent/");
      if (conflictsRo || conflictsImplicit || BROAD_WILDCARDS.has(ignorePattern.trim())) {
        violations.push(`ignore: task contract cannot ignore upstream read_only path pattern "${ignorePattern}".`);
      }
    }
    // Task cannot remove upstream read_only path by requesting it in scope.modify unless it's a warning (read_only still wins).
    for (const modPattern of taskDoc.scope.modify ?? []) {
      if (modPattern.startsWith("!")) continue;
      const directConflict = upstreamReadOnly.find((ro) => !ro.startsWith("!") && ro === modPattern);
      if (directConflict) {
        warnings.push(`scope.modify entry "${modPattern}" overlaps upstream read_only "${directConflict}"; read_only remains enforced.`);
      }
    }
  }

  // Task cannot downgrade built-in default-error rules to warning when upstream tiers exist (unless upstream explicitly allowed warning).
  if (upstreamDocs.length > 0) {
    for (const [rule, taskSeverity] of Object.entries(taskDoc.severity_overrides ?? {})) {
      if (taskSeverity === "warning" && DEFAULT_ERROR_RULES.has(rule) && !upstreamAllowedWarningsSet.has(rule)) {
        violations.push(`severity_overrides.${rule}: task contract cannot downgrade built-in error rule "${rule}" to "warning".`);
      }
    }
  }

  // Task cannot flip upstream allow_exceptions: false -> true when ANY upstream tier sets allow_exceptions: false.
  if (upstreamDocs.some((doc) => doc.allow_exceptions === false) && taskDoc.allow_exceptions) {
    violations.push("allow_exceptions: task contract cannot enable exceptions when an upstream policy explicitly sets allow_exceptions: false.");
  }

  // If upstream defines non_waivable_rules, empty task list does not clear them.
  if (taskDoc.exceptions?.non_waivable_rules?.length === 0 && upstreamNonWaivable.length > 0) {
    warnings.push("Task contract specified empty non_waivable_rules; upstream non_waivable_rules remain enforced.");
  }

  if (violations.length > 0) {
    throw new PolicyMergeError(violations);
  }

  const allDocs = [...upstreamDocs, taskDoc];
  const mergedReadOnly = uniqueStrings([...upstreamReadOnly, ...(taskDoc.scope.read_only ?? [])]);
  const mergedReadOnlySymbols = uniqueStrings([...upstreamReadOnlySymbols, ...(taskDoc.scope.read_only_symbols ?? [])]);
  const mergedForbid = uniqueStrings([...upstreamForbid, ...(taskDoc.forbid ?? [])]) as Contract["forbid"];
  const mergedModify = taskDoc.scope.modify ?? ["**/*"];
  const mergedMaxModify = upstreamMaxModify ?? taskDoc.scope.max_modify;

  // Narrow modify_symbols via intersection when multiple tiers define explicit non-empty allowlists.
  const modifySymbolLists = allDocs
    .map((doc) => doc.scope.modify_symbols ?? [])
    .filter((list) => list.length > 0);
  let mergedModifySymbols: string[] = [];
  if (modifySymbolLists.length === 1) {
    mergedModifySymbols = uniqueStrings(modifySymbolLists[0]);
  } else if (modifySymbolLists.length > 1) {
    mergedModifySymbols = modifySymbolLists.reduce((acc, current) => {
      const currentSet = new Set(current);
      return acc.filter((sym) => currentSet.has(sym));
    });
    if (mergedModifySymbols.length === 0) {
      warnings.push("Intersecting modify_symbols across policy tiers produced an empty set.");
    }
  }

  const mergedArchitecture = mergeArchitecture(allDocs);
  const mergedDependencies = mergeDependencies(allDocs);
  const mergedHighRisk = mergeHighRisk(upstreamDocs, taskDoc);
  const mergedExceptions = mergeExceptions(allDocs);

  // Merge severity_overrides monotonically ("error" always wins over "warning").
  const mergedSeverityOverrides: Record<string, "error" | "warning"> = {};
  for (const doc of allDocs) {
    for (const [key, value] of Object.entries(doc.severity_overrides ?? {})) {
      if (mergedSeverityOverrides[key] === "error" || value === "error") {
        mergedSeverityOverrides[key] = "error";
      } else {
        mergedSeverityOverrides[key] = value;
      }
    }
  }

  // Merge ignore lists: only upstream ignores are always applied; task ignores cannot mask upstream read_only (already checked).
  const mergedIgnore = uniqueStrings(allDocs.flatMap((doc) => doc.ignore ?? []));
  const mergedRequireTests = allDocs.some((doc) => doc.require_tests_for_changes === true);
  const mergedRequirements = uniqueStrings(allDocs.flatMap((doc) => doc.requirements ?? []));

  // allow_exceptions: all tiers that explicitly define exceptions policy or upstream policy must allow it.
  const mergedAllowExceptions = upstreamDocs.length === 0
    ? Boolean(taskDoc.allow_exceptions)
    : upstreamDocs.every((doc) => doc.allow_exceptions) && Boolean(taskDoc.allow_exceptions);

  const guards: PolicyGuards | undefined = upstreamDocs.length > 0
    ? {
      upstreamReadOnly,
      ...(upstreamMaxModify ? { upstreamMaxModify: [...upstreamMaxModify] } : {}),
      upstreamHighRiskInclude,
      upstreamHighRiskPacks,
      upstreamIgnore,
      upstreamNonWaivableRules: upstreamNonWaivable,
      upstreamAllowedWarnings
    }
    : undefined;

  const base = normalizeTaskContract(taskDoc);
  const contract: Contract = {
    ...base,
    schema_version: upstreamDocs.length > 0 ? 2 : taskDoc.schema_version,
    scope: {
      modify: mergedModify,
      ...(mergedMaxModify ? { max_modify: [...mergedMaxModify] } : {}),
      read_only: mergedReadOnly,
      modify_symbols: mergedModifySymbols,
      ...(mergedReadOnlySymbols.length > 0 ? { read_only_symbols: mergedReadOnlySymbols } : {})
    },
    ...(mergedArchitecture ? { architecture: mergedArchitecture } : {}),
    ...(mergedDependencies ? { dependencies: mergedDependencies } : {}),
    ...(mergedHighRisk ? { high_risk: mergedHighRisk } : {}),
    ...(mergedExceptions ? { exceptions: mergedExceptions } : {}),
    forbid: mergedForbid,
    ...(mergedIgnore.length > 0 ? { ignore: mergedIgnore } : {}),
    ...(Object.keys(mergedSeverityOverrides).length > 0 ? { severity_overrides: mergedSeverityOverrides } : {}),
    ...(mergedRequireTests ? { require_tests_for_changes: true } : {}),
    ...(mergedRequirements.length > 0 ? { requirements: mergedRequirements } : {}),
    allow_exceptions: mergedAllowExceptions,
    ...(guards ? { _guards: guards } : {})
  };

  return { contract, activeTiers, warnings };
}

function patternsOverlapForBypass(upstreamPattern: string, downstreamPattern: string): boolean {
  const up = upstreamPattern.replace(/\\/g, "/").trim();
  const down = downstreamPattern.replace(/\\/g, "/").trim();
  if (!up || !down || up.startsWith("!") || down.startsWith("!")) return false;
  if (up === down) return true;
  if (picomatch.isMatch(up, down, { dot: true }) || picomatch.isMatch(down, up, { dot: true })) {
    return true;
  }
  const upPrefix = staticGlobPrefix(up);
  const downPrefix = staticGlobPrefix(down);
  if (upPrefix && downPrefix && (isPathPrefix(upPrefix, downPrefix) || isPathPrefix(downPrefix, upPrefix))) {
    return true;
  }
  return false;
}

function isPathPrefix(parent: string, child: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

function staticGlobPrefix(pattern: string): string {
  const match = pattern.search(/[*?[{]/);
  const raw = match === -1 ? pattern : pattern.slice(0, match);
  return raw.replace(/\/+$/, "");
}

function mergeArchitecture(docs: RawPolicyDocument[]): ArchitectureConfig | undefined {
  const configs = docs
    .map((doc) => doc.architecture)
    .filter((arch): arch is NonNullable<RawPolicyDocument["architecture"]> => Boolean(arch));
  if (configs.length === 0) return undefined;

  const hasDenyUnlisted = configs.some((cfg) => cfg.default_policy === "deny_unlisted_edges");
  const defaultPolicy: ArchitectureConfig["default_policy"] = hasDenyUnlisted
    ? "deny_unlisted_edges"
    : "allow_unless_forbidden";

  // Upstream diagram/debt_baseline take precedence; layers merge additively across all tiers.
  const diagram = configs.find((cfg) => cfg.diagram)?.diagram;
  const debtBaseline = configs.find((cfg) => cfg.debt_baseline)?.debt_baseline;

  const mergedLayerMap = new Map<string, ArchitectureLayer>();
  for (const cfg of configs) {
    for (const layer of cfg.layers ?? []) {
      const existing = mergedLayerMap.get(layer.name);
      if (!existing) {
        mergedLayerMap.set(layer.name, {
          name: layer.name,
          globs: [...layer.globs],
          can_depend_on: [...layer.can_depend_on]
        });
      } else {
        // Keep upstream allowed dependencies strictly; merge additional globs conservatively.
        existing.globs = uniqueStrings([...existing.globs, ...layer.globs]);
      }
    }
  }
  const layers = mergedLayerMap.size > 0 ? [...mergedLayerMap.values()] : undefined;

  const nodeMappings: Record<string, string[]> = {};
  for (const cfg of configs) {
    for (const [key, globs] of Object.entries(cfg.node_mappings ?? {})) {
      nodeMappings[key] = uniqueStrings([...(nodeMappings[key] ?? []), ...globs]);
    }
  }

  const forbidEdges: ForbiddenEdge[] = [];
  const seenEdges = new Set<string>();
  for (const cfg of configs) {
    for (const edge of cfg.forbid_edges ?? []) {
      const key = `${edge.from}->${edge.to}:${Boolean(edge.transitive)}`;
      if (!seenEdges.has(key)) {
        seenEdges.add(key);
        forbidEdges.push({ ...edge });
      }
    }
  }

  const noCycles = configs.some((cfg) => cfg.rules?.no_cycles === true);
  const publicApiConfigs = configs.map((cfg) => cfg.rules?.public_api_only).filter((p): p is NonNullable<typeof p> => Boolean(p));
  const publicApiEnabled = publicApiConfigs.some((p) => p.enabled);
  const entryFiles = uniqueStrings(publicApiConfigs.flatMap((p) => p.entry_files ?? []));
  const fanOutValues = configs
    .map((cfg) => cfg.rules?.max_fan_out)
    .filter((value): value is number => typeof value === "number" && value > 0);
  const maxFanOut = fanOutValues.length > 0 ? Math.min(...fanOutValues) : undefined;

  const mode: ArchitectureConfig["mode"] = diagram && layers?.length
    ? "hybrid"
    : diagram
      ? "diagram"
      : layers?.length
        ? "layered"
        : configs.find((cfg) => cfg.mode)?.mode ?? "layered";

  const rules = (noCycles || publicApiEnabled || maxFanOut !== undefined)
    ? {
      ...(noCycles ? { no_cycles: true } : {}),
      ...(publicApiEnabled ? { public_api_only: { enabled: true, entry_files: entryFiles.length ? entryFiles : ["index.ts", "index.js", "__init__.py"] } } : {}),
      ...(maxFanOut !== undefined ? { max_fan_out: maxFanOut } : {})
    }
    : undefined;

  return {
    mode,
    ...(diagram ? { diagram } : {}),
    ...(Object.keys(nodeMappings).length > 0 ? { node_mappings: nodeMappings } : {}),
    default_policy: defaultPolicy,
    ...(layers ? { layers: layers.map((l) => ({ ...l, globs: [...l.globs], can_depend_on: [...l.can_depend_on] })) } : {}),
    ...(forbidEdges.length > 0 ? { forbid_edges: forbidEdges } : {}),
    ...(rules ? { rules } : {}),
    ...(debtBaseline ? { debt_baseline: debtBaseline } : {})
  };
}

function mergeDependencies(docs: RawPolicyDocument[]): DependenciesPolicy | undefined {
  const configs = docs
    .map((doc) => doc.dependencies)
    .filter((dep): dep is NonNullable<RawPolicyDocument["dependencies"]> => Boolean(dep));
  if (configs.length === 0) return undefined;

  const modePriority: Record<string, number> = {
    forbid_all_changes: 3,
    allowlist: 2,
    policy: 1
  };
  let mode: DependenciesPolicy["mode"];
  for (const cfg of configs) {
    if (!cfg.mode) continue;
    if (!mode || (modePriority[cfg.mode] ?? 0) > (modePriority[mode] ?? 0)) {
      mode = cfg.mode;
    }
  }

  const allowlists = configs
    .map((cfg) => cfg.allowed_packages)
    .filter((list): list is string[] => Array.isArray(list));
  let allowedPackages: string[] | undefined;
  if (allowlists.length === 1) {
    allowedPackages = uniqueStrings(allowlists[0]);
  } else if (allowlists.length > 1) {
    allowedPackages = allowlists.reduce((acc, next) => {
      const set = new Set(next);
      return acc.filter((pkg) => set.has(pkg));
    });
  }

  const bannedPackages = uniqueStrings(configs.flatMap((cfg) => cfg.banned_packages ?? []));
  const deniedLicenses = uniqueStrings(configs.flatMap((cfg) => cfg.denied_licenses ?? []));
  const forbidScriptChanges = uniqueStrings(configs.flatMap((cfg) => cfg.forbid_script_changes ?? []));

  return {
    ...(mode ? { mode } : {}),
    ...(allowedPackages !== undefined ? { allowed_packages: allowedPackages } : {}),
    ...(bannedPackages.length > 0 ? { banned_packages: bannedPackages } : {}),
    ...(deniedLicenses.length > 0 ? { denied_licenses: deniedLicenses } : {}),
    ...(forbidScriptChanges.length > 0 ? { forbid_script_changes: forbidScriptChanges } : {})
  };
}

function mergeHighRisk(upstreamDocs: RawPolicyDocument[], taskDoc: RawPolicyDocument): Contract["high_risk"] {
  const allDocs = [...upstreamDocs, taskDoc];
  const configs = allDocs.map((doc) => doc.high_risk).filter((hr): hr is NonNullable<typeof hr> => Boolean(hr));
  if (configs.length === 0) return undefined;

  const packs = uniqueStrings(configs.flatMap((cfg) => cfg.packs ?? [])) as HighRiskPack[];
  const include = uniqueStrings(configs.flatMap((cfg) => cfg.include ?? []));
  // Upstream excludes apply globally; task excludes cannot weaken upstream includes (already validated).
  const exclude = uniqueStrings(configs.flatMap((cfg) => cfg.exclude ?? []));
  return {
    ...(packs.length > 0 ? { packs } : {}),
    include,
    exclude
  };
}

function mergeExceptions(docs: RawPolicyDocument[]): ExceptionsPolicy | undefined {
  const configs = docs
    .map((doc) => doc.exceptions)
    .filter((ex): ex is NonNullable<RawPolicyDocument["exceptions"]> => Boolean(ex));
  if (configs.length === 0) return undefined;

  const nonWaivable = uniqueStrings(configs.flatMap((cfg) => cfg.non_waivable_rules ?? []));
  const nonWaivableSet = new Set(nonWaivable);

  // Intersection of waivable_rules across tiers that declare them, minus non_waivable_rules.
  const waivableLists = configs
    .map((cfg) => cfg.waivable_rules)
    .filter((list): list is string[] => Array.isArray(list));
  let waivableRules: string[] | undefined;
  if (waivableLists.length === 1) {
    waivableRules = uniqueStrings(waivableLists[0]).filter((rule) => !nonWaivableSet.has(rule));
  } else if (waivableLists.length > 1) {
    waivableRules = waivableLists
      .reduce((acc, next) => {
        const set = new Set(next);
        return acc.filter((rule) => set.has(rule));
      })
      .filter((rule) => !nonWaivableSet.has(rule));
  }

  // Upstream ticket pattern wins (strictest policy defined first).
  const ticketPattern = configs.find((cfg) => cfg.require_ticket_pattern)?.require_ticket_pattern;
  const requireCodeowners = configs.some((cfg) => cfg.require_approver_codeowners === true);
  const requireTtl = configs.some((cfg) => cfg.require_ttl === true);
  const maxTtlValues = configs
    .map((cfg) => cfg.max_waiver_ttl_hours)
    .filter((v): v is number => typeof v === "number" && v > 0);
  const maxWaiverTtlHours = maxTtlValues.length > 0 ? Math.min(...maxTtlValues) : undefined;
  const emergencyDisabled = configs.some((cfg) => cfg.allow_emergency_override === false);
  const emergencyEnabled = !emergencyDisabled && configs.some((cfg) => cfg.allow_emergency_override === true);

  return {
    ...(waivableRules !== undefined ? { waivable_rules: waivableRules } : {}),
    ...(nonWaivable.length > 0 ? { non_waivable_rules: nonWaivable } : {}),
    ...(ticketPattern ? { require_ticket_pattern: ticketPattern } : {}),
    ...(requireCodeowners ? { require_approver_codeowners: true } : {}),
    ...(requireTtl ? { require_ttl: true } : {}),
    ...(maxWaiverTtlHours !== undefined ? { max_waiver_ttl_hours: maxWaiverTtlHours } : {}),
    ...(emergencyDisabled ? { allow_emergency_override: false } : emergencyEnabled ? { allow_emergency_override: true } : {})
  };
}

function uniqueStrings(items: string[]): string[] {
  return [...new Set(items.filter(Boolean))];
}
