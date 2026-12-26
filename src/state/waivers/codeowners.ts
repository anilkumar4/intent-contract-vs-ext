import fs from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import { type CodeownerRule, isMissing } from "./types";

export async function readCodeownersEntries(root: string): Promise<CodeownerRule[]> {
  for (const rel of [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"]) {
    try {
      const raw = await fs.readFile(path.join(root, rel), "utf8");
      const rules: CodeownerRule[] = [];
      for (const line of raw.split(/\r?\n/)) {
        const cleaned = line.replace(/#.*$/, "").trim();
        if (!cleaned) continue;
        const parts = cleaned.split(/\s+/);
        if (parts.length < 2) continue;
        const pattern = parts[0];
        const owners = new Set<string>();
        for (const token of parts.slice(1)) {
          const normalized = token.trim().toLowerCase();
          if (normalized.startsWith("@") || normalized.includes("@")) {
            owners.add(normalized);
            owners.add(normalized.replace(/^@/, ""));
          }
        }
        if (owners.size > 0) {
          rules.push({ pattern, owners });
        }
      }
      return rules;
    } catch (error) {
      if (isMissing(error)) continue;
      throw error;
    }
  }
  return [];
}

export function matchCodeownersForFile(rules: CodeownerRule[], filePath?: string): Set<string> {
  if (!filePath || rules.length === 0) return new Set();
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  let matched = new Set<string>();
  // GitHub CODEOWNERS uses last-matching-pattern-wins semantics.
  for (const rule of rules) {
    if (matchesCodeownerPattern(normalized, rule.pattern)) {
      matched = rule.owners;
    }
  }
  return matched;
}

function matchesCodeownerPattern(file: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().replace(/\\/g, "/");
  if (!pattern) return false;
  if (pattern === "*") return true;
  const anchored = pattern.startsWith("/");
  const stripped = anchored ? pattern.slice(1) : pattern;
  if (stripped.endsWith("/")) {
    const dir = stripped.replace(/\/+$/, "");
    const glob = anchored ? `${dir}/**` : `**/${dir}/**`;
    return picomatch.isMatch(file, glob, { dot: true }) || file.startsWith(`${dir}/`);
  }
  if (anchored || stripped.includes("/")) {
    return picomatch.isMatch(file, stripped, { dot: true })
      || picomatch.isMatch(file, `${stripped}/**`, { dot: true });
  }
  return picomatch.isMatch(file, `**/${stripped}`, { dot: true })
    || picomatch.isMatch(file, stripped, { dot: true });
}

export async function readCodeowners(root: string): Promise<Set<string>> {
  const rules = await readCodeownersEntries(root);
  const owners = new Set<string>();
  for (const rule of rules) {
    for (const owner of rule.owners) owners.add(owner);
  }
  return owners;
}
