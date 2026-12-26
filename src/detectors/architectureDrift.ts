import fs from "node:fs/promises";
import path from "node:path";
import picomatch from "picomatch";
import type * as ts from "typescript";
import { parseArchitectureDiagram } from "../architecture/diagramParser";
import type { ArchitectureGraph, DirectedArchitectureEdge } from "../architecture/diagramParser";
import {
  buildAdjacencyMap,
  computeNodeMetrics,
  debtKey,
  findAllTransitivePaths,
  findCycles,
  findStaleDiagramEdges,
  findTransitivePath,
  readDebtBaseline,
  type ArchDebtEntry,
  type NodeMetrics
} from "../architecture/graphAnalysis";
import { indexTreeImports } from "../architecture/graphIndex";
import { gitBuffer, gitText, readBlobsBatch } from "../git/cli";
import type { VirtualTreeFs } from "../git/virtualTree";
import { toRepoPath } from "../util/paths";
import { makeFinding } from "./finding";
import type { Contract, Finding, ParsedDiff } from "./types";

const MAX_DIAGRAM_BYTES = 5 * 1024 * 1024;
const MAX_AUDIT_FILE_BYTES = 1 * 1024 * 1024;
const JS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
const JVM_EXTENSIONS = new Set([".java", ".kt"]);
const CSHARP_EXTENSIONS = new Set([".cs"]);
const RUST_EXTENSIONS = new Set([".rs"]);
export const SOURCE_EXTENSIONS = new Set([
  ...JS_EXTENSIONS, ".py", ".go", ...JVM_EXTENSIONS, ...CSHARP_EXTENSIONS, ...RUST_EXTENSIONS
]);

export interface ImportRef { specifier: string; line: number; fallbackSpecifier?: string }
interface Mapping { nodeId: string; patterns: string[] }

export interface ResolvedImportEdge {
  sourceFile: string;
  targetFile: string;
  line: number;
  specifier: string;
}

export interface ArchitectureViolation {
  sourceNode: string;
  targetNode: string;
  sourceFile: string;
  targetFile: string;
  line: number;
  rule?: string;
}

export interface ArchitectureAnalysis {
  graph: ArchitectureGraph;
  findings: Finding[];
  violations: ArchitectureViolation[];
  observedEdges?: DirectedArchitectureEdge[];
  fileEdges?: ResolvedImportEdge[];
  cycles?: string[][];
  staleEdges?: DirectedArchitectureEdge[];
  metrics?: Map<string, NodeMetrics>;
  frozenViolations?: ArchitectureViolation[];
  resolvedDebt?: ArchDebtEntry[];
}

export async function detectArchitectureDrift(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile = ".intent/contract.yaml",
  resolutionRoot = root
): Promise<Finding[]> {
  return (await analyzeArchitectureDrift(root, policyTree, diff, contract, contractFile, resolutionRoot)).findings;
}

export async function analyzeArchitectureDrift(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile = ".intent/contract.yaml",
  resolutionRoot = root,
  virtualFs?: VirtualTreeFs
): Promise<ArchitectureAnalysis> {
  const architecture = contract.architecture;
  if (!architecture || !contract.forbid.includes("architecture_drift")) {
    return emptyAnalysis();
  }
  const files: Array<{ file: string; content: string }> = [];
  for (const change of diff.changes) {
    if (change.status !== "M" && change.status !== "A" && change.status !== "R") continue;
    const sourcePath = change.newFile ?? change.file;
    const extension = path.extname(sourcePath).toLowerCase();
    if (change.afterContent === undefined || !SOURCE_EXTENSIONS.has(extension)) continue;
    files.push({ file: sourcePath, content: change.afterContent });
  }
  return evaluateArchitectureFiles(root, policyTree, files, contract, contractFile, resolutionRoot, false, virtualFs);
}

/**
 * Full-repository architecture audit reading tracked (and snapshotted) source files from `policyTree`
 * so audits of non-HEAD refs never leak dirty working-tree files.
 */
export async function auditArchitecture(
  root: string,
  policyTree: string,
  contract: Contract,
  contractFile = ".intent/policy.yaml",
  resolutionRoot = root
): Promise<ArchitectureAnalysis> {
  if (!contract.architecture) {
    return emptyAnalysis();
  }
  const treeRaw = await gitText(root, ["ls-tree", "-r", "-z", policyTree]).catch(() => "");
  const entries: Array<{ file: string; blobSha: string }> = [];
  for (const record of treeRaw.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, type, blobSha] = record.slice(0, tab).split(" ");
    if (type !== "blob" || !blobSha) continue;
    const repoFile = record.slice(tab + 1).replace(/\\/g, "/");
    const extension = path.extname(repoFile).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(extension)) continue;
    if (repoFile.split("/").some((part) => part === "node_modules" || part === "dist" || part === "out" || part === ".git" || part === "target" || part === ".venv")) {
      continue;
    }
    entries.push({ file: repoFile, blobSha });
  }
  const files: Array<{ file: string; content: string }> = [];
  if (entries.length > 0) {
    const blobs = await readBlobsBatch(root, entries.map((e) => e.blobSha), MAX_AUDIT_FILE_BYTES);
    for (const entry of entries) {
      const buf = blobs.get(entry.blobSha);
      if (!buf || buf.includes(0)) continue;
      files.push({ file: entry.file, content: buf.toString("utf8") });
    }
  } else {
    const raw = await gitText(root, ["ls-files", "-z"]).catch(() => "");
    for (const repoFile of raw.split("\0").map((entry) => entry.trim()).filter(Boolean)) {
      const extension = path.extname(repoFile).toLowerCase();
      if (!SOURCE_EXTENSIONS.has(extension)) continue;
      const normalized = repoFile.replace(/\\/g, "/");
      if (normalized.split("/").some((part) => part === "node_modules" || part === "dist" || part === "out" || part === ".git")) {
        continue;
      }
      try {
        const abs = path.join(resolutionRoot, repoFile);
        const stat = await fs.stat(abs);
        if (!stat.isFile() || stat.size > MAX_AUDIT_FILE_BYTES) continue;
        files.push({ file: normalized, content: await fs.readFile(abs, "utf8") });
      } catch {
        continue;
      }
    }
  }
  return evaluateArchitectureFiles(root, policyTree, files, contract, contractFile, resolutionRoot, true);
}

