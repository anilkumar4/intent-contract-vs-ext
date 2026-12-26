import path from "node:path";
import type { Contract, Finding, FileChange } from "../types";
import { makeFinding } from "../finding";
import { changedLine, diffEvidence } from "../diffEvidence";
import {
  changePaths,
  correspondingManifest,
  defaultLifecycleScripts,
  extractDependencies,
  isLockfile,
  isManifest
} from "./manifests";

export { detectDeniedLicenses, isSpdxExpressionDenied } from "./licenses";
export { isLockfile } from "./manifests";

export function detectDependencies(changes: FileChange[], contract: Contract): Finding[] {
  const policy = contract.dependencies;
  const forbidAll = contract.forbid.includes("new_dependencies") && (!policy?.mode || policy.mode === "forbid_all_changes");
  const hasPolicy = Boolean(policy && (policy.mode || policy.banned_packages?.length || policy.forbid_script_changes?.length || policy.allowed_packages?.length));
  if (!forbidAll && !hasPolicy) return [];

  const bannedSet = new Set((policy?.banned_packages ?? []).map((p) => p.toLowerCase()));
  const allowedSet = new Set((policy?.allowed_packages ?? []).map((p) => p.toLowerCase()));
  const watchedScripts = new Set([...defaultLifecycleScripts, ...(policy?.forbid_script_changes ?? [])].map((s) => s.toLowerCase()));
  const findings: Finding[] = [];
  const changedManifests = changes.filter((change) => changePaths(change).some(isManifest));

  for (const change of changedManifests) {
    const beforePath = change.oldFile ?? change.file;
    const afterPath = change.newFile ?? change.file;
    const before = extractDependencies(beforePath, change.beforeContent ?? "", watchedScripts);
    const after = extractDependencies(afterPath, change.afterContent ?? "", watchedScripts);
    const updated = [...after.entries()]
      .filter(([name, version]) => !before.has(name) || before.get(name) !== version)
      .sort(([left], [right]) => left.localeCompare(right));
    for (const [name, version] of updated) {
      const oldVersion = before.get(name);
      const isScript = name.endsWith(" script");
      const lowerName = name.toLowerCase();
      const dependencyChange = oldVersion === undefined ? `${name}=${version}` : `${name}: ${oldVersion} -> ${version}`;
      const evidence = `${dependencyChange}\n${diffEvidence(change, name)}`;
      const line = changedLine(change, name);

      if (isScript) {
        const scriptKey = name.slice(0, -" script".length).toLowerCase();
        if (forbidAll || policy?.forbid_script_changes?.some((s) => s.toLowerCase() === scriptKey) || defaultLifecycleScripts.includes(scriptKey)) {
          findings.push(makeFinding(
            "dependencies", afterPath, "script_changed", evidence, "error",
            oldVersion === undefined ? `Package ${scriptKey} script added` : `Package ${scriptKey} script modified`,
            line,
            "Revert the protected package.json script change unless explicitly approved.",
            name
          ));
        }
        continue;
      }

      if (bannedSet.has(lowerName)) {
        findings.push(makeFinding(
          "dependencies", afterPath, "banned_dependency", evidence, "error",
          `Banned dependency detected: ${name}`,
          line,
          `Remove "${name}" because it is explicitly banned by repository policy.`,
          `banned:${name}`
        ));
        continue;
      }

      if (policy?.mode === "allowlist") {
        if (!allowedSet.has(lowerName)) {
          findings.push(makeFinding(
            "dependencies", afterPath, "dependency_not_allowlisted", evidence, "error",
            `Dependency "${name}" is not in dependencies.allowed_packages`,
            line,
            `Revert "${name}" or add it to dependencies.allowed_packages after architect approval.`,
            name
          ));
        }
        continue;
      }

      if (forbidAll) {
        findings.push(makeFinding(
          "dependencies", afterPath, "dependency_changed", evidence, "error",
          oldVersion === undefined ? `New dependency added: ${name}` : `Dependency version changed: ${name}`,
          line,
          "Revert the dependency change unless it is required and explicitly approved; implement the requested behavior using the current dependency set.",
          name
        ));
      }
    }
  }

  if (forbidAll || policy?.mode === "allowlist" || policy?.mode === "policy") {
    for (const change of changes) {
      for (const lockfile of changePaths(change).filter(isLockfile)) {
        const manifest = correspondingManifest(lockfile);
        const paired = manifest !== undefined && changedManifests.some((candidate) => changePaths(candidate).includes(manifest));
        const severity = paired ? "warning" : "error";
        const evidence = `${paired ? `lockfile changed with ${manifest}` : `lockfile changed without ${manifest ?? "a matching manifest"}`}\n${diffEvidence(change)}`;
        findings.push(makeFinding(
          "dependencies", lockfile, "lockfile_changed", evidence, severity,
          paired
            ? `Lockfile changed: ${path.posix.basename(lockfile)}`
            : `Lockfile changed without a matching manifest change: ${path.posix.basename(lockfile)}`,
          changedLine(change),
          paired
            ? "Review the lockfile updates and keep them aligned with the approved manifest change; revert unrelated package churn."
            : "Revert the lockfile change or update the matching manifest only when a dependency change is explicitly approved.",
          lockfile
        ));
      }
    }
  }

  return findings;
}
