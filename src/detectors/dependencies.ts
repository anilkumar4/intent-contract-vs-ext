import fs from "node:fs/promises";
import path from "node:path";
import type { Contract, Finding, FileChange } from "./types";
import { makeFinding } from "./finding";
import { changedLine, diffEvidence } from "./diffEvidence";

const dependencySections = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides", "resolutions"];
const defaultLifecycleScripts = ["preinstall", "install", "postinstall", "preuninstall", "postuninstall"];
const lockfiles = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb", "bun.lock",
  "poetry.lock", "Pipfile.lock", "Cargo.lock", "go.sum", "Gemfile.lock", "gradle.lockfile", "packages.lock.json"
]);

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

/**
 * Evaluates a simple SPDX license expression offline (`OR`, `AND`, parentheses).
 * Returns true if the expression is denied under `deniedSet`.
 */
export function isSpdxExpressionDenied(expression: string, deniedSet: Set<string>): boolean {
  const cleaned = expression.trim().replace(/^\((.*)\)$/, "$1").trim();
  if (!cleaned) return false;
  const tokens = cleaned.match(/\(|\)|\bAND\b|\bOR\b|[^\s()]+/gi) ?? [];
  let pos = 0;
  const parseOr = (): boolean => {
    let left = parseAnd();
    while (tokens[pos]?.toUpperCase() === "OR") {
      pos += 1;
      const right = parseAnd();
      // OR is only denied if ALL alternatives are denied.
      left = left && right;
    }
    return left;
  };
  const parseAnd = (): boolean => {
    let left = parsePrimary();
    while (tokens[pos]?.toUpperCase() === "AND") {
      pos += 1;
      const right = parsePrimary();
      // AND is denied if ANY required license is denied.
      left = left || right;
    }
    return left;
  };
  const parsePrimary = (): boolean => {
    const tok = tokens[pos];
    if (!tok) return false;
    if (tok === "(") {
      pos += 1;
      const val = parseOr();
      if (tokens[pos] === ")") pos += 1;
      return val;
    }
    pos += 1;
    return deniedSet.has(tok.toUpperCase());
  };
  return parseOr();
}