export async function evaluateArchitectureFiles(
  root: string,
  policyTree: string,
  files: Array<{ file: string; content: string }>,
  contract: Contract,
  contractFile: string,
  resolutionRoot: string,
  isFullRepoAudit: boolean,
  virtualFs?: VirtualTreeFs
): Promise<ArchitectureAnalysis> {
  const result = emptyAnalysis();
  const architecture = contract.architecture;
  if (!architecture) return result;

  // Build graph from diagram, layers, or both (hybrid).
  if (architecture.diagram) {
    const diagramPath = safeDiagramPath(architecture.diagram);
    if (!diagramPath) {
      result.findings.push(warning(architecture.diagram, "diagram_path", "Architecture diagram path must stay inside the repository."));
      return result;
    }
    try {
      const blob = await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + diagramPath]);
      if (blob.byteLength > MAX_DIAGRAM_BYTES) throw new Error("diagram exceeds 5 MiB");
      result.graph = parseArchitectureDiagram(architecture.diagram, blob.toString("utf8"));
    } catch (error) {
      result.findings.push(warning(diagramPath, "diagram_unavailable", "Could not read or parse architecture diagram from the policy baseline: " + errorText(error)));
      return result;
    }
  }

  // Merge layer definitions into graph nodes and allowed edges.
  if (architecture.layers && architecture.layers.length > 0) {
    for (const layer of architecture.layers) {
      if (!result.graph.nodes.has(layer.name)) {
        result.graph.nodes.set(layer.name, {
          id: layer.name,
          label: layer.name,
          globs: [...layer.globs]
        });
      } else {
        const existing = result.graph.nodes.get(layer.name)!;
        existing.globs = [...new Set([...existing.globs, ...layer.globs])];
      }
      for (const target of layer.can_depend_on ?? []) {
        result.graph.allowedEdges.add(`${layer.name}->${target}` as DirectedArchitectureEdge);
      }
    }
  }

  if (!result.graph.nodes.size) {
    result.findings.push(warning(architecture.diagram ?? contractFile, "diagram_empty", "Architecture configuration contains no recognized nodes or layers."));
    return result;
  }

  const mappingResult = buildMappings(result.graph, architecture.node_mappings ?? {});
  result.findings.push(...mappingResult.warnings.map((message) => warning(contractFile, "node_mapping", message)));
  const warningMessages = new Set(result.findings.map((finding) => finding.message));

  const typescript = await import("typescript");
  const compilerOptions = await loadCompilerOptions(resolutionRoot, typescript, virtualFs);
  const goModule = await loadGoModule(resolutionRoot, virtualFs);

  const observedEdgeSet = new Set<DirectedArchitectureEdge>();
  const fileEdges: ResolvedImportEdge[] = [];
  const edgeWitness = new Map<DirectedArchitectureEdge, ResolvedImportEdge>();
  const candidateViolations: Array<{ finding: Finding; violation: ArchitectureViolation; debtEntry: ArchDebtEntry }> = [];
  const nodeFileRep = new Map<string, string>();
  const globsByNode = new Map(mappingResult.mappings.map((m) => [m.nodeId, m.patterns]));

  const needsFullGraph = !isFullRepoAudit && Boolean(
    architecture.rules?.no_cycles ||
    architecture.rules?.max_fan_out !== undefined ||
    (architecture.forbid_edges ?? []).some((rule) => rule.transitive)
  );

  const overrideMap = new Map(files.map((item) => [item.file.replace(/\\/g, "/"), item.content]));
  const changedFilesSet = new Set(overrideMap.keys());
  const workItems: Array<{ file: string; imports: ImportRef[]; isChanged: boolean }> = [];

  if (needsFullGraph) {
    try {
      const indexed = await indexTreeImports(
        root,
        policyTree,
        SOURCE_EXTENSIONS,
        (repoPath, content) => extractImportsForFile(repoPath, content, typescript),
        overrideMap
      );
      for (const item of indexed.files) {
        workItems.push({ file: item.file, imports: item.imports, isChanged: changedFilesSet.has(item.file) });
      }
    } catch {
      for (const item of files) {
        const sourcePath = item.file.replace(/\\/g, "/");
        workItems.push({ file: sourcePath, imports: extractImportsForFile(sourcePath, item.content, typescript), isChanged: true });
      }
    }
  } else {
    for (const item of files) {
      const sourcePath = item.file.replace(/\\/g, "/");
      workItems.push({ file: sourcePath, imports: extractImportsForFile(sourcePath, item.content, typescript), isChanged: true });
    }
  }

  for (const item of workItems) {
    const sourcePath = item.file;
    const imports = item.imports;
    if (!imports.length) continue;
    const sourceNode = matchNode(sourcePath, mappingResult.mappings);
    if (sourceNode.nodeId && !nodeFileRep.has(sourceNode.nodeId)) {
      nodeFileRep.set(sourceNode.nodeId, sourcePath);
    }

    for (const imported of imports) {
      const resolved = await resolveImportForFile(
        resolutionRoot,
        sourcePath,
        imported.specifier,
        imported.fallbackSpecifier,
        compilerOptions,
        goModule,
        typescript,
        virtualFs
      );
      if (resolved.issue) {
        if (item.isChanged && !warningMessages.has(resolved.issue)) {
          warningMessages.add(resolved.issue);
          result.findings.push(warning(sourcePath, "import_resolution", resolved.issue, imported.line));
        }
        continue;
      }
      if (!resolved.internal || !resolved.targetPath) continue;
      const witness: ResolvedImportEdge = {
        sourceFile: sourcePath,
        targetFile: resolved.targetPath,
        line: imported.line,
        specifier: imported.specifier
      };
      if (item.isChanged || isFullRepoAudit) {
        fileEdges.push(witness);
      }

      const targetNode = matchNode(resolved.targetPath, mappingResult.mappings);
      if (targetNode.nodeId && !nodeFileRep.has(targetNode.nodeId)) {
        nodeFileRep.set(targetNode.nodeId, resolved.targetPath);
      }
      const mappingIssue = sourceNode.issue ?? targetNode.issue;
      if (mappingIssue) {
        if (item.isChanged && !isFullRepoAudit && !warningMessages.has(mappingIssue)) {
          warningMessages.add(mappingIssue);
          result.findings.push(warning(sourcePath, "node_mapping", mappingIssue, imported.line));
        }
        continue;
      }
      if (!sourceNode.nodeId || !targetNode.nodeId || sourceNode.nodeId === targetNode.nodeId) continue;

      const sourceId = sourceNode.nodeId;
      const targetId = targetNode.nodeId;
      const edge = `${sourceId}->${targetId}` as DirectedArchitectureEdge;
      observedEdgeSet.add(edge);
      if (!edgeWitness.has(edge) || item.isChanged) edgeWitness.set(edge, witness);

      // Per-edge violations apply to changed files (or every file in full-repo audit).
      if (!item.isChanged && !isFullRepoAudit) continue;

      // 1. Direct forbid_edges check (applies in BOTH deny_unlisted_edges and allow_unless_forbidden).
      const directForbidden = (architecture.forbid_edges ?? []).find((rule) =>
        !rule.transitive && matchesNodeOrPath(sourceId, sourcePath, rule.from) && matchesNodeOrPath(targetId, resolved.targetPath!, rule.to)
      );
      if (directForbidden) {
        const reasonSuffix = directForbidden.reason ? ` (${directForbidden.reason})` : "";
        const message = `Architectural Drift: Forbidden dependency \`${sourceId}\` (\`${sourcePath}\`) → \`${targetId}\` (\`${resolved.targetPath}\`)${reasonSuffix}.`;
        const detail: ArchitectureViolation = {
          sourceNode: sourceId,
          targetNode: targetId,
          sourceFile: sourcePath,
          targetFile: resolved.targetPath,
          line: imported.line,
          rule: "forbidden_edge"
        };
        candidateViolations.push({
          violation: detail,
          debtEntry: { rule: "forbidden_edge", sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath },
          finding: makeFinding(
            "architecture_drift", sourcePath, "forbidden_edge", JSON.stringify(detail), "error", message, imported.line,
            "Remove this forbidden import or update the architecture policy.",
            `${sourceId}->${targetId}:${resolved.targetPath}`
          )
        });
      }

      // 2. public_api_only check: imports crossing into another node must target package-root entry files.
      if (architecture.rules?.public_api_only?.enabled) {
        const entryFiles = new Set(architecture.rules.public_api_only.entry_files.map((e) => e.toLowerCase()));
        const targetGlobs = globsByNode.get(targetId) ?? [];
        if (!isNodeRootEntry(resolved.targetPath, targetGlobs, entryFiles)) {
          const message = `Public API Violation: \`${sourcePath}\` bypasses \`${targetId}\` public entrypoint and imports internal file \`${resolved.targetPath}\` (allowed entry files: ${[...entryFiles].join(", ")}).`;
          const detail: ArchitectureViolation = {
            sourceNode: sourceId,
            targetNode: targetId,
            sourceFile: sourcePath,
            targetFile: resolved.targetPath,
            line: imported.line,
            rule: "public_api_bypass"
          };
          candidateViolations.push({
            violation: detail,
            debtEntry: { rule: "public_api_bypass", sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath },
            finding: makeFinding(
              "architecture_drift", sourcePath, "public_api_bypass", JSON.stringify(detail), "error", message, imported.line,
              `Import from a root public entrypoint (${[...entryFiles].join(", ")}) of "${targetId}" instead.`,
              `${sourceId}=>${targetId}:${resolved.targetPath}`
            )
          });
        }
      }

      // 3. Default policy check (only reject unlisted edges in strict deny_unlisted_edges mode).
      if (architecture.default_policy === "deny_unlisted_edges" && !result.graph.allowedEdges.has(edge)) {
        const sourceLabel = result.graph.nodes.get(sourceId)?.label ?? sourceId;
        const targetLabel = result.graph.nodes.get(targetId)?.label ?? targetId;
        const outgoing = [...result.graph.allowedEdges]
          .filter((value) => value.startsWith(sourceId + "->"))
          .map((value) => result.graph.nodes.get(value.slice(sourceId.length + 2))?.label ?? value.slice(sourceId.length + 2));
        const allowed = [...new Set(outgoing)].sort().join(", ") || "none";
        const refLabel = architecture.diagram ?? contractFile;
        const message = "Architectural Drift: Module `" + sourceLabel + "` (`" + sourcePath +
          "`) imports from `" + targetLabel + "` (`" + resolved.targetPath +
          "`), which violates `" + refLabel + "` (allowed outgoing dependencies from `" +
          sourceLabel + "`: `" + allowed + "`).";
        const detail: ArchitectureViolation = {
          sourceNode: sourceId,
          targetNode: targetId,
          sourceFile: sourcePath,
          targetFile: resolved.targetPath,
          line: imported.line,
          rule: "unlisted_edge"
        };
        candidateViolations.push({
          violation: detail,
          debtEntry: { rule: "unlisted_edge", sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath },
          finding: makeFinding(
            "architecture_drift", sourcePath, "unlisted_edge", JSON.stringify(detail), "error", message, imported.line,
            "Add an explicit " + sourceLabel + " → " + targetLabel + " arrow to the baseline diagram/layers, or remove the import.",
            `${sourceId}->${targetId}:${resolved.targetPath}`
          )
        });
      }
    }
  }

  // Graph-level analyses (transitive forbid_edges, Tarjan cycles, max_fan_out, stale diagram edges).
  const adjacency = buildAdjacencyMap(observedEdgeSet);
  const cycles = findCycles(adjacency);
  const metrics = computeNodeMetrics(result.graph.nodes.keys(), observedEdgeSet, cycles);

  // 4. Transitive forbid_edges check (matches node IDs or globs + multi-path attribution).
  for (const rule of architecture.forbid_edges ?? []) {
    if (!rule.transitive) continue;
    for (const fromNode of result.graph.nodes.keys()) {
      const fromFile = nodeFileRep.get(fromNode) ?? "";
      if (!matchesNodeOrPath(fromNode, fromFile, rule.from)) continue;
      for (const toNode of result.graph.nodes.keys()) {
        const toFile = nodeFileRep.get(toNode) ?? "";
        if (!matchesNodeOrPath(toNode, toFile, rule.to)) continue;
        const chains = findAllTransitivePaths(adjacency, fromNode, toNode, 3);
        const chain = chains[0] ?? findTransitivePath(adjacency, fromNode, toNode);
        if (!chain) continue;
        const firstEdge = `${chain[0]}->${chain[1]}` as DirectedArchitectureEdge;
        const witness = edgeWitness.get(firstEdge);
        const sourceFile = witness?.sourceFile ?? contractFile;
        const targetFile = witness?.targetFile ?? toNode;
        const line = witness?.line ?? 1;
        const reasonSuffix = rule.reason ? ` (${rule.reason})` : "";
        const extraPaths = chains.length > 1
          ? ` (also via: ${chains.slice(1).map((c) => c.join(" → ")).join("; ")})`
          : "";
        const message = `Architectural Drift: Transitive forbidden dependency ${chain.join(" → ")}${reasonSuffix}${extraPaths}.`;
        const detail: ArchitectureViolation = {
          sourceNode: fromNode,
          targetNode: toNode,
          sourceFile,
          targetFile,
          line,
          rule: "transitive_forbidden_edge"
        };
        candidateViolations.push({
          violation: detail,
          debtEntry: { rule: "transitive_forbidden_edge", sourceNode: fromNode, targetNode: toNode, sourceFile, targetFile },
          finding: makeFinding(
            "architecture_drift", sourceFile, "transitive_forbidden_edge", chain.join("->"), "error", message, line,
            `Break the transitive dependency chain: ${chain.join(" → ")}.`,
            `${fromNode}~>${toNode}`
          )
        });
      }
    }
  }

  // 5. Cycle detection (Tarjan's SCC).
  if (architecture.rules?.no_cycles) {
    for (const cycle of cycles) {
      const firstEdge = `${cycle[0]}->${cycle[1]}` as DirectedArchitectureEdge;
      const witness = edgeWitness.get(firstEdge);
      const sourceFile = witness?.sourceFile ?? contractFile;
      const targetFile = witness?.targetFile ?? cycle[1];
      const line = witness?.line ?? 1;
      const label = [...cycle, cycle[0]].join(" → ");
      const detail: ArchitectureViolation = {
        sourceNode: cycle[0],
        targetNode: cycle[1],
        sourceFile,
        targetFile,
        line,
        rule: "architecture_cycle"
      };
      candidateViolations.push({
        violation: detail,
        debtEntry: { rule: "architecture_cycle", sourceNode: cycle[0], targetNode: cycle[1], sourceFile, targetFile },
        finding: makeFinding(
          "architecture_drift", sourceFile, "architecture_cycle", label, "error",
          `Circular dependency cycle detected: ${label}.`, line,
          "Invert or extract shared contracts to break the strongly connected cycle.",
          `cycle:${cycle.join(",")}`
        )
      });
    }
  }

  // 6. max_fan_out check.
  if (architecture.rules?.max_fan_out !== undefined) {
    const limit = architecture.rules.max_fan_out;
    for (const metric of metrics.values()) {
      if (metric.fanOut <= limit) continue;
      const message = `Architecture Coupling Warning: Module \`${metric.nodeId}\` has fan-out ${metric.fanOut} (max allowed: ${limit}).`;
      const detail: ArchitectureViolation = {
        sourceNode: metric.nodeId,
        targetNode: `fan_out>${limit}`,
        sourceFile: contractFile,
        targetFile: metric.nodeId,
        line: 1,
        rule: "max_fan_out"
      };
      candidateViolations.push({
        violation: detail,
        debtEntry: { rule: "max_fan_out", sourceNode: metric.nodeId, targetNode: `fan_out>${limit}`, sourceFile: contractFile, targetFile: metric.nodeId },
        finding: makeFinding(
          "architecture_drift", contractFile, "max_fan_out", `fanOut=${metric.fanOut}`, "error", message, 1,
          `Reduce outgoing dependencies from "${metric.nodeId}" to ${limit} or fewer.`,
          `fan_out:${metric.nodeId}`
        )
      });
    }
  }

  // 7. Debt ratchet filtering (.intent/arch-debt.json).
  const baseline = architecture.debt_baseline ? await readDebtBaseline(root, architecture.debt_baseline) : undefined;
  const frozenKeys = new Set((baseline?.entries ?? []).map(debtKey));
  const seenDebtKeys = new Set<string>();
  const frozenViolations: ArchitectureViolation[] = [];

  for (const item of candidateViolations) {
    const key = debtKey(item.debtEntry);
    seenDebtKeys.add(key);
    if (frozenKeys.has(key)) {
      frozenViolations.push(item.violation);
      continue;
    }
    result.violations.push(item.violation);
    result.findings.push(item.finding);
  }

  const resolvedDebt = (isFullRepoAudit && baseline)
    ? baseline.entries.filter((entry) => !seenDebtKeys.has(debtKey(entry)))
    : [];

  const staleEdges = isFullRepoAudit && architecture.diagram
    ? findStaleDiagramEdges(result.graph, observedEdgeSet)
    : [];
  if (isFullRepoAudit && staleEdges.length > 0) {
    for (const stale of staleEdges) {
      result.findings.push(warning(
        architecture.diagram ?? contractFile,
        "stale_diagram_edge",
        `Stale diagram edge: ${stale.replace("->", " → ")} has no observed imports in the repository.`
      ));
    }
  }

  result.observedEdges = [...observedEdgeSet].sort((a, b) => a.localeCompare(b));
  result.fileEdges = fileEdges;
  result.cycles = cycles;
  result.staleEdges = staleEdges;
  result.metrics = metrics;
  result.frozenViolations = frozenViolations;
  result.resolvedDebt = resolvedDebt;
  return result;
}

