import { matchesPatterns } from "../detectors/scope";
import type { Contract } from "../contract/schema";

export interface ContractPreset {
  id: string;
  title: string;
  description: string;
  scope: {
    modify: string[];
    read_only: string[];
    modify_symbols: string[];
  };
  forbid: Contract["forbid"];
}

export const CONTRACT_PRESETS: ContractPreset[] = [
  {
    id: "bugfix-single-file",
    title: "Bugfix (Single File)",
    description: "Restrict edits to a single source file and forbid dependency/test weakening.",
    scope: { modify: ["src/target-file.ts"], read_only: [".github/workflows/**"], modify_symbols: [] },
    forbid: ["new_dependencies", "test_weakening", "high_risk_files"]
  },
  {
    id: "feature-slice",
    title: "Feature Slice (Code + Tests)",
    description: "Allow editing a feature directory and its corresponding tests.",
    scope: { modify: ["src/feature/**", "test/feature/**"], read_only: [".github/workflows/**"], modify_symbols: [] },
    forbid: ["new_dependencies", "test_weakening", "high_risk_files"]
  },
  {
    id: "strict-refactor",
    title: "Strict Refactor (Freeze Tests)",
    description: "Refactor source files while keeping tests completely read-only.",
    scope: { modify: ["src/**"], read_only: ["test/**", "tests/**", "__tests__/**"], modify_symbols: [] },
    forbid: ["new_dependencies", "test_weakening", "high_risk_files"]
  },
  {
    id: "docs-only",
    title: "Docs Only",
    description: "Permit Markdown and docs edits only; lock all code files.",
    scope: { modify: ["docs/**", "*.md"], read_only: ["src/**", "test/**"], modify_symbols: [] },
    forbid: ["new_dependencies", "high_risk_files"]
  },
  {
    id: "dependency-upgrade",
    title: "Dependency Upgrade",
    description: "Allow manifest and lockfile updates while guarding tests and CI.",
    scope: { modify: ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"], read_only: [".github/workflows/**"], modify_symbols: [] },
    forbid: ["test_weakening"]
  },
  {
    id: "security-hotfix",
    title: "Security Hotfix",
    description: "Tight surgical scope with full API, migration, dependency, and test guards.",
    scope: { modify: ["src/security/**"], read_only: [".github/workflows/**", "infra/**"], modify_symbols: [] },
    forbid: ["new_dependencies", "test_weakening", "high_risk_files", "api_breaking_changes", "destructive_migrations"]
  }
];

export interface ScopeImpactPreview {
  flippedToError: string[];
  flippedToWarning: string[];
  flippedToCompliant: string[];
}

export function suggestAutoScope(modifiedFiles: string[], openTabFiles: string[]): string[] {
  const candidates = new Set<string>();
  for (const file of [...modifiedFiles, ...openTabFiles]) {
    const normalized = file.replace(/\\/g, "/").trim();
    if (!normalized || normalized.startsWith(".intent/") || normalized.startsWith(".git/")) continue;
    candidates.add(normalized);
  }
  return [...candidates].sort();
}

export function calculateScopeImpact(
  modifiedFiles: string[],
  currentScope: { modify: string[]; read_only: string[] },
  proposedScope: { modify: string[]; read_only: string[] }
): ScopeImpactPreview {
  const classify = (file: string, scope: { modify: string[]; read_only: string[] }): "error" | "warning" | "ok" => {
    if (matchesPatterns(file, scope.read_only)) return "error";
    if (!matchesPatterns(file, scope.modify)) return "warning";
    return "ok";
  };

  const flippedToError: string[] = [];
  const flippedToWarning: string[] = [];
  const flippedToCompliant: string[] = [];
  for (const file of modifiedFiles) {
    const before = classify(file, currentScope);
    const after = classify(file, proposedScope);
    if (before === after) continue;
    if (after === "error") flippedToError.push(file);
    else if (after === "warning") flippedToWarning.push(file);
    else flippedToCompliant.push(file);
  }
  return {
    flippedToError: flippedToError.sort(),
    flippedToWarning: flippedToWarning.sort(),
    flippedToCompliant: flippedToCompliant.sort()
  };
}