async function resolveInstalledPackageManifest(root: string, manifestFile: string, pkg: string): Promise<string | undefined> {
  const pkgDir = path.posix.dirname(manifestFile);
  const candidates = [
    path.join(root, pkgDir, "node_modules", pkg, "package.json"),
    path.join(root, "node_modules", pkg, "package.json")
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  // Inspect pnpm virtual store layout (`node_modules/.pnpm/<pkg>@*/node_modules/<pkg>/package.json`).
  const pnpmDir = path.join(root, "node_modules", ".pnpm");
  const safePrefix = `${pkg.replace(/\//g, "+")}@`;
  try {
    const entries = await fs.readdir(pnpmDir);
    for (const entry of entries) {
      if (!entry.startsWith(safePrefix)) continue;
      const candidate = path.join(pnpmDir, entry, "node_modules", pkg, "package.json");
      try {
        await fs.access(candidate);
        return candidate;
      } catch {
        continue;
      }
    }
  } catch {
    // No .pnpm directory present.
  }
  return undefined;
}

/**
 * Offline license check inspecting workspace/root node_modules and pnpm virtual store
 * with SPDX expression evaluation.
 */
export async function detectDeniedLicenses(root: string, changes: FileChange[], contract: Contract): Promise<Finding[]> {
  const denied = contract.dependencies?.denied_licenses ?? [];
  if (denied.length === 0) return [];
  const deniedSet = new Set(denied.map((l) => l.toUpperCase()));
  const findings: Finding[] = [];

  for (const change of changes) {
    const afterPath = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (path.posix.basename(afterPath) !== "package.json" || !change.afterContent) continue;
    const before = extractDependencies(afterPath, change.beforeContent ?? "", new Set());
    const after = extractDependencies(afterPath, change.afterContent, new Set());
    for (const [pkg] of after) {
      if (pkg.endsWith(" script") || before.has(pkg)) continue;
      const manifestPath = await resolveInstalledPackageManifest(root, afterPath, pkg);
      if (!manifestPath) continue;
      try {
        const pkgJson = JSON.parse(await fs.readFile(manifestPath, "utf8")) as { license?: string | { type?: string } };
        const license = typeof pkgJson.license === "string"
          ? pkgJson.license
          : typeof pkgJson.license?.type === "string"
            ? pkgJson.license.type
            : undefined;
        if (license && isSpdxExpressionDenied(license, deniedSet)) {
          findings.push(makeFinding(
            "dependencies", afterPath, "denied_license", `${pkg} (${license})`, "error",
            `Denied license "${license}" detected for dependency "${pkg}".`,
            changedLine(change, pkg),
            `Replace "${pkg}" with a dependency using an approved license.`,
            `license:${pkg}`
          ));
        }
      } catch {
        // Offline / unreadable manifest — skip cleanly without network calls.
      }
    }
  }
  return findings;
}

export function isLockfile(file: string): boolean {
  return lockfiles.has(path.posix.basename(file.replace(/\\/g, "/")));
}

function changePaths(change: FileChange): string[] {
  return [...new Set([change.oldFile, change.newFile, change.file].filter((value): value is string => Boolean(value)).map((value) => value.replace(/\\/g, "/")))];
}

function isManifest(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  const name = path.posix.basename(normalized);
  return name === "package.json" || name === "pyproject.toml" || name === "Pipfile" ||
    name === "go.mod" || name === "Cargo.toml" || /^requirements.*\.txt$/i.test(name) ||
    name === "pom.xml" || name === "build.gradle" || name === "build.gradle.kts" ||
    name === "libs.versions.toml" || name.endsWith(".csproj") || name === "Gemfile";
}

function correspondingManifest(lockfile: string): string | undefined {
  const normalized = lockfile.replace(/\\/g, "/");
  const directory = path.posix.dirname(normalized);
  const name = path.posix.basename(normalized);
  const manifestName = name === "package-lock.json" || name === "npm-shrinkwrap.json" || name === "pnpm-lock.yaml" || name.startsWith("yarn.lock") || name.startsWith("bun.lock")
    ? "package.json"
    : name === "poetry.lock" || name === "Pipfile.lock"
      ? (name === "Pipfile.lock" ? "Pipfile" : "pyproject.toml")
      : name === "Cargo.lock"
        ? "Cargo.toml"
        : name === "go.sum"
          ? "go.mod"
          : name === "Gemfile.lock"
            ? "Gemfile"
            : name === "gradle.lockfile"
              ? "build.gradle.kts"
              : undefined;
  return manifestName ? path.posix.join(directory, manifestName) : undefined;
}

function extractDependencies(file: string, content: string, watchedScripts: Set<string> = new Set(defaultLifecycleScripts)): Map<string, string> {
  const name = path.posix.basename(file.replace(/\\/g, "/"));
  if (!content) return new Map();
  if (name === "package.json") return parsePackageJson(content, watchedScripts);
  if (/^requirements.*\.txt$/i.test(name)) return parseRequirements(content);
  if (name === "go.mod") return parseGoMod(content);
  if (name === "Cargo.toml") return parseCargoToml(content);
  if (name === "Pipfile") return parsePipfile(content);
  if (name === "pyproject.toml") return parsePyproject(content);
  if (name === "pom.xml") return parsePomXml(content);
  if (name === "build.gradle" || name === "build.gradle.kts") return parseGradle(content);
  if (name === "libs.versions.toml") return parseGradleVersionCatalog(content);
  if (name.endsWith(".csproj")) return parseCsProj(content);
  if (name === "Gemfile") return parseGemfile(content);
  return new Map();
}

function parsePackageJson(content: string, watchedScripts: Set<string>): Map<string, string> {
  const result = new Map<string, string>();
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "object" || parsed === null) return result;
    const root = parsed as Record<string, unknown>;
    for (const section of dependencySections) {
      const values = root[section];
      if (typeof values !== "object" || values === null || Array.isArray(values)) continue;
      for (const [packageName, version] of Object.entries(values)) {
        result.set(packageName, stringifyVersion(version));
      }
    }
    const scripts = root.scripts;
    if (typeof scripts === "object" && scripts !== null && !Array.isArray(scripts)) {
      for (const [key, val] of Object.entries(scripts)) {
        if (watchedScripts.has(key.toLowerCase())) {
          result.set(`${key} script`, stringifyVersion(val));
        }
      }
    }
  } catch {
    return result;
  }
  return result;
}

function parseRequirements(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    if (!line) continue;
    const eggName = /#egg=([A-Za-z0-9_.-]+)/.exec(line)?.[1];
    if (eggName) {
      result.set(eggName, line);
      continue;
    }
    if (line.startsWith("-") || line.startsWith("http://") || line.startsWith("https://")) continue;
    const match = /^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(.*)$/.exec(line);
    if (match) result.set(match[1], match[2].replace(/^@\s*/, "").trim());
  }
  return result;
}