export function renderArchitectureDriftDiagram(graph: ArchitectureGraph, violations: ArchitectureViolation[], diagramPath: string): string {
  const nodes = [...graph.nodes.values()];
  const ids = new Map(nodes.map((node, index) => [node.id, "N" + index]));
  const lines = ["%% Architecture drift report", "%% Official policy diagram: " + diagramPath, "flowchart LR"];
  for (const node of nodes) {
    const id = ids.get(node.id) ?? "N_" + node.id.replace(/[^A-Za-z0-9_]/g, "_");
    const label = node.globs.length ? node.label + "<br/>" + node.globs.join(", ") : node.label;
    lines.push("  " + id + "[\"" + escapeLabel(label) + "\"]");
  }
  let linkIndex = 0;
  for (const edge of graph.allowedEdges) {
    const index = edge.indexOf("->");
    const from = ids.get(edge.slice(0, index));
    const to = ids.get(edge.slice(index + 2));
    if (!from || !to) continue;
    lines.push("  " + from + " --> " + to);
    lines.push("  linkStyle " + linkIndex++ + " stroke:#4caf50,stroke-width:2px,color:#ffffff");
  }
  for (const violation of violations) {
    const from = ids.get(violation.sourceNode);
    const to = ids.get(violation.targetNode);
    if (!from || !to) continue;
    const label = "VIOLATION: " + violation.sourceFile + ":" + violation.line + " imports " + violation.targetFile;
    lines.push("  " + from + " -.-x |" + escapeLabel(label) + "| " + to);
    lines.push("  linkStyle " + linkIndex++ + " stroke:#e53935,stroke-width:3px,color:#e53935,stroke-dasharray:5 5");
  }
  return lines.join("\n") + "\n";
}

