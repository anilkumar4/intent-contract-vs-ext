import path from "node:path";
import picomatch from "picomatch";
import type { ArchitectureGraph, DirectedArchitectureEdge } from "../../architecture/diagramParser";
import {
  buildAdjacencyMap,
  computeNodeMetrics,
  debtKey,
  findAllTransitivePaths,
  findCycles,
  findStaleDiagramEdges,
  findTransitivePath,
  readDebtBaseline,
  type ArchDebtEntry
} from "../../architecture/graphAnalysis";
import { toRepoPath } from "../../util/paths";
import { makeFinding } from "../finding";
import type { Contract, Finding } from "../types";
import type { ArchitectureAnalysis, ArchitectureViolation, Mapping, ResolvedImportEdge } from "./types";

export function buildMappings(graph: ArchitectureGraph, configured: Record<string, string[]>): { mappings: Mapping[]; warnings: string[] } {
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

export function matchNode(file: string, mappings: Mapping[]): { nodeId?: string; issue?: string } {
  const repoPath = toRepoPath(file);
  const matches = mappings.filter((mapping) => mapping.patterns.some((glob) => picomatch.isMatch(repoPath, glob, { dot: true })));
  if (!matches.length) return { issue: "Repository path " + repoPath + " does not match an architecture node mapping." };
  if (matches.length > 1) return { issue: "Repository path " + repoPath + " matches multiple architecture node mappings." };
  return { nodeId: matches[0].nodeId };
}

export function matchesNodeOrPath(nodeId: string, filePath: string, pattern: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return (nodeId === pattern || picomatch.isMatch(nodeId, pattern, { dot: true })) ||
    picomatch.isMatch(normalized, pattern, { dot: true }) ||
    normalized.includes(`/${pattern}/`) ||
    normalized.startsWith(`${pattern}/`);
}

export function isNodeRootEntry(targetPath: string, nodeGlobs: string[], entryFiles: Set<string>): boolean {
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

export function archWarning(file: string, rule: string, message: string, line?: number): Finding {
  return makeFinding("architecture_drift", file, rule, message, "warning", message, line, "Correct the diagram, import, or node mapping so policy can be evaluated.");
}

export function safeDiagramPath(reference: string): string | undefined {
  const file = reference.split("#", 1)[0].replace(/\\/g, "/");
  if (path.posix.isAbsolute(file) || file.split("/").some((part) => part === "..")) return undefined;
  return toRepoPath(file.replace(/^\.\//, ""));
}

export async function applyGraphRulesAndDebt(
  root: string,
  contract: Contract,
  contractFile: string,
  isFullRepoAudit: boolean,
  result: ArchitectureAnalysis,
  observedEdgeSet: Set<DirectedArchitectureEdge>,
  edgeWitness: Map<DirectedArchitectureEdge, ResolvedImportEdge>,
  nodeFileRep: Map<string, string>,
  candidateViolations: Array<{ finding: Finding; violation: ArchitectureViolation; debtEntry: ArchDebtEntry }>
): Promise<void> {
  const architecture = contract.architecture!;
  const adjacency = buildAdjacencyMap(observedEdgeSet);
  const cycles = findCycles(adjacency);
  const metrics = computeNodeMetrics(result.graph.nodes.keys(), observedEdgeSet, cycles);

  // Transitive forbid_edges check (matches node IDs or globs + multi-path attribution).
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
        const detail: ArchitectureViolation = { sourceNode: fromNode, targetNode: toNode, sourceFile, targetFile, line, rule: "transitive_forbidden_edge" };
        candidateViolations.push({
          violation: detail,
          debtEntry: { rule: "transitive_forbidden_edge", sourceNode: fromNode, targetNode: toNode, sourceFile, targetFile },
          finding: makeFinding(
            "architecture_drift", sourceFile, "transitive_forbidden_edge", chain.join("->"), "error", message, line,
            `Break the transitive dependency chain: ${chain.join(" → ")}.`, `${fromNode}~>${toNode}`
          )
        });
      }
    }
  }

  // Cycle detection (Tarjan's SCC).
  if (architecture.rules?.no_cycles) {
    for (const cycle of cycles) {
      const firstEdge = `${cycle[0]}->${cycle[1]}` as DirectedArchitectureEdge;
      const witness = edgeWitness.get(firstEdge);
      const sourceFile = witness?.sourceFile ?? contractFile;
      const targetFile = witness?.targetFile ?? cycle[1];
      const line = witness?.line ?? 1;
      const label = [...cycle, cycle[0]].join(" → ");
      const detail: ArchitectureViolation = { sourceNode: cycle[0], targetNode: cycle[1], sourceFile, targetFile, line, rule: "architecture_cycle" };
      candidateViolations.push({
        violation: detail,
        debtEntry: { rule: "architecture_cycle", sourceNode: cycle[0], targetNode: cycle[1], sourceFile, targetFile },
        finding: makeFinding(
          "architecture_drift", sourceFile, "architecture_cycle", label, "error",
          `Circular dependency cycle detected: ${label}.`, line,
          "Invert or extract shared contracts to break the strongly connected cycle.", `cycle:${cycle.join(",")}`
        )
      });
    }
  }

  // max_fan_out check.
  if (architecture.rules?.max_fan_out !== undefined) {
    const limit = architecture.rules.max_fan_out;
    for (const metric of metrics.values()) {
      if (metric.fanOut <= limit) continue;
      const message = `Architecture Coupling Warning: Module \`${metric.nodeId}\` has fan-out ${metric.fanOut} (max allowed: ${limit}).`;
      const detail: ArchitectureViolation = { sourceNode: metric.nodeId, targetNode: `fan_out>${limit}`, sourceFile: contractFile, targetFile: metric.nodeId, line: 1, rule: "max_fan_out" };
      candidateViolations.push({
        violation: detail,
        debtEntry: { rule: "max_fan_out", sourceNode: metric.nodeId, targetNode: `fan_out>${limit}`, sourceFile: contractFile, targetFile: metric.nodeId },
        finding: makeFinding(
          "architecture_drift", contractFile, "max_fan_out", `fanOut=${metric.fanOut}`, "error", message, 1,
          `Reduce outgoing dependencies from "${metric.nodeId}" to ${limit} or fewer.`, `fan_out:${metric.nodeId}`
        )
      });
    }
  }

  // Debt ratchet filtering (.intent/arch-debt.json).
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
      result.findings.push(archWarning(
        architecture.diagram ?? contractFile,
        "stale_diagram_edge",
        `Stale diagram edge: ${stale.replace("->", " → ")} has no observed imports in the repository.`
      ));
    }
  }

  result.cycles = cycles;
  result.staleEdges = staleEdges;
  result.metrics = metrics;
  result.frozenViolations = frozenViolations;
  result.resolvedDebt = resolvedDebt;
}