function parseGoMod(content: string): Map<string, string> {
  const result = new Map<string, string>();
  let inRequireBlock = false;
  let inReplaceBlock = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (/^require\s*\($/.test(line)) {
      inRequireBlock = true;
      continue;
    }
    if (inRequireBlock && line === ")") {
      inRequireBlock = false;
      continue;
    }
    if (/^replace\s*\($/.test(line)) {
      inReplaceBlock = true;
      continue;
    }
    if (inReplaceBlock && line === ")") {
      inReplaceBlock = false;
      continue;
    }
    const match = inRequireBlock
      ? /^([^\s]+)\s+([^\s]+)$/.exec(line)
      : /^require\s+([^\s]+)\s+([^\s]+)$/.exec(line);
    if (match) {
      result.set(match[1], match[2]);
      continue;
    }
    const repMatch = inReplaceBlock
      ? /^([^\s]+)(?:\s+[^\s]+)?\s*=>\s*(.+)$/.exec(line)
      : /^replace\s+([^\s]+)(?:\s+[^\s]+)?\s*=>\s*(.+)$/.exec(line);
    if (repMatch) {
      result.set(`replace directive: ${repMatch[1]}`, repMatch[2]);
    }
  }
  return result;
}

function parsePomXml(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const properties = new Map<string, string>();
  const propsBlock = /<properties>([\s\S]*?)<\/properties>/.exec(content)?.[1] ?? "";
  for (const pm of propsBlock.matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]+?)\s*<\/\1>/g)) {
    properties.set(pm[1], pm[2]);
  }
  const managed = new Map<string, string>();
  const dmBlock = /<dependencyManagement>([\s\S]*?)<\/dependencyManagement>/.exec(content)?.[1] ?? "";
  const resolveProp = (val: string): string => val.replace(/\$\{([^}]+)\}/g, (_, k: string) => properties.get(k) ?? `\${${k}}`);
  for (const match of dmBlock.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const group = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(match[1])?.[1] ?? "";
    const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(match[1])?.[1] ?? "";
    const version = resolveProp(/<version>\s*([^<\s]+)\s*<\/version>/.exec(match[1])?.[1] ?? "*");
    if (group || artifact) {
      managed.set(`${group}:${artifact}`, version);
      result.set(`managed:${group}:${artifact}`, version);
    }
  }
  const stripped = content.replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, "");
  for (const match of stripped.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const block = match[1];
    const group = /<groupId>\s*([^<\s]+)\s*<\/groupId>/.exec(block)?.[1] ?? "";
    const artifact = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/.exec(block)?.[1] ?? "";
    const rawVersion = /<version>\s*([^<\s]+)\s*<\/version>/.exec(block)?.[1];
    const version = rawVersion ? resolveProp(rawVersion) : (managed.get(`${group}:${artifact}`) ?? "*");
    if (group || artifact) {
      result.set(`${group}:${artifact}`, version);
    }
  }
  return result;
}