export function extractImportsForFile(
  sourcePath: string,
  content: string,
  typescript: typeof import("typescript")
): ImportRef[] {
  const extension = path.extname(sourcePath).toLowerCase();
  if (JS_EXTENSIONS.has(extension)) return collectJsImports(sourcePath, content, typescript);
  if (extension === ".py") return collectPythonImports(content);
  if (extension === ".go") return collectGoImports(content);
  if (JVM_EXTENSIONS.has(extension)) return collectJvmImports(content, extension);
  if (CSHARP_EXTENSIONS.has(extension)) return collectCsharpImports(content);
  if (RUST_EXTENSIONS.has(extension)) return collectRustImports(content);
  return [];
}

export async function resolveImportForFile(
  root: string,
  sourcePath: string,
  specifier: string,
  fallbackSpecifier: string | undefined,
  compilerOptions: ts.CompilerOptions,
  goModule: string | undefined,
  typescript: typeof import("typescript"),
  virtualFs?: VirtualTreeFs
): Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const extension = path.extname(sourcePath).toLowerCase();
  if (JS_EXTENSIONS.has(extension)) return resolveJs(root, sourcePath, specifier, compilerOptions, typescript, virtualFs);
  if (extension === ".py") return resolvePython(root, sourcePath, specifier, fallbackSpecifier, virtualFs);
  if (extension === ".go") return resolveGo(root, sourcePath, specifier, goModule, virtualFs);
  if (RUST_EXTENSIONS.has(extension)) return resolveRust(root, sourcePath, specifier, virtualFs);
  return resolveJvmOrCsharp(root, sourcePath, specifier, virtualFs);
}

