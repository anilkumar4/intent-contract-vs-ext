import * as vscode from "vscode";
import type { Contract } from "../../contract/schema";
import { renderArchitectureDriftDiagram, type ArchitectureAnalysis, type ArchitectureViolation } from "../../detectors/architectureDrift";
import type { ContractSession } from "../../state/session";

export interface ArchitectureInspectorContext {
  root: string | undefined;
  session: ContractSession | undefined;
  contract: Contract | undefined;
  analysis: ArchitectureAnalysis | undefined;
  diagramPath: string | undefined;
}

export interface InspectorNodePayload {
  id: string;
  label: string;
  globs: string[];
  group?: string;
  fanIn: number;
  fanOut: number;
  coupling: number;
  inCycle: boolean;
  inbound: string[];
  outbound: string[];
}

export interface InspectorStatePayload {
  hasSession: boolean;
  hasArchConfig: boolean;
  hasForbid: boolean;
  contractName: string;
  contractIntent: string;
  diagramPath: string;
  mermaidSrc: string;
  theme: "dark" | "default";
  nodes: InspectorNodePayload[];
  allowedEdges: string[];
  observedEdges: string[];
  staleEdges: string[];
  cycles: string[][];
  violations: ArchitectureViolation[];
  frozenViolations: ArchitectureViolation[];
  resolvedDebtCount: number;
  debtBaselinePath: string;
}

export function buildInspectorPayload(ctx: ArchitectureInspectorContext): InspectorStatePayload {
  const hasSession = Boolean(ctx.session && ctx.contract);
  const hasArchConfig = Boolean(
    ctx.contract?.architecture?.diagram ||
    ctx.contract?.architecture?.layers?.length ||
    ctx.contract?.architecture?.forbid_edges?.length ||
    ctx.contract?.architecture?.rules
  );
  const hasForbid = Boolean(ctx.contract?.forbid.includes("architecture_drift"));
  const analysis = ctx.analysis;
  const violations = analysis?.violations ?? [];
  const allowedEdges = [...(analysis?.graph.allowedEdges ?? [])].sort();
  const observedEdges = analysis?.observedEdges ?? [];
  const staleEdges = analysis?.staleEdges ?? [];
  const cycles = analysis?.cycles ?? [];
  const metricsMap = analysis?.metrics;
  const diagramPath = ctx.diagramPath ?? ctx.contract?.architecture?.diagram ?? "";

  const inboundMap = new Map<string, string[]>();
  const outboundMap = new Map<string, string[]>();
  const allEdges = new Set([...allowedEdges, ...observedEdges]);
  for (const edge of allEdges) {
    const split = edge.indexOf("->");
    if (split < 0) continue;
    const from = edge.slice(0, split);
    const to = edge.slice(split + 2);
    const out = outboundMap.get(from) ?? [];
    if (!out.includes(to)) out.push(to);
    outboundMap.set(from, out);
    const inc = inboundMap.get(to) ?? [];
    if (!inc.includes(from)) inc.push(from);
    inboundMap.set(to, inc);
  }

  const cycleNodes = new Set(cycles.flat());
  const nodes: InspectorNodePayload[] = analysis
    ? [...analysis.graph.nodes.values()].map((node) => {
      const mapped = ctx.contract?.architecture?.node_mappings?.[node.id] ?? node.globs;
      const m = metricsMap?.get(node.id);
      return {
        id: node.id,
        label: node.label || node.id,
        globs: mapped.length > 0 ? mapped : [`src/${node.id.toLowerCase()}/**`],
        ...(node.group ? { group: node.group } : {}),
        fanIn: m?.fanIn ?? (inboundMap.get(node.id)?.length ?? 0),
        fanOut: m?.fanOut ?? (outboundMap.get(node.id)?.length ?? 0),
        coupling: m?.coupling ?? 0,
        inCycle: m?.inCycle ?? cycleNodes.has(node.id),
        inbound: (inboundMap.get(node.id) ?? []).sort(),
        outbound: (outboundMap.get(node.id) ?? []).sort()
      };
    })
    : [];

  const mermaidSrc = analysis && diagramPath && nodes.length > 0
    ? renderArchitectureDriftDiagram(analysis.graph, violations, diagramPath)
    : "";

  const colorTheme = vscode.window.activeColorTheme;
  const isDark = !colorTheme || colorTheme.kind === vscode.ColorThemeKind.Dark || colorTheme.kind === vscode.ColorThemeKind.HighContrast;

  return {
    hasSession,
    hasArchConfig,
    hasForbid,
    contractName: ctx.contract?.name ?? "",
    contractIntent: ctx.contract?.intent ?? "",
    diagramPath,
    mermaidSrc,
    theme: isDark ? "dark" : "default",
    nodes,
    allowedEdges,
    observedEdges,
    staleEdges,
    cycles,
    violations,
    frozenViolations: analysis?.frozenViolations ?? [],
    resolvedDebtCount: analysis?.resolvedDebt?.length ?? 0,
    debtBaselinePath: ctx.contract?.architecture?.debt_baseline ?? ".intent/arch-debt.json"
  };
}
