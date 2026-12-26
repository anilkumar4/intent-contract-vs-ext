import type { DiffHunk, FileChange } from "../types";
import type { Assertion, Language, Side } from "./types";

export function getHunks(change: FileChange): DiffHunk[] {
  if (change.hunks?.length) return change.hunks;
  if (change.additions.length === 0 && change.deletions.length === 0) return [];
  return [{
    oldStart: change.deletions[0]?.oldLine ?? 1,
    newStart: change.additions[0]?.newLine ?? 1,
    lines: [...change.deletions, ...change.additions].map((line) => ({
      ...line,
      kind: line.kind
    }))
  }];
}

export function changedEvidence(hunk: DiffHunk): string {
  const lines = hunk.lines.filter((line) => line.kind !== "context").slice(0, 8);
  return lines.length > 0 ? lines.map((line) => `${line.kind === "add" ? "+" : "-"} ${line.text}`).join("\n") : "Changed test content";
}

export function evidenceAt(hunk: DiffHunk, oldLine?: number, newLine?: number): string {
  const selected = hunk.lines.filter((line) =>
    (line.kind === "delete" && oldLine !== undefined && line.oldLine === oldLine) ||
    (line.kind === "add" && newLine !== undefined && line.newLine === newLine)
  );
  const lines = selected.length > 0 ? selected : hunk.lines.filter((line) => line.kind !== "context").slice(0, 4);
  return lines.map((line) => `${line.kind === "add" ? "+" : line.kind === "delete" ? "-" : " "} ${line.text}`).join("\n") || "Changed test content";
}

export function pairEvidence(hunk: DiffHunk, before: Assertion, after: Assertion): string {
  return evidenceAt(hunk, before.line, after.line);
}

export function changeEvidence(change: FileChange): string {
  return [...change.deletions.slice(0, 4).map((line) => `- ${line.text}`), ...change.additions.slice(0, 4).map((line) => `+ ${line.text}`)].join("\n") || `File status: ${change.status}`;
}

export function firstChangedLine(change: FileChange, side?: Side): number | undefined {
  if (side === "delete") return change.deletions[0]?.oldLine;
  if (side === "add") return change.additions[0]?.newLine;
  return change.additions[0]?.newLine ?? change.deletions[0]?.oldLine;
}

export function isTestFile(file: string, change?: FileChange): boolean {
  const normalized = normalizePath(file).toLowerCase();
  const basename = normalized.slice(normalized.lastIndexOf("/") + 1);
  const extension = /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts|py|go|java|kt|cs|rs)$/.test(normalized);
  if (!extension) return false;
  if (/(?:^|\/)(?:__tests__|tests?)(?:\/|$)/.test(normalized) ||
    /\.(?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/.test(basename) ||
    /^test_.+\.py$/.test(basename) ||
    /^.+_test\.py$/.test(basename) ||
    /_test\.go$/.test(basename) ||
    /(?:test.*|.*test.*)\.(?:java|kt|cs)$/i.test(basename) ||
    /(?:^|_)tests?\.rs$/.test(basename)) {
    return true;
  }
  if (normalized.endsWith(".rs") && change) {
    const sample = [
      change.afterContent ?? "",
      ...change.additions.map((l) => l.text),
      ...change.deletions.map((l) => l.text)
    ].join("\n");
    return /#\[\s*(?:cfg\s*\(\s*test\s*\)|(?:tokio::)?test|ignore)\b|\bassert_(?:eq|ne)!\s*\(/.test(sample);
  }
  return false;
}

export function isImplementationFile(file: string): boolean {
  const normalized = normalizePath(file).toLowerCase();
  if (!/\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts|py|go|java|kt|cs|rs)$/.test(normalized) || isTestFile(normalized)) return false;
  if (normalized.split("/").some((part) => ["test", "tests", "__tests__", "node_modules", "dist", "coverage"].includes(part))) return false;
  return true;
}

export function isRelatedImplementationChanged(
  testFile: string,
  testChange: FileChange,
  changedImplFiles: string[]
): boolean {
  if (changedImplFiles.length === 0) return false;
  const stem = testFile
    .split("/")
    .pop()
    ?.replace(/\.(?:test|spec)\.[a-z0-9]+$/i, "")
    .replace(/^test_/, "")
    .replace(/_test\.py$/i, "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase() ?? "";
  const testDirParts = new Set(
    testFile
      .toLowerCase()
      .split("/")
      .slice(0, -1)
      .filter((p) => p && !["test", "tests", "__tests__", "src", "spec"].includes(p))
  );
  const content = testChange.afterContent ?? "";
  const importTargets = [...content.matchAll(/(?:from\s+["']([^"']+)["']|require\s*\(\s*["']([^"']+)["']\)|from\s+([.\w]+)\s+import)/g)]
    .map((m) => (m[1] ?? m[2] ?? m[3] ?? "").toLowerCase())
    .filter(Boolean);

  return changedImplFiles.some((impl) => {
    const implLower = impl.toLowerCase();
    const implStem = implLower.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "") ?? "";
    if (stem && implStem === stem) return true;
    if (importTargets.some((spec) => spec.includes(implStem) || implLower.includes(spec.replace(/^\.+\//, "").replace(/\./g, "/")))) {
      return true;
    }
    const implDirs = implLower.split("/").slice(0, -1);
    return implDirs.some((dir) => testDirParts.has(dir));
  });
}

export function languageFor(file: string): Language | undefined {
  return file.toLowerCase().endsWith(".py") ? "python" : /\.(?:js|jsx|ts|tsx|mjs|cjs|mts|cts)$/i.test(file) ? "js" : undefined;
}

export function normalizePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}