export async function loadArchResolutionContext(root: string): Promise<{
  typescript: typeof import("typescript");
  compilerOptions: ts.CompilerOptions;
  goModule: string | undefined;
}> {
  const typescript = await import("typescript");
  return {
    typescript,
    compilerOptions: await loadCompilerOptions(root, typescript),
    goModule: await loadGoModule(root)
  };
}

function emptyAnalysis(): ArchitectureAnalysis {
  return {
    graph: { nodes: new Map(), allowedEdges: new Set() },
    findings: [],
    violations: [],
    observedEdges: [],
    fileEdges: [],
    cycles: [],
    staleEdges: [],
    metrics: new Map(),
    frozenViolations: [],
    resolvedDebt: []
  };
}

function matchesNodeName(nodeId: string, pattern: string): boolean {
  return nodeId === pattern || picomatch.isMatch(nodeId, pattern, { dot: true });
}

function matchesNodeOrPath(nodeId: string, filePath: string, pattern: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return matchesNodeName(nodeId, pattern) ||
    picomatch.isMatch(normalized, pattern, { dot: true }) ||
    normalized.includes(`/${pattern}/`) ||
    normalized.startsWith(`${pattern}/`);
}

function collectJsImports(file: string, content: string, tsApi: typeof import("typescript")): ImportRef[] {
  const extension = path.extname(file).toLowerCase();
  const kind = extension === ".tsx" || extension === ".jsx" ? tsApi.ScriptKind.TSX
    : [".js", ".mjs", ".cjs"].includes(extension) ? tsApi.ScriptKind.JS : tsApi.ScriptKind.TS;
  const source = tsApi.createSourceFile(file, content, tsApi.ScriptTarget.Latest, true, kind);
  const imports: ImportRef[] = [];
  const add = (node: ts.Node, expression: ts.Expression | undefined): void => {
    if (expression && tsApi.isStringLiteralLike(expression)) {
      imports.push({ specifier: expression.text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
    }
  };
  const visit = (node: ts.Node): void => {
    if (tsApi.isImportDeclaration(node) || tsApi.isExportDeclaration(node)) {
      add(node, node.moduleSpecifier && tsApi.isExpression(node.moduleSpecifier) ? node.moduleSpecifier : undefined);
    } else if (tsApi.isImportEqualsDeclaration(node) && tsApi.isExternalModuleReference(node.moduleReference)) {
      add(node, node.moduleReference.expression);
    } else if (tsApi.isCallExpression(node) && node.arguments.length === 1 &&
      (node.expression.kind === tsApi.SyntaxKind.ImportKeyword ||
        (tsApi.isIdentifier(node.expression) && node.expression.text === "require"))) {
      add(node, node.arguments[0]);
    }
    tsApi.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

function collectPythonImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  let statement = "";
  let statementLine = 1;
  let parenthesisDepth = 0;
  const flush = (): void => {
    for (const line of statement.split(";")) {
      const from = /^from\s+([.\w]+)\s+import\s+(.+)$/.exec(line.trim());
      if (from) {
        const importedNames = from[2].replace(/[()]/g, "").split(",");
        for (const entry of importedNames) {
          const name = entry.trim().split(/\s+as\s+/i)[0];
          if (!name) continue;
          if (name === "*") {
            imports.push({ specifier: from[1], line: statementLine });
            continue;
          }
          const specifier = from[1].endsWith(".") ? from[1] + name : from[1] + "." + name;
          imports.push({ specifier, fallbackSpecifier: from[1], line: statementLine });
        }
        continue;
      }
      const match = /^import\s+(.+)$/.exec(line.trim());
      if (match) for (const entry of match[1].split(",")) {
        const module = entry.trim().split(/\s+as\s+/i)[0];
        if (module) imports.push({ specifier: module, line: statementLine });
      }
    }
    statement = "";
    parenthesisDepth = 0;
  };

  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    let line = raw.split("#", 1)[0].trim();
    if (!line && !statement) continue;
    if (!statement) statementLine = index + 1;
    const explicitContinuation = /\\\s*$/.test(line);
    if (explicitContinuation) line = line.replace(/\\\s*$/, "");
    statement += (statement ? " " : "") + line;
    for (const character of line) {
      if (character === "(") parenthesisDepth += 1;
      else if (character === ")") parenthesisDepth = Math.max(0, parenthesisDepth - 1);
    }
    if (!explicitContinuation && parenthesisDepth === 0) flush();
  }
  if (statement) flush();
  return imports;
}

function collectRustImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  for (const [index, raw] of content.split(/\r?\n/).entries()) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    const useMatch = /^(?:pub\s+)?use\s+((?:crate|super|self)::[A-Za-z0-9_:]+)(?:\s*::\s*\{[^}]*\})?\s*;/.exec(line);
    if (useMatch) {
      imports.push({ specifier: useMatch[1], line: index + 1 });
      continue;
    }
    const modMatch = /^(?:pub\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/.exec(line);
    if (modMatch) {
      imports.push({ specifier: `self::${modMatch[1]}`, line: index + 1 });
    }
  }
  return imports;
}

