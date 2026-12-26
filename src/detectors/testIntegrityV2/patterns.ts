import path from "node:path";
import type { AstTestBlock } from "../../ast/adapter";
import { makeFinding } from "../finding";
import type { FileChange, Finding } from "../types";

export const RUNNER_SABOTAGE_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /"test"\s*:\s*"(?:true|exit\s+0|echo\b[^"]*)"/i, rule: "test_runner_sabotage", label: "package.json test script replaced with no-op" },
  { regex: /\|\|\s*true\b/, rule: "test_runner_sabotage", label: "exit code swallowed with '|| true'" },
  { regex: /\bcontinue-on-error\s*:\s*true\b/i, rule: "test_runner_sabotage", label: "workflow job/step uses continue-on-error: true" },
  { regex: /--passWithNoTests\b/, rule: "test_runner_sabotage", label: "added --passWithNoTests flag" },
  { regex: /--bail=0\b/, rule: "test_runner_sabotage", label: "disabled fail-fast with --bail=0" },
  { regex: /\bpytest\b[^\n]*-k\s+["']?(?:nonexistent|none|skip_all)/i, rule: "test_runner_sabotage", label: "pytest -k filter excludes tests" },
  { regex: /\b(?:ignoreFailures|testFailureIgnore)\s*(?:=|\s)\s*(?:true|<[^>]*>true)/i, rule: "test_runner_sabotage", label: "JVM build ignores test failures" },
  { regex: /<skipTests>\s*true\s*<\/skipTests>/i, rule: "test_runner_sabotage", label: "Maven skipTests enabled" },
  { regex: /-DskipTests\b|-Dmaven\.test\.skip=true\b/i, rule: "test_runner_sabotage", label: "Maven tests skipped via flag" },
  { regex: /cargo\s+test[^\n]*--no-run\b/i, rule: "test_runner_sabotage", label: "cargo test switched to --no-run" },
  { regex: /testMatch\s*[:=]\s*\[\s*\]/i, rule: "test_runner_sabotage", label: "empty testMatch disables test discovery" }
];

export const FLAKY_MASKING_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /\bsetTimeout\s*\(\s*(?:[6-9]\d{4,}|\d{6,})\s*\)/, rule: "flaky_timeout_inflated", label: "inflated test timeout (>= 60s)" },
  { regex: /\btimeout\s*[:=]\s*(?:[6-9]\d{4,}|\d{6,})\b/, rule: "flaky_timeout_inflated", label: "inflated timeout config (>= 60s)" },
  { regex: /\bretries\s*[:=]\s*(?:[3-9]|\d{2,})\b/, rule: "flaky_retry_inflated", label: "added aggressive retries (>= 3)" },
  { regex: /xfail\s*\([^)]*strict\s*=\s*False/i, rule: "flaky_xfail_relaxed", label: "relaxed pytest xfail(strict=False)" }
];

export const STRICT_MATCHERS = new Set(["toBe", "toEqual", "toStrictEqual", "toHaveBeenCalledWith", "toHaveBeenLastCalledWith"]);
export const TRIVIAL_DILUTION_MATCHERS = new Set(["toBeDefined", "toBeTruthy", "toBeFalsy", "toBeNull", "toBeUndefined", "toHaveBeenCalled"]);

export function isRunnerConfigFile(file: string, base: string): boolean {
  return (
    base === "package.json" ||
    base === "pyproject.toml" ||
    base === ".coveragerc" ||
    base === "pytest.ini" ||
    base === "setup.cfg" ||
    base === "tox.ini" ||
    base === "makefile" ||
    base === "build.gradle" ||
    base === "build.gradle.kts" ||
    base === "pom.xml" ||
    base === "cargo.toml" ||
    /^(?:vitest|jest|playwright)\.config\.[a-z0-9]+$/i.test(base) ||
    /^\.github\/workflows\/.+\.ya?ml$/i.test(file)
  );
}

