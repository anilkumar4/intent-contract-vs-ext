import picomatch from "picomatch";
import type { Contract, RawPolicyDocument } from "../schema";
import type { ArchitectureConfig, ArchitectureLayer, DependenciesPolicy, ExceptionsPolicy, ForbiddenEdge, HighRiskPack } from "../../detectors/types";
import { uniqueStrings } from "./types";

export function patternsOverlapForBypass(upstreamPattern: string, downstreamPattern: string): boolean {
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

export function mergeArchitecture(docs: RawPolicyDocument[]): ArchitectureConfig | undefined {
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

export function mergeDependencies(docs: RawPolicyDocument[]): DependenciesPolicy | undefined {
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

export function mergeHighRisk(upstreamDocs: RawPolicyDocument[], taskDoc: RawPolicyDocument): Contract["high_risk"] {
  const allDocs = [...upstreamDocs, taskDoc];
  const configs = allDocs.map((doc) => doc.high_risk).filter((hr): hr is NonNullable<typeof hr> => Boolean(hr));
  if (configs.length === 0) return undefined;

  const packs = uniqueStrings(configs.flatMap((cfg) => cfg.packs ?? [])) as HighRiskPack[];
  const include = uniqueStrings(configs.flatMap((cfg) => cfg.include ?? []));
  // Upstream excludes apply globally; task excludes cannot weaken upstream includes (already validated).
  const exclude = uniqueStrings(configs.flatMap((cfg) => cfg.exclude ?? []));
  const secrets = configs.some((cfg) => cfg.secrets === true);
  return {
    ...(packs.length > 0 ? { packs } : {}),
    include,
    exclude,
    ...(secrets ? { secrets: true } : {})
  };
}

export function mergeExceptions(docs: RawPolicyDocument[]): ExceptionsPolicy | undefined {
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
