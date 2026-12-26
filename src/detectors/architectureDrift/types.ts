import type { ArchitectureGraph, DirectedArchitectureEdge } from "../../architecture/diagramParser";
import type { ArchDebtEntry, NodeMetrics } from "../../architecture/graphAnalysis";
import type { Finding } from "../types";

export const MAX_DIAGRAM_BYTES = 5 * 1024 * 1024;
export const MAX_AUDIT_FILE_BYTES = 1 * 1024 * 1024;
export const JS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);
export const JVM_EXTENSIONS = new Set([".java", ".kt"]);
export const CSHARP_EXTENSIONS = new Set([".cs"]);
export const RUST_EXTENSIONS = new Set([".rs"]);
export const SOURCE_EXTENSIONS = new Set([
  ...JS_EXTENSIONS, ".py", ".go", ...JVM_EXTENSIONS, ...CSHARP_EXTENSIONS, ...RUST_EXTENSIONS
]);

export interface ImportRef {
  specifier: string;
  line: number;
  fallbackSpecifier?: string;
}

export interface Mapping {
  nodeId: string;
  patterns: string[];
}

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

export function emptyAnalysis(): ArchitectureAnalysis {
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
