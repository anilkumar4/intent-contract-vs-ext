import fs from "node:fs/promises";
import type { FileChange, Finding } from "../detectors/types";
import { makeFinding } from "../detectors/finding";

export type MutantStatus = "killed" | "survived" | "timeout" | "no_coverage" | "ignored";

export interface NormalizedMutant {
  file: string;
  line: number;
  status: MutantStatus;
  mutator?: string;
}

export interface MutationReport {
  tool: "stryker" | "mutmut" | "pitest";
  mutants: NormalizedMutant[];
  killed: number;
  survived: number;
  noCoverage: number;
  timeout: number;
  killRatePct: number;
}

export interface MutationEvaluationResult {
  passed: boolean;
  overallKillRatePct: number;
  modifiedKillRatePct?: number;
  weakMutants: NormalizedMutant[];
  findings: Finding[];
}

export async function parseMutationReportFile(filePath: string): Promise<MutationReport> {
  const raw = await fs.readFile(filePath, "utf8");
  return parseMutationReportContent(raw);
}

export function parseMutationReportContent(raw: string): MutationReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid mutation report JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid mutation report: expected a JSON object.");
  }
  const obj = parsed as Record<string, unknown>;

  if (obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)) {
    return parseStryker(obj);
  }
  if (Array.isArray(obj.mutations)) {
    return parsePitest(obj);
  }
  if (Array.isArray(obj.mutants) || typeof obj.killed === "number") {
    return parseMutmut(obj);
  }
  throw new Error("Unsupported mutation report format (expected Stryker, mutmut, or pitest JSON).");
}

export function evaluateMutationScoreOnChanges(
  report: MutationReport,
  changes: FileChange[],
  minKillRatePct = 80
): MutationEvaluationResult {
  const touchedLinesByFile = new Map<string, Set<number>>();
  for (const change of changes) {
    if (change.status === "D") continue;
    const rel = normalizePath(change.newFile ?? change.file);
    const set = touchedLinesByFile.get(rel) ?? new Set<number>();
    for (const add of change.additions) {
      if (add.newLine !== undefined) set.add(add.newLine);
    }
    touchedLinesByFile.set(rel, set);
  }

  const relevant: NormalizedMutant[] = [];
  for (const mutant of report.mutants) {
    if (mutant.status === "ignored") continue;
    for (const [rel, lines] of touchedLinesByFile) {
      if (pathsMatch(mutant.file, rel)) {
        if (lines.size === 0 || lines.has(mutant.line)) {
          relevant.push({ ...mutant, file: rel });
        }
      }
    }
  }

  const relevantScored = relevant.filter((m) => m.status !== "ignored");
  const relevantCaught = relevantScored.filter((m) => m.status === "killed" || m.status === "timeout").length;
  const modifiedKillRatePct = relevantScored.length > 0
    ? Number(((relevantCaught / relevantScored.length) * 100).toFixed(2))
    : undefined;

  const weakMutants = relevantScored.filter((m) => m.status === "survived" || m.status === "no_coverage");
  const findings: Finding[] = [];

  for (const weak of weakMutants) {
    findings.push(makeFinding(
      "test_impact", weak.file, "weak_mutation_score",
      `${weak.status}${weak.mutator ? ` (${weak.mutator})` : ""} at line ${weak.line}`,
      "warning",
      `Mutant ${weak.status === "no_coverage" ? "had no test coverage" : "survived tests"} on modified line ${weak.line}${weak.mutator ? ` [${weak.mutator}]` : ""}.`,
      weak.line,
      "Strengthen assertions on this line so the mutation is killed by tests.",
      `mutant:${weak.file}:${weak.line}:${weak.mutator ?? "generic"}`
    ));
  }

  const passed = modifiedKillRatePct !== undefined
    ? modifiedKillRatePct >= minKillRatePct
    : report.killRatePct >= minKillRatePct;

  return {
    passed,
    overallKillRatePct: report.killRatePct,
    ...(modifiedKillRatePct !== undefined ? { modifiedKillRatePct } : {}),
    weakMutants,
    findings
  };
}