async function resolveRust(root: string, sourcePath: string, specifier: string, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const sourceDir = path.dirname(path.resolve(root, sourcePath));
  let base: string;
  let segments: string[];
  if (specifier.startsWith("crate::")) {
    const crateRoot = await findNearestCargoSrc(root, sourceDir, virtualFs);
    base = crateRoot;
    segments = specifier.slice("crate::".length).split("::").filter(Boolean);
  } else if (specifier.startsWith("super::")) {
    base = path.dirname(sourceDir);
    segments = specifier.slice("super::".length).split("::").filter(Boolean);
  } else if (specifier.startsWith("self::")) {
    base = sourceDir;
    segments = specifier.slice("self::".length).split("::").filter(Boolean);
  } else {
    return { internal: false };
  }
  for (let len = segments.length; len >= 1; len -= 1) {
    const partial = path.join(base, ...segments.slice(0, len));
    for (const candidate of [`${partial}.rs`, path.join(partial, "mod.rs")]) {
      if (await isFile(candidate, virtualFs)) {
        return { targetPath: toRepoPath(path.relative(root, candidate)), internal: true };
      }
    }
  }
  return { internal: false };
}

async function findNearestCargoSrc(repoRoot: string, startDir: string, virtualFs?: VirtualTreeFs): Promise<string> {
  let dir = startDir;
  const resolvedRoot = path.resolve(repoRoot);
  while (dir.startsWith(resolvedRoot)) {
    if (await isFile(path.join(dir, "Cargo.toml"), virtualFs)) {
      const srcDir = path.join(dir, "src");
      if (await isDirectory(srcDir, virtualFs)) return srcDir;
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(resolvedRoot, "src");
}

async function resolvePython(root: string, sourcePath: string, specifier: string, fallbackSpecifier?: string, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const relative = specifier.startsWith(".");
  const candidateBases: string[] = [];
  if (relative) {
    const level = specifier.match(/^\.+/)?.[0].length ?? 1;
    let base = path.dirname(path.resolve(root, sourcePath));
    for (let index = 1; index < level; index += 1) base = path.dirname(base);
    candidateBases.push(path.resolve(base, specifier.slice(level).replace(/\./g, path.sep)));
  } else {
    const relSpec = specifier.replace(/\./g, path.sep);
    candidateBases.push(path.resolve(root, relSpec));
    const parts = sourcePath.replace(/\\/g, "/").split("/");
    for (let i = 1; i < parts.length; i++) {
      candidateBases.push(path.resolve(root, ...parts.slice(0, i), relSpec));
    }
  }
  for (const base of candidateBases) {
    for (const candidate of [base + ".py", path.join(base, "__init__.py")]) {
      if (await isFile(candidate, virtualFs)) return { targetPath: toRepoPath(path.relative(root, candidate)), internal: true };
    }
    if (await isDirectory(base, virtualFs)) {
      const file = ((await listDir(base, virtualFs)) ?? []).filter((name) => name.endsWith(".py")).sort()[0];
      if (file) return { targetPath: toRepoPath(path.relative(root, path.join(base, file))), internal: true };
    }
  }
  if (fallbackSpecifier && fallbackSpecifier !== specifier) {
    const fallback = await resolvePython(root, sourcePath, fallbackSpecifier, undefined, virtualFs);
    if (fallback.internal || fallback.issue) return fallback;
  }
  if (relative) return { internal: true, issue: "Could not resolve internal Python import " + specifier + " from " + sourcePath + "." };
  return { internal: false };
}

function collectGoImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  const expression = /\bimport\s+(?:\(([\s\S]*?)\)|(?:[\w.]+\s+)?(?:"([^"]+)"|\x60([^\x60]+)\x60))/g;
  for (const match of content.matchAll(expression)) {
    if (match[2] || match[3]) {
      imports.push({ specifier: match[2] ?? match[3], line: lineAt(content, match.index ?? 0) });
      continue;
    }
    const body = match[1] ?? "";
    const offset = (match.index ?? 0) + match[0].indexOf(body);
    for (const item of body.matchAll(/^\s*(?:[\w.]+\s+)?(?:"([^"]+)"|\x60([^\x60]+)\x60)/gm)) {
      imports.push({ specifier: item[1] ?? item[2], line: lineAt(content, offset + (item.index ?? 0)) });
    }
  }
  return imports;
}

function collectJvmImports(content: string, extension: string): ImportRef[] {
  const imports: ImportRef[] = [];
  const regex = extension === ".kt"
    ? /^\s*import\s+([A-Za-z0-9_.*]+)(?:\s+as\s+[A-Za-z0-9_]+)?\s*;?\s*$/gm
    : /^\s*import\s+(static\s+)?([A-Za-z0-9_.*]+);/gm;
  for (const match of content.matchAll(regex)) {
    const isStatic = extension !== ".kt" && Boolean(match[1]);
    const fullName = extension === ".kt" ? match[1] : match[2];
    const specifier = isStatic ? fullName.split(".").slice(0, -1).join(".") : fullName;
    imports.push({ specifier, line: lineAt(content, match.index ?? 0) });
  }
  return imports;
}

function collectCsharpImports(content: string): ImportRef[] {
  const imports: ImportRef[] = [];
  const regex = /^\s*(?:global\s+)?using\s+(?:static\s+)?([A-Za-z0-9_.]+)(?:\s*=\s*([A-Za-z0-9_.]+))?\s*;/gm;
  for (const match of content.matchAll(regex)) {
    imports.push({ specifier: match[2] ?? match[1], line: lineAt(content, match.index ?? 0) });
  }
  return imports;
}

async function resolveJvmOrCsharp(root: string, sourcePath: string, specifier: string, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const relSpec = specifier.replace(/\.\*$/, "").replace(/\./g, path.sep);
  const parts = sourcePath.replace(/\\/g, "/").split("/");
  const candidateBases = [path.resolve(root, relSpec)];
  for (let i = 1; i < parts.length; i++) {
    candidateBases.push(path.resolve(root, ...parts.slice(0, i), relSpec));
  }
  for (const base of candidateBases) {
    for (const ext of [".java", ".kt", ".cs"]) {
      if (await isFile(base + ext, virtualFs)) return { targetPath: toRepoPath(path.relative(root, base + ext)), internal: true };
    }
    if (await isDirectory(base, virtualFs)) {
      const files = (await listDir(base, virtualFs)) ?? [];
      const match = files.find((name) => name.endsWith(".java") || name.endsWith(".kt") || name.endsWith(".cs"));
      if (match) return { targetPath: toRepoPath(path.relative(root, path.join(base, match))), internal: true };
    }
  }
  if (isKnownExternalNamespace(specifier, path.extname(sourcePath).toLowerCase())) return { internal: false };
  return {
    internal: true,
    issue: `Could not resolve internal import ${specifier} from ${sourcePath}.`
  };
}

function isNodeRootEntry(targetPath: string, nodeGlobs: string[], entryFiles: Set<string>): boolean {
  const normalized = targetPath.replace(/\\/g, "/");
  const base = path.posix.basename(normalized).toLowerCase();
  if (!entryFiles.has(base)) return false;
  const targetDir = path.posix.dirname(normalized);
  if (nodeGlobs.length === 0) return true;
  for (const rawGlob of nodeGlobs) {
    const glob = rawGlob.replace(/\\/g, "/").replace(/\/+$/, "");
    const wildcardIdx = glob.search(/[*?[{]/);
    const rootDir = wildcardIdx < 0
      ? path.posix.dirname(glob)
      : glob.slice(0, wildcardIdx).replace(/\/+$/, "");
    if (!rootDir || rootDir === ".") {
      if (targetDir === "." || !targetDir.includes("/")) return true;
      continue;
    }
    if (targetDir === rootDir) return true;
  }
  return false;
}

function isKnownExternalNamespace(specifier: string, extension: string): boolean {
  const lower = specifier.toLowerCase();
  const prefixes = extension === ".cs"
    ? ["system", "microsoft.", "xunit.", "nunit.", "newtonsoft.", "moq.", "fluentassertions.", "serilog.", "automapper.", "dapper.", "azure.", "mediatr.", "polly.", "fluentvalidation.", "npgsql."]
    : ["java.", "javax.", "jdk.", "sun.", "kotlin.", "kotlinx.", "org.junit.", "org.testng.", "org.mockito.", "org.slf4j.", "org.apache.", "org.springframework.", "org.hibernate.", "com.google.", "com.fasterxml.", "com.squareup.", "com.amazonaws.", "io.netty.", "io.ktor.", "io.grpc.", "android.", "androidx."];
  return prefixes.some((prefix) => lower === prefix.replace(/\.$/, "") || lower.startsWith(prefix));
}

async function resolveJs(
  root: string,
  sourcePath: string,
  specifier: string,
  options: ts.CompilerOptions,
  tsApi: typeof import("typescript"),
  virtualFs?: VirtualTreeFs
): Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  const host = virtualFs ? virtualFs.createModuleResolutionHost() : tsApi.sys;
  const resolved = tsApi.resolveModuleName(specifier, path.resolve(root, sourcePath), options, host).resolvedModule;
  if (resolved) {
    const relative = path.relative(root, path.resolve(resolved.resolvedFileName));
    if (!isRepoPath(relative) || relative.split(path.sep).includes("node_modules")) return { internal: false };
    return { targetPath: toRepoPath(relative), internal: true };
  }
  const alias = Object.keys(options.paths ?? {}).some((pattern) => {
    const index = pattern.indexOf("*");
    const prefix = index < 0 ? pattern : pattern.slice(0, index);
    const suffix = index < 0 ? "" : pattern.slice(index + 1);
    return specifier.startsWith(prefix) && specifier.endsWith(suffix);
  });
  const internal = specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("#") || alias;
  return internal
    ? { internal: true, issue: "Could not resolve internal import " + specifier + " from " + sourcePath + "." }
    : { internal: false };
}

async function resolveGo(root: string, sourcePath: string, specifier: string, module: string | undefined, virtualFs?: VirtualTreeFs):
Promise<{ targetPath?: string; internal: boolean; issue?: string }> {
  let relative: string;
  if (module && (specifier === module || specifier.startsWith(module + "/"))) {
    relative = specifier.slice(module.length).replace(/^\/+/, "");
  } else if (specifier.startsWith(".")) {
    relative = path.relative(root, path.resolve(root, path.dirname(sourcePath), specifier));
  } else return { internal: false };
  const directory = path.resolve(root, relative);
  const files = await listDir(directory, virtualFs);
  if (!files) return { internal: true, issue: "Could not resolve internal Go import " + specifier + " from " + sourcePath + "." };
  const file = files.filter((name) => name.endsWith(".go") && !name.endsWith("_test.go")).sort()[0];
  if (!file) return { internal: true, issue: "Go import " + specifier + " has no source file in " + toRepoPath(relative) + "." };
  return { targetPath: toRepoPath(path.relative(root, path.join(directory, file))), internal: true };
}

function buildMappings(graph: ArchitectureGraph, configured: Record<string, string[]>): { mappings: Mapping[]; warnings: string[] } {
  const aliases = new Map<string, Set<string>>();
  const patterns = new Map<string, string[]>();
  const warnings: string[] = [];
  for (const node of graph.nodes.values()) {
    for (const name of [node.id, node.label]) {
      const ids = aliases.get(name) ?? new Set<string>();
      ids.add(node.id);
      aliases.set(name, ids);
    }
    if (node.globs.length) patterns.set(node.id, [...node.globs]);
  }
  for (const [alias, globs] of Object.entries(configured)) {
    const ids = aliases.get(alias);
    if (!ids?.size) { warnings.push("Node mapping " + alias + " does not match a diagram node ID or label."); continue; }
    if (ids.size > 1) { warnings.push("Node mapping " + alias + " matches multiple diagram nodes."); continue; }
    const id = [...ids][0];
    patterns.set(id, [...(patterns.get(id) ?? []), ...globs]);
  }
  return { mappings: [...patterns].map(([nodeId, values]) => ({ nodeId, patterns: [...new Set(values)] })), warnings };
}

function matchNode(file: string, mappings: Mapping[]): { nodeId?: string; issue?: string } {
  const repoPath = toRepoPath(file);
  const matches = mappings.filter((mapping) => mapping.patterns.some((glob) => picomatch.isMatch(repoPath, glob, { dot: true })));
  if (!matches.length) return { issue: "Repository path " + repoPath + " does not match an architecture node mapping." };
  if (matches.length > 1) return { issue: "Repository path " + repoPath + " matches multiple architecture node mappings." };
  return { nodeId: matches[0].nodeId };
}

async function loadCompilerOptions(root: string, api: typeof import("typescript"), virtualFs?: VirtualTreeFs): Promise<ts.CompilerOptions> {
  const fileExists = virtualFs ? (f: string) => virtualFs.fileExists(f) : api.sys.fileExists;
  const readFile = virtualFs ? (f: string) => virtualFs.readTextSync(f) : api.sys.readFile;
  const file = api.findConfigFile(root, fileExists, "tsconfig.json");
  if (!file) return { moduleResolution: api.ModuleResolutionKind.NodeNext, module: api.ModuleKind.NodeNext, allowJs: true, resolveJsonModule: true };
  const read = api.readConfigFile(file, readFile);
  if (read.error) return { moduleResolution: api.ModuleResolutionKind.NodeNext, module: api.ModuleKind.NodeNext, allowJs: true, resolveJsonModule: true };
  const host: ts.ParseConfigHost = virtualFs
    ? {
      useCaseSensitiveFileNames: api.sys.useCaseSensitiveFileNames,
      fileExists: (f) => virtualFs.fileExists(f),
      readFile: (f) => virtualFs.readTextSync(f),
      readDirectory: (dir) => virtualFs.readDirectory(dir)
    }
    : api.sys;
  const parsed = api.parseJsonConfigFileContent(read.config, host, path.dirname(file));
  const mergedOptions: ts.CompilerOptions = { ...parsed.options };
  const references = Array.isArray((read.config as { references?: unknown }).references)
    ? (read.config as { references: Array<{ path?: string }> }).references
    : [];
  if (references.length > 0) {
    const mergedPaths: Record<string, string[]> = { ...(mergedOptions.paths ?? {}) };
    for (const ref of references) {
      if (!ref?.path) continue;
      const refBase = path.resolve(path.dirname(file), ref.path);
      const refConfig = refBase.endsWith(".json") ? refBase : path.join(refBase, "tsconfig.json");
      if (!fileExists(refConfig)) continue;
      const refRead = api.readConfigFile(refConfig, readFile);
      if (refRead.error) continue;
      const refParsed = api.parseJsonConfigFileContent(refRead.config, host, path.dirname(refConfig));
      for (const [alias, targets] of Object.entries(refParsed.options.paths ?? {})) {
        if (!mergedPaths[alias]) {
          const refDir = path.relative(path.dirname(file), refParsed.options.baseUrl ?? path.dirname(refConfig)).replace(/\\/g, "/");
          mergedPaths[alias] = targets.map((t) => (refDir && refDir !== "." ? path.posix.join(refDir, t) : t));
        }
      }
    }
    if (Object.keys(mergedPaths).length > 0) {
      mergedOptions.paths = mergedPaths;
      mergedOptions.baseUrl ??= path.dirname(file);
    }
  }
  return mergedOptions;
}

async function loadGoModule(root: string, virtualFs?: VirtualTreeFs): Promise<string | undefined> {
  const readLocal = async (rel: string): Promise<string> =>
    virtualFs
      ? (virtualFs.readTextSync(path.join(root, rel)) ?? "")
      : fs.readFile(path.join(root, rel), "utf8").catch(() => "");
  const goMod = await readLocal("go.mod");
  const rootMod = /^\s*module\s+([^\s]+)\s*$/m.exec(goMod)?.[1];
  if (rootMod) return rootMod;
  const goWork = await readLocal("go.work");
  if (!goWork) return undefined;
  const firstUse = /^\s*(?:use\s+)?(\.\/[^\s)]+)\s*$/m.exec(goWork)?.[1];
  if (!firstUse) return undefined;
  const subGoMod = await readLocal(path.posix.join(firstUse.replace(/^\.\//, ""), "go.mod"));
  return /^\s*module\s+([^\s]+)\s*$/m.exec(subGoMod)?.[1];
}

function safeDiagramPath(reference: string): string | undefined {
  const file = reference.split("#", 1)[0].replace(/\\/g, "/");
  if (path.posix.isAbsolute(file) || file.split("/").some((part) => part === "..")) return undefined;
  return toRepoPath(file.replace(/^\.\//, ""));
}

function warning(file: string, rule: string, message: string, line?: number): Finding {
  return makeFinding("architecture_drift", file, rule, message, "warning", message, line, "Correct the diagram, import, or node mapping so policy can be evaluated.");
}

function escapeLabel(value: string): string {
  return value.replace(/[\r\n|"]/g, " ").replace(/\s+/g, " ").trim();
}
function isRepoPath(value: string): boolean {
  return value !== ".." && !value.startsWith(".." + path.sep) && !path.isAbsolute(value);
}
async function isFile(value: string, virtualFs?: VirtualTreeFs): Promise<boolean> {
  if (virtualFs) return virtualFs.fileExists(value);
  return fs.stat(value).then((info) => info.isFile(), () => false);
}
async function isDirectory(value: string, virtualFs?: VirtualTreeFs): Promise<boolean> {
  if (virtualFs) return virtualFs.directoryExists(value);
  return fs.stat(value).then((info) => info.isDirectory(), () => false);
}
async function listDir(value: string, virtualFs?: VirtualTreeFs): Promise<string[] | undefined> {
  if (virtualFs) return virtualFs.directoryExists(value) ? virtualFs.readDirectory(value) : undefined;
  return fs.readdir(value).catch(() => undefined);
}
function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) if (source[index] === "\n") line += 1;
  return line;
}
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
