import type { ArchitectureGraph } from "../../architecture/diagramParser";
import type { ArchitectureViolation } from "./types";

function escapeLabel(value: string): string {
  return value.replace(/[\r\n|"]/g, " ").replace(/\s+/g, " ").trim();
}

export function renderArchitectureDriftDiagram(
  graph: ArchitectureGraph,
  violations: ArchitectureViolation[],
  diagramPath: string
): string {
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
