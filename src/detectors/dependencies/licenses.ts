import fs from "node:fs/promises";
import path from "node:path";
import type { Contract, Finding, FileChange } from "../types";
import { makeFinding } from "../finding";
import { changedLine } from "../diffEvidence";
import { extractDependencies } from "./manifests";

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