function parseStryker(obj: Record<string, unknown>): MutationReport {
  const mutants: NormalizedMutant[] = [];
  for (const [file, info] of Object.entries(obj.files as Record<string, Record<string, unknown>>)) {
    const list = Array.isArray(info?.mutants) ? (info.mutants as Array<Record<string, unknown>>) : [];
    for (const m of list) {
      const loc = (m.location as { start?: { line?: number } } | undefined)?.start?.line ?? 1;
      mutants.push({
        file: normalizePath(file),
        line: Number.isFinite(loc) ? loc : 1,
        status: normalizeStatus(String(m.status ?? "")),
        ...(typeof m.mutatorName === "string" ? { mutator: m.mutatorName } : {})
      });
    }
  }
  return buildSummary("stryker", mutants);
}

function parsePitest(obj: Record<string, unknown>): MutationReport {
  const mutants: NormalizedMutant[] = [];
  for (const m of obj.mutations as Array<Record<string, unknown>>) {
    const file = String(m.sourceFile ?? m.mutatedClass ?? "unknown");
    const line = Number(m.lineNumber ?? 1);
    mutants.push({
      file: normalizePath(file),
      line: Number.isFinite(line) && line > 0 ? line : 1,
      status: normalizeStatus(String(m.status ?? "")),
      ...(typeof m.mutator === "string" ? { mutator: m.mutator } : {})
    });
  }
  return buildSummary("pitest", mutants);
}

function parseMutmut(obj: Record<string, unknown>): MutationReport {
  const mutants: NormalizedMutant[] = [];
  if (Array.isArray(obj.mutants)) {
    for (const m of obj.mutants as Array<Record<string, unknown>>) {
      const file = String(m.filename ?? m.file ?? "unknown");
      const line = Number(m.line_number ?? m.line ?? 1);
      mutants.push({
        file: normalizePath(file),
        line: Number.isFinite(line) && line > 0 ? line : 1,
        status: normalizeStatus(String(m.status ?? "")),
        ...(typeof m.mutant_type === "string" ? { mutator: m.mutant_type } : {})
      });
    }
    return buildSummary("mutmut", mutants);
  }
  const killed = Number(obj.killed ?? 0);
  const survived = Number(obj.survived ?? 0);
  const timeout = Number(obj.timeout ?? 0);
  const noCoverage = Number(obj.no_coverage ?? obj.suspicious ?? 0);
  const total = killed + survived + timeout + noCoverage;
  return {
    tool: "mutmut",
    mutants,
    killed,
    survived,
    timeout,
    noCoverage,
    killRatePct: total > 0 ? Number((((killed + timeout) / total) * 100).toFixed(2)) : 100
  };
}

function buildSummary(tool: MutationReport["tool"], mutants: NormalizedMutant[]): MutationReport {
  let killed = 0;
  let survived = 0;
  let timeout = 0;
  let noCoverage = 0;
  for (const m of mutants) {
    if (m.status === "killed") killed += 1;
    else if (m.status === "survived") survived += 1;
    else if (m.status === "timeout") timeout += 1;
    else if (m.status === "no_coverage") noCoverage += 1;
  }
  const denom = killed + survived + timeout + noCoverage;
  return {
    tool,
    mutants,
    killed,
    survived,
    timeout,
    noCoverage,
    killRatePct: denom > 0 ? Number((((killed + timeout) / denom) * 100).toFixed(2)) : 100
  };
}

function normalizeStatus(raw: string): MutantStatus {
  const s = raw.toLowerCase();
  if (s === "killed") return "killed";
  if (s === "survived" || s === "bad_survived") return "survived";
  if (s === "timeout" || s === "timed_out") return "timeout";
  if (s === "nocoverage" || s === "no_coverage" || s === "no coverage") return "no_coverage";
  return "ignored";
}

function normalizePath(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function pathsMatch(a: string, b: string): boolean {
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}
