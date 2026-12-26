import fs from "node:fs/promises";
import path from "node:path";
import type { ArchitectureGraph, DirectedArchitectureEdge } from "./diagramParser";

export interface NodeMetrics {
  nodeId: string;
  fanIn: number;
  fanOut: number;
  coupling: number;
  inCycle: boolean;
}

export interface ArchDebtEntry {
  rule: string;
  sourceNode: string;
  targetNode: string;
  sourceFile: string;
  targetFile: string;
}

export interface ArchDebtBaseline {
  version: 1;
  generatedAt: string;
  entries: ArchDebtEntry[];
}

export function buildAdjacencyMap(edges: Iterable<DirectedArchitectureEdge>): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    const split = edge.indexOf("->");
    if (split < 0) continue;
    const from = edge.slice(0, split);
    const to = edge.slice(split + 2);
    if (!from || !to) continue;
    let neighbors = adjacency.get(from);
    if (!neighbors) {
      neighbors = new Set();
      adjacency.set(from, neighbors);
    }
    neighbors.add(to);
    if (!adjacency.has(to)) adjacency.set(to, new Set());
  }
  return adjacency;
}

/**
 * Tarjan's strongly connected components algorithm to detect dependency cycles deterministically.
 */
export function findCycles(adjacency: Map<string, Set<string>>): string[][] {
  let index = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const cycles: string[][] = [];

  const nodes = [...adjacency.keys()].sort((a, b) => a.localeCompare(b));

  const strongConnect = (v: string): void => {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    const neighbors = [...(adjacency.get(v) ?? [])].sort((a, b) => a.localeCompare(b));
    for (const w of neighbors) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (true) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1 || (scc.length === 1 && adjacency.get(v)?.has(v))) {
        cycles.push(scc.sort((a, b) => a.localeCompare(b)));
      }
    }
  };

  for (const node of nodes) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles.sort((a, b) => a.join("->").localeCompare(b.join("->")));
}

/**
 * BFS shortest path from `start` to `target` over directed edges.
 * Returns the path `[start, ..., target]` if reachable, or `undefined`.
 */
export function findTransitivePath(
  adjacency: Map<string, Set<string>>,
  start: string,
  target: string
): string[] | undefined {
  if (start === target) return undefined;
  const visited = new Set<string>([start]);
  const queue: Array<{ node: string; path: string[] }> = [{ node: start, path: [start] }];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    const neighbors = [...(adjacency.get(current.node) ?? [])].sort((a, b) => a.localeCompare(b));
    for (const next of neighbors) {
      if (next === target) {
        return [...current.path, next];
      }
      if (!visited.has(next)) {
        visited.add(next);
        queue.push({ node: next, path: [...current.path, next] });
      }
    }
  }
  return undefined;
}

export function findAllTransitivePaths(
  adjacency: Map<string, Set<string>>,
  start: string,
  target: string,
  maxPaths = 5
): string[][] {
  if (start === target || maxPaths <= 0) return [];
  const results: string[][] = [];
  const queue: Array<{ node: string; path: string[] }> = [{ node: start, path: [start] }];
  let head = 0;
  while (head < queue.length && results.length < maxPaths) {
    const current = queue[head++];
    const neighbors = [...(adjacency.get(current.node) ?? [])].sort((a, b) => a.localeCompare(b));
    for (const next of neighbors) {
      if (current.path.includes(next)) continue;
      const nextPath = [...current.path, next];
      if (next === target) {
        results.push(nextPath);
        if (results.length >= maxPaths) break;
      } else if (nextPath.length <= 8) {
        queue.push({ node: next, path: nextPath });
      }
    }
  }
  return results;
}

export function computeNodeMetrics(
  nodeIds: Iterable<string>,
  edges: Iterable<DirectedArchitectureEdge>,
  cycles: string[][]
): Map<string, NodeMetrics> {
  const inDegree = new Map<string, Set<string>>();
  const outDegree = new Map<string, Set<string>>();
  const cycleNodes = new Set(cycles.flat());
  for (const id of nodeIds) {
    inDegree.set(id, new Set());
    outDegree.set(id, new Set());
  }
  for (const edge of edges) {
    const split = edge.indexOf("->");
    if (split < 0) continue;
    const from = edge.slice(0, split);
    const to = edge.slice(split + 2);
    if (!from || !to || from === to) continue;
    if (!outDegree.has(from)) outDegree.set(from, new Set());
    if (!inDegree.has(to)) inDegree.set(to, new Set());
    outDegree.get(from)!.add(to);
    inDegree.get(to)!.add(from);
  }
  const metrics = new Map<string, NodeMetrics>();
  const allIds = new Set([...inDegree.keys(), ...outDegree.keys()]);
  for (const nodeId of allIds) {
    const fanIn = inDegree.get(nodeId)?.size ?? 0;
    const fanOut = outDegree.get(nodeId)?.size ?? 0;
    const total = fanIn + fanOut;
    metrics.set(nodeId, {
      nodeId,
      fanIn,
      fanOut,
      coupling: total === 0 ? 0 : Number((fanOut / total).toFixed(2)),
      inCycle: cycleNodes.has(nodeId)
    });
  }
  return metrics;
}

export function findStaleDiagramEdges(
  graph: ArchitectureGraph,
  observedEdges: Set<DirectedArchitectureEdge>
): DirectedArchitectureEdge[] {
  const stale: DirectedArchitectureEdge[] = [];
  for (const edge of graph.allowedEdges) {
    if (!observedEdges.has(edge)) stale.push(edge);
  }
  return stale.sort((a, b) => a.localeCompare(b));
}

export function debtKey(entry: ArchDebtEntry): string {
  // JSON array encoding eliminates delimiter collisions when names/paths contain `|`.
  return JSON.stringify([
    entry.rule,
    entry.sourceNode,
    entry.targetNode,
    entry.sourceFile.replace(/\\/g, "/"),
    entry.targetFile.replace(/\\/g, "/")
  ]);
}

export async function readDebtBaseline(root: string, baselinePath: string): Promise<ArchDebtBaseline | undefined> {
  const resolved = path.resolve(root, baselinePath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  try {
    const raw = await fs.readFile(resolved, "utf8");
    const parsed = JSON.parse(raw) as Partial<ArchDebtBaseline>;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.entries)) {
      return {
        version: 1,
        generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : new Date().toISOString(),
        entries: parsed.entries.filter((entry): entry is ArchDebtEntry =>
          Boolean(
            entry &&
            typeof entry.rule === "string" &&
            typeof entry.sourceNode === "string" &&
            typeof entry.targetNode === "string" &&
            typeof entry.sourceFile === "string" &&
            typeof entry.targetFile === "string"
          )
        )
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export async function writeDebtBaseline(root: string, baselinePath: string, entries: ArchDebtEntry[]): Promise<string> {
  const resolved = path.resolve(root, baselinePath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Unsafe debt baseline path: ${baselinePath}`);
  }
  const deduped = [...new Map(entries.map((entry) => [debtKey(entry), entry])).values()]
    .sort((a, b) => debtKey(a).localeCompare(debtKey(b)));
  const payload: ArchDebtBaseline = {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries: deduped
  };
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return resolved;
}

export async function freezeDebtEntry(root: string, baselinePath: string, entry: ArchDebtEntry): Promise<string> {
  const existing = await readDebtBaseline(root, baselinePath);
  const entries = [...(existing?.entries ?? []), entry];
  return writeDebtBaseline(root, baselinePath, entries);
}
