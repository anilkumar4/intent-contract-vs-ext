export interface ArchitectureNode {
  id: string;
  label: string;
  globs: string[];
  group?: string;
}

export interface ArchitectureGroup {
  id: string;
  label: string;
  nodeIds: string[];
}

export type DirectedArchitectureEdge = `${string}->${string}`;

export interface ArchitectureGraph {
  nodes: Map<string, ArchitectureNode>;
  allowedEdges: Set<DirectedArchitectureEdge>;
  groups?: ArchitectureGroup[];
}

export class DiagramParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiagramParseError";
  }
}

export function nodeFromLabel(id: string, rawLabel: string): ArchitectureNode {
  const label = cleanDiagramLabel(rawLabel);
  const globs: string[] = [];
  const displayLabel = label.replace(/\[([^\]]+)\]/g, (whole, candidate: string) => {
    const glob = candidate.trim();
    if (looksLikeGlob(glob)) {
      globs.push(glob.replace(/\\/g, "/"));
      return " ";
    }
    return whole;
  }).replace(/\s+/g, " ").trim();
  return { id, label: displayLabel || id, globs: [...new Set(globs)] };
}

export function cleanDiagramLabel(value: string): string {
  return decodeXmlText(value)
    .replace(/<br\s*\/?\s*>/gi, " ")
    .replace(/<\/?(?:b|strong|i|em|span|div|p|html)[^>]*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^["']|["']$/g, "")
    .trim();
}

export function looksLikeGlob(value: string): boolean {
  return value.includes("/") || value.includes("\\") || value.includes("*") || value.startsWith(".");
}

export function addNode(graph: ArchitectureGraph, node: ArchitectureNode): void {
  const existing = graph.nodes.get(node.id);
  if (!existing) {
    graph.nodes.set(node.id, node);
    return;
  }
  graph.nodes.set(node.id, {
    id: node.id,
    label: existing.label === existing.id && node.label !== node.id ? node.label : existing.label,
    globs: [...new Set([...existing.globs, ...node.globs])],
    ...((existing.group ?? node.group) ? { group: existing.group ?? node.group } : {})
  });
}

export function addEdge(graph: ArchitectureGraph, from: string, to: string): void {
  if (!graph.nodes.has(from)) addNode(graph, nodeFromLabel(from, from));
  if (!graph.nodes.has(to)) addNode(graph, nodeFromLabel(to, to));
  graph.allowedEdges.add((from + "->" + to) as DirectedArchitectureEdge);
}

export function mergeGraphs(graphs: ArchitectureGraph[]): ArchitectureGraph {
  const result = emptyGraph();
  const groupMap = new Map<string, ArchitectureGroup>();
  for (const graph of graphs) {
    for (const node of graph.nodes.values()) addNode(result, node);
    for (const edge of graph.allowedEdges) result.allowedEdges.add(edge);
    for (const group of graph.groups ?? []) {
      const existing = groupMap.get(group.id);
      if (!existing) {
        groupMap.set(group.id, { id: group.id, label: group.label, nodeIds: [...group.nodeIds] });
      } else {
        existing.nodeIds = [...new Set([...existing.nodeIds, ...group.nodeIds])];
      }
    }
  }
  if (groupMap.size > 0) result.groups = [...groupMap.values()];
  return result;
}

export function emptyGraph(): ArchitectureGraph {
  return { nodes: new Map(), allowedEdges: new Set() };
}

export function stripMermaidComment(line: string): string {
  return line.replace(/%%.*$/, "");
}

export function splitArguments(value: string): string[] {
  const result: string[] = [];
  let current = "";
  let quote = "";
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote) {
      current += character;
      escaped = true;
      continue;
    }
    if ((character === '"' || character === "'") && (!quote || quote === character)) quote = quote ? "" : character;
    if (character === "," && !quote) {
      result.push(current.trim());
      current = "";
    } else {
      current += character;
    }
  }
  if (current.trim()) result.push(current.trim());
  return result;
}

export function unquote(value: string): string {
  return value.trim().replace(/^["']|["']$/g, "").trim();
}

export function parseXmlAttributes(source: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const match of source.matchAll(pattern)) attributes[match[1]] = decodeXmlText(match[2] ?? match[3] ?? "");
  return attributes;
}

export function decodeXmlText(value: string): string {
  return value
    .replace(/&#x([\da-f]+);/gi, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, number: string) => String.fromCodePoint(Number(number)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}

export function markdownSlug(heading: string): string {
  return heading.toLowerCase().replace(/<[^>]*>/g, "").replace(/[\x60*_~]/g, "")
    .trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