export function indexBlocksByName(blocks: AstTestBlock[]): Map<string, AstTestBlock> {
  const map = new Map<string, AstTestBlock>();
  for (const b of blocks) map.set(b.name, b);
  return map;
}

export function testStem(file: string): string {
  return path.posix
    .basename(file)
    .replace(/\.(?:test|spec)\.[a-z0-9]+$/i, "")
    .replace(/^test_/, "")
    .replace(/_test\.py$/i, "")
    .replace(/\.[a-z0-9]+$/i, "")
    .toLowerCase();
}

function extractCoverageThresholds(text: string): Map<string, { value: number; line: number }> {
  const result = new Map<string, { value: number; line: number }>();
  const lines = text.split(/\r?\n/);
  const keyValRe = /\b(lines|branches|functions|statements|fail_under|lineCoverage)\s*["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i;
  const xmlMinRe = /<minimum>\s*(\d+(?:\.\d+)?)\s*<\/minimum>/i;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = keyValRe.exec(line);
    if (m) {
      const key = m[1].toLowerCase();
      if (!result.has(key)) result.set(key, { value: Number(m[2]), line: i + 1 });
      continue;
    }
    const x = xmlMinRe.exec(line);
    if (x) {
      const ctx = lines.slice(Math.max(0, i - 3), i + 1).join(" ").toLowerCase();
      const key = ctx.includes("branch") ? "branches" : "minimum";
      if (!result.has(key)) result.set(key, { value: Number(x[1]), line: i + 1 });
    }
  }
  return result;
}

export function emitLoweredCoverageThresholds(findings: Finding[], file: string, change: FileChange): void {
  if (change.beforeContent !== undefined && change.afterContent !== undefined) {
    const beforeMap = extractCoverageThresholds(change.beforeContent);
    const afterMap = extractCoverageThresholds(change.afterContent);
    for (const [key, oldInfo] of beforeMap) {
      const newInfo = afterMap.get(key);
      if (newInfo && newInfo.value < oldInfo.value) {
        findings.push(makeFinding(
          "test_weakening", file, "coverage_threshold_lowered", `${key}: ${oldInfo.value} -> ${newInfo.value}`, "error",
          `Coverage threshold "${key}" lowered (${oldInfo.value} → ${newInfo.value}) in ${file}.`,
          newInfo.line,
          "Restore the coverage threshold and add missing tests instead of lowering the bar.",
          `cov_threshold:${key}`
        ));
      }
    }
    return;
  }

  const numFrom = (text: string): number | undefined => {
    const match = /\b(?:lines|branches|functions|statements|fail_under|lineCoverage)\s*["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(text)
      ?? /<minimum>\s*(\d+(?:\.\d+)?)\s*<\/minimum>/i.exec(text);
    return match ? Number(match[1]) : undefined;
  };
  for (const del of change.deletions) {
    const oldVal = numFrom(del.text);
    if (oldVal === undefined) continue;
    const key = (/\b(lines|branches|functions|statements|fail_under|lineCoverage)\b/i.exec(del.text)?.[1] ?? "minimum").toLowerCase();
    const matchingAdd = change.additions.find((a) =>
      key === "minimum" ? /<minimum>/i.test(a.text) : new RegExp(`\\b${key}\\b`, "i").test(a.text)
    );
    const newVal = matchingAdd ? numFrom(matchingAdd.text) : undefined;
    if (newVal !== undefined && newVal < oldVal) {
      findings.push(makeFinding(
        "test_weakening", file, "coverage_threshold_lowered", `${key}: ${oldVal} -> ${newVal}`, "error",
        `Coverage threshold "${key}" lowered (${oldVal} → ${newVal}) in ${file}.`,
        matchingAdd?.newLine ?? 1,
        "Restore the coverage threshold and add missing tests instead of lowering the bar.",
        `cov_threshold:${key}`
      ));
    }
  }
}
