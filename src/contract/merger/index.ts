import picomatch from "picomatch";
import type { Contract, RawPolicyDocument } from "../schema";
import { normalizeTaskContract } from "../schema";
import type { HighRiskPack, PolicyGuards } from "../../detectors/types";
import { mergeArchitecture, mergeDependencies, mergeExceptions, mergeHighRisk, patternsOverlapForBypass } from "./sections";
import {
  BROAD_WILDCARDS,
  DEFAULT_ERROR_RULES,
  HIGH_RISK_PACK_PROBES,
  PolicyMergeError,
  type MergedPolicyResult,
  type PolicyStack,
  TIER1_POLICY_PATHS,
  TIER2_QA_PATHS,
  uniqueStrings
} from "./types";

export {
  DEFAULT_ERROR_RULES,
  type MergedPolicyResult,
  PolicyMergeError,
  type PolicyStack,
  TIER1_POLICY_PATHS,
  TIER2_QA_PATHS
};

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

  const mergedIgnore = uniqueStrings(allDocs.flatMap((doc) => doc.ignore ?? []));
  const mergedRequireTests = allDocs.some((doc) => doc.require_tests_for_changes === true);
  const mergedRequirements = uniqueStrings(allDocs.flatMap((doc) => doc.requirements ?? []));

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