function parseGradle(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const depRegex = /\b(?:implementation|api|testImplementation|compileOnly|runtimeOnly|classpath|ksp|kapt)\s*(?:\(|\s)\s*["']([^"':]+):([^"':]+)(?::([^"':]+))?["']/g;
  for (const match of content.matchAll(depRegex)) {
    const group = match[1];
    const artifact = match[2];
    const version = match[3] ?? "*";
    result.set(`${group}:${artifact}`, version);
  }
  return result;
}

function parseGradleVersionCatalog(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const versions = new Map<string, string>();
  let section = "";
  for (const rawLine of content.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(rawLine);
    if (header) {
      section = header[1].trim();
      continue;
    }
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (section === "versions") {
      const vm = /^([A-Za-z0-9_.-]+)\s*=\s*["']([^"']+)["']/.exec(line);
      if (vm) versions.set(vm[1], vm[2]);
    } else if (section === "libraries") {
      const moduleMatch = /\bmodule\s*=\s*["']([^"']+)["']/.exec(line) ?? /=\s*["']([^"':]+:[^"':]+):([^"']+)["']/.exec(line);
      if (!moduleMatch) continue;
      const versionRef = /\bversion\.ref\s*=\s*["']([^"']+)["']/.exec(line)?.[1];
      const versionLit = /\bversion\s*=\s*["']([^"']+)["']/.exec(line)?.[1] ?? moduleMatch[2];
      result.set(moduleMatch[1], (versionRef ? versions.get(versionRef) : undefined) ?? versionLit ?? "*");
    }
  }
  return result;
}

function parseCsProj(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const pkgRegex = /<PackageReference\s+[^>]*Include=["']([^"']+)["'][^>]*(?:Version=["']([^"']+)["'])?/gi;
  for (const match of content.matchAll(pkgRegex)) {
    const name = match[1];
    const version = match[2] ?? "*";
    result.set(name, version);
  }
  return result;
}

function parseGemfile(content: string): Map<string, string> {
  const result = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const match = /^gem\s+["']([^"']+)["'](?:\s*,\s*["']([^"']+)["'])?/.exec(line);
    if (match) {
      result.set(match[1], match[2] ?? "*");
    }
  }
  return result;
}

function parseCargoToml(content: string): Map<string, string> {
  const result = new Map<string, string>();
  let inDependencies = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(rawLine);
    if (section) {
      inDependencies = /(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)$/.test(section[1]);
      continue;
    }
    if (!inDependencies) continue;
    const entry = /^\s*(["']?[^"'=\s]+["']?)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(rawLine);
    if (!entry) continue;
    const packageName = entry[1].replace(/["']/g, "");
    const packageValue = entry[2];
    const packageNameField = /\bpackage\s*=\s*["']([^"']+)["']/.exec(packageValue)?.[1];
    const version = /\bversion\s*=\s*["']([^"']+)["']/.exec(packageValue)?.[1] ?? unquote(packageValue);
    result.set(packageNameField ?? packageName, version);
  }
  return result;
}

function parsePipfile(content: string): Map<string, string> {
  const result = new Map<string, string>();
  let inPackages = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(rawLine);
    if (section) {
      inPackages = section[1] === "packages" || section[1] === "dev-packages";
      continue;
    }
    if (!inPackages) continue;
    const entry = /^\s*(["']?[^"'=\s]+["']?)\s*=\s*(.+?)\s*(?:#.*)?$/.exec(rawLine);
    if (entry) result.set(entry[1].replace(/["']/g, ""), unquote(entry[2]));
  }
  return result;
}

function parsePyproject(content: string): Map<string, string> {
  const result = new Map<string, string>();
  let section = "";
  let readingDependencyArray = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(rawLine);
    if (header) {
      section = header[1];
      readingDependencyArray = false;
      continue;
    }
    const line = rawLine.replace(/\s+#.*$/, "").trim();
    const isPoetryDependencySection = section === "tool.poetry.dependencies" ||
      section === "tool.poetry.dev-dependencies" ||
      /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(section);
    const isProjectDependencySection = section === "project" || section === "project.optional-dependencies" || section.startsWith("project.optional-dependencies.");
    const isBuildRequirementSection = section === "build-system";
    if (isPoetryDependencySection) {
      const entry = /^(["']?[^"'=\s]+["']?)\s*=\s*(.+)$/.exec(line);
      if (entry && entry[1].replace(/["']/g, "").toLowerCase() !== "python") {
        result.set(entry[1].replace(/["']/g, ""), unquote(entry[2]));
      }
      continue;
    }
    let openedArray = false;
    if (isProjectDependencySection && (/^dependencies\s*=\s*\[/.test(line) || /^optional-dependencies\s*=\s*\[/.test(line))) {
      readingDependencyArray = true;
      openedArray = true;
    } else if (section === "project.optional-dependencies" && /^[A-Za-z0-9_.-]+\s*=\s*\[/.test(line)) {
      readingDependencyArray = true;
      openedArray = true;
    } else if (isBuildRequirementSection && /^requires\s*=\s*\[/.test(line)) {
      readingDependencyArray = true;
      openedArray = true;
    }
    if (readingDependencyArray) {
      const slice = openedArray ? line.slice(line.indexOf("[") + 1) : line;
      for (const match of slice.matchAll(/["']([^"']+)["']/g)) {
        const dependency = /^([A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(.*)$/.exec(match[1]);
        if (dependency) result.set(dependency[1], dependency[2].trim());
      }
      if (slice.includes("]")) readingDependencyArray = false;
    }
  }
  return result;
}

function stringifyVersion(value: unknown): string {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

function unquote(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "");
}
