import type { AstTestBlock } from "../ast/adapter";
import { MultiLangStructuralAdapter, multiLangForFile } from "../ast/multiLangAdapter";
import { loadTsAstAdapter } from "../ast/tsAdapter";
import { isTsJsFile } from "../ast/tsSymbols";
import type { FileChange, Finding } from "../detectors/types";
import { makeFinding } from "../detectors/finding";
import type { Waiver } from "../state/waivers";
import type { ArchitectureAnalysis } from "../detectors/architectureDrift";

export interface RequirementMatchDetail {
  requirement: string;
  file: string;
  testName: string;
  line: number;
}

export interface RequirementCheckResult {
  matched: string[];
  missing: string[];
  details: RequirementMatchDetail[];
  findings: Finding[];
}

export interface ContractCoverageRow {
  file: string;
  symbol?: string;
  requirements: string[];
  tests: string[];
  waived: boolean;
  archNode?: string;
}

const multiLang = new MultiLangStructuralAdapter();

function extractBlocksSync(file: string, content: string, tsExtract?: (src: string, f: string) => AstTestBlock[]): AstTestBlock[] {
  if (isTsJsFile(file) && tsExtract) return tsExtract(content, file);
  if (multiLangForFile(file)) return multiLang.extractTestBlocks(content, file);
  return [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function testMatchesRequirement(block: AstTestBlock, sourceLines: string[], req: string): boolean {
  const reqRe = new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(req)}(?![A-Za-z0-9_-])`);
  if (reqRe.test(block.name)) return true;
  // Check leading annotation/tag comments immediately above the test block
  const headerStart = Math.max(0, block.startLine - 4);
  const leading = sourceLines.slice(headerStart, block.startLine - 1).join("\n");
  if (/(?:@req|@requirement|req:|REQ:|ticket:)/i.test(leading) && reqRe.test(leading)) return true;
  return false;
}

/**
 * Verifies requirement traceability using real AST test blocks: a requirement only
 * counts as covered if referenced by a NON-SKIPPED test containing at least one real assertion.
 */
export async function checkRequirementTraceabilityAsync(
  requirements: string[],
  testSources: Array<{ file: string; content: string }>
): Promise<RequirementCheckResult> {
  const hasTs = testSources.some((s) => isTsJsFile(s.file));
  const tsAdapter = hasTs ? await loadTsAstAdapter() : undefined;
  return evaluateTraceability(requirements, testSources, tsAdapter ? (src, f) => tsAdapter.extractTestBlocks(src, f) : undefined);
}

/**
 * Synchronous variant for callers without async context (uses built-in TS/JS block
 * scanner alongside MultiLangStructuralAdapter with the same non-skipped + assertion rule).
 */
export function checkRequirementTraceability(
  requirements: string[],
  testSources: Array<{ file: string; content: string }>
): RequirementCheckResult {
  const syncTsExtract = (source: string): AstTestBlock[] => {
    const blocks: AstTestBlock[] = [];
    const lines = source.split(/\r?\n/);
    const re = /\b(?:it|test|xit|xtest|fit|ftest)(?:\.(?:skip|only|concurrent|skipIf|runIf|fixme|failing|todo))*\s*\(\s*["'`]([^"'`]+)["'`]/;
    for (let i = 0; i < lines.length; i += 1) {
      const m = re.exec(lines[i]);
      if (!m) continue;
      let depth = 0;
      let seenOpen = false;
      let endIdx = i;
      for (let j = i; j < lines.length; j += 1) {
        for (const ch of lines[j]) {
          if (ch === "{") { depth += 1; seenOpen = true; }
          else if (ch === "}" && seenOpen) { depth -= 1; if (depth === 0) { endIdx = j; break; } }
        }
        if (seenOpen && depth === 0) break;
      }
      const body = lines.slice(i, endIdx + 1).join("\n");
      const skipped = /\b(?:xit|xtest|skip|skipIf|fixme|todo)\b/.test(lines[i]);
      const hasAssert = /\b(?:expect(?:\.soft|\.poll)?|assert(?:\.\w+)?|assertThat)\s*\(|\.should\s*\(/.test(body);
      blocks.push({
        name: m[1],
        startLine: i + 1,
        endLine: endIdx + 1,
        skipped,
        focused: /\b(?:only|fit|ftest)\b/.test(lines[i]),
        assertions: hasAssert ? [{ line: i + 1, target: "", matcher: "assert", negated: false, isAsyncChain: false, isAwaitedOrReturned: true, inConditional: false, inTryCatch: false, rawText: "" }] : [],
        mocks: []
      });
    }
    return blocks;
  };
  return evaluateTraceability(requirements, testSources, syncTsExtract);
}

function evaluateTraceability(
  requirements: string[],
  testSources: Array<{ file: string; content: string }>,
  tsExtract?: (src: string, f: string) => AstTestBlock[]
): RequirementCheckResult {
  const uniqueReqs = [...new Set(requirements.map((r) => r.trim()).filter(Boolean))];
  if (uniqueReqs.length === 0) return { matched: [], missing: [], details: [], findings: [] };

  const parsedSources = testSources.map((src) => ({
    file: src.file.replace(/\\/g, "/"),
    lines: src.content.split(/\r?\n/),
    blocks: extractBlocksSync(src.file, src.content, tsExtract)
  }));

  const matched: string[] = [];
  const missing: string[] = [];
  const details: RequirementMatchDetail[] = [];
  const findings: Finding[] = [];

  for (const req of uniqueReqs) {
    let hit: RequirementMatchDetail | undefined;
    for (const src of parsedSources) {
      for (const block of src.blocks) {
        if (block.skipped || block.assertions.length === 0) continue;
        if (testMatchesRequirement(block, src.lines, req)) {
          hit = { requirement: req, file: src.file, testName: block.name, line: block.startLine };
          break;
        }
      }
      if (hit) break;
    }
    if (hit) {
      matched.push(req);
      details.push(hit);
    } else {
      missing.push(req);
      findings.push(makeFinding(
        "test_impact", "tests", "missing_requirement_test", req, "warning",
        `Requirement "${req}" has no non-skipped test with real assertions referencing it.`,
        1,
        `Add a non-skipped test referencing "${req}" in its title or @req annotation with at least one assertion.`,
        `req:${req}`
      ));
    }
  }
  return { matched, missing, details, findings };
}

/**
 * Builds the Mission Control Contract Coverage Matrix:
 * file/symbol × requirement × test × waiver × architecture node.
 */
export function buildContractCoverageMatrix(input: {
  changes: FileChange[];
  findings: Finding[];
  waivers: Map<string, Waiver>;
  requirements?: string[];
  traceDetails?: RequirementMatchDetail[];
  architectureAnalysis?: ArchitectureAnalysis;
}): ContractCoverageRow[] {
  const rows: ContractCoverageRow[] = [];
  const waivedIds = new Set(input.waivers.keys());
  const fileFindings = new Map<string, Finding[]>();
  for (const f of input.findings) {
    const key = f.file.replace(/\\/g, "/");
    const list = fileFindings.get(key) ?? [];
    list.push(f);
    fileFindings.set(key, list);
  }

  const nodeByFile = new Map<string, string>();
  for (const v of input.architectureAnalysis?.violations ?? []) {
    nodeByFile.set(v.sourceFile.replace(/\\/g, "/"), v.sourceNode);
    nodeByFile.set(v.targetFile.replace(/\\/g, "/"), v.targetNode);
  }

  const modifiedTests = input.changes
    .filter((c) => c.status !== "D")
    .map((c) => (c.newFile ?? c.file).replace(/\\/g, "/"))
    .filter((f) => /\.(?:test|spec)\.[a-z0-9]+$/i.test(f) || /(?:^|\/)test_.+\.py$|_test\.(?:py|go)$/i.test(f));

  for (const change of input.changes) {
    if (change.status === "D") continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    const fList = fileFindings.get(file) ?? [];
    const waived = fList.some((f) => waivedIds.has(f.id) || (f.legacyId ? waivedIds.has(f.legacyId) : false));
    const reqs = (input.traceDetails ?? [])
      .filter((d) => d.file === file)
      .map((d) => d.requirement);
    const matchingTests = (input.traceDetails ?? [])
      .filter((d) => reqs.includes(d.requirement))
      .map((d) => `${d.file}:${d.testName}`);
    const stem = file.split("/").pop()?.replace(/\.[a-z0-9]+$/i, "").toLowerCase() ?? "";
    const stemTests = modifiedTests.filter((t) => stem.length > 0 && t.toLowerCase().includes(stem));
    rows.push({
      file,
      requirements: [...new Set(reqs)],
      tests: [...new Set([...matchingTests, ...stemTests])],
      waived,
      ...(nodeByFile.has(file) ? { archNode: nodeByFile.get(file) } : {})
    });
  }
  const seenFiles = new Set(rows.map((r) => r.file));
  for (const detail of input.traceDetails ?? []) {
    if (seenFiles.has(detail.file)) continue;
    seenFiles.add(detail.file);
    const fileReqs = (input.traceDetails ?? [])
      .filter((d) => d.file === detail.file)
      .map((d) => d.requirement);
    const fileTests = (input.traceDetails ?? [])
      .filter((d) => d.file === detail.file)
      .map((d) => `${d.file}:${d.testName}`);
    rows.push({
      file: detail.file,
      requirements: [...new Set(fileReqs)],
      tests: [...new Set(fileTests)],
      waived: false,
      ...(nodeByFile.has(detail.file) ? { archNode: nodeByFile.get(detail.file) } : {})
    });
  }
  return rows.sort((a, b) => a.file.localeCompare(b.file));
}
