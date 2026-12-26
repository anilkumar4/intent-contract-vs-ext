import {
  type ArchitectureGraph,
  type ArchitectureGroup,
  type ArchitectureNode,
  DiagramParseError,
  addEdge,
  addNode,
  cleanDiagramLabel,
  emptyGraph,
  markdownSlug,
  mergeGraphs,
  nodeFromLabel,
  splitArguments,
  stripMermaidComment,
  unquote
} from "./utils";

export function parseMarkdownMermaid(reference: string, markdown: string): ArchitectureGraph {
  const anchor = reference.includes("#") ? reference.slice(reference.indexOf("#") + 1) : "";
  const blocks: string[] = [];
  let sectionLevel = 0;
  let inSection = !anchor;
  let foundAnchor = !anchor;
  let inFence = false;
  let mermaidFence = false;
  let fenceChar = "";
  let fenceLength = 0;
  let block: string[] = [];

  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!inFence && heading) {
      const level = heading[1].length;
      if (inSection && sectionLevel > 0 && level <= sectionLevel) inSection = false;
      if (!inSection && anchor && markdownSlug(heading[2]) === anchor.toLowerCase()) {
        inSection = true;
        sectionLevel = level;
        foundAnchor = true;
      }
      continue;
    }

    if (!inFence) {
      const opening = /^\s*((?:~{3,}|\x60{3,}))\s*([\w-]+)?\s*$/.exec(line);
      if (!opening) continue;
      inFence = true;
      fenceChar = opening[1][0];
      fenceLength = opening[1].length;
      mermaidFence = (opening[2] ?? "").toLowerCase() === "mermaid";
      block = [];
      continue;
    }

    const closing = /^\s*((?:~+|\x60+))\s*$/.exec(line);
    if (closing && closing[1][0] === fenceChar && closing[1].length >= fenceLength) {
      if (mermaidFence && inSection) blocks.push(block.join("\n"));
      inFence = false;
      mermaidFence = false;
      continue;
    }
    if (mermaidFence) block.push(line);
  }

  if (inFence && mermaidFence && inSection) blocks.push(block.join("\n"));
  if (anchor && !foundAnchor) {
    throw new DiagramParseError("Markdown heading anchor #" + anchor + " was not found in " + reference.split("#")[0] + ".");
  }
  if (blocks.length === 0) throw new DiagramParseError("No Mermaid code block was found in " + reference + ".");
  return mergeGraphs(blocks.map(parseMermaid));
}

export function parseMermaid(source: string): ArchitectureGraph {
  const graph = emptyGraph();
  const lines = source.split(/\r?\n/);
  const hasFlowchart = lines.some((line) => /^\s*(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b/i.test(stripMermaidComment(line)));
  const hasC4 = /\bC4(?:Context|Container|Component|Dynamic|Deployment)\b/i.test(source);
  if (!hasFlowchart && !hasC4) {
    throw new DiagramParseError("Expected a Mermaid flowchart, graph, or C4 diagram.");
  }

  parseC4(source, graph);
  if (!hasFlowchart) return graph;

  const edgePattern = /<-->|<-\.->|<==>|<--|<-\.-|<-\.|<==|-->|-\.->|-.-x|==>|---|-\.--|--|==/g;
  const subgraphStack: ArchitectureGroup[] = [];
  const groups: ArchitectureGroup[] = [];
  const recordNodeInGroups = (node: ArchitectureNode): void => {
    const activeGroup = subgraphStack.at(-1);
    if (!activeGroup) return;
    if (!activeGroup.nodeIds.includes(node.id)) activeGroup.nodeIds.push(node.id);
    if (!node.group) node.group = activeGroup.id;
  };
  for (const originalLine of lines) {
    const line = stripMermaidComment(originalLine).trim();
    if (!line || /^\s*(?:flowchart|graph)\s+/i.test(line)) continue;
    const subgraphMatch = /^subgraph\s+([A-Za-z_][\w-]*)(?:\s*\["?([^"\]]+)"?\])?/i.exec(line)
      ?? /^subgraph\s+"?([^"{}\r\n]+)"?$/i.exec(line);
    if (subgraphMatch) {
      const rawId = subgraphMatch[1].trim();
      const label = cleanDiagramLabel(subgraphMatch[2] ?? rawId) || rawId;
      const groupId = rawId.replace(/[^\w-]/g, "_") || `group_${groups.length + 1}`;
      const group: ArchitectureGroup = { id: groupId, label, nodeIds: [] };
      groups.push(group);
      subgraphStack.push(group);
      continue;
    }
    if (/^end\s*$/i.test(line)) {
      subgraphStack.pop();
      continue;
    }
    if (/^(?:direction|classDef|class|style|linkStyle|click|accTitle|accDescr|%%|---)\b/i.test(line)) continue;
    const matches = [...line.matchAll(edgePattern)];
    if (matches.length === 0) {
      const node = parseFlowNode(line);
      if (node) {
        recordNodeInGroups(node);
        addNode(graph, node);
      }
      continue;
    }

    const segments: string[] = [];
    let start = 0;
    for (const match of matches) {
      const index = match.index ?? 0;
      segments.push(line.slice(start, index));
      start = index + match[0].length;
    }
    segments.push(line.slice(start));
    const nodes = segments.map(parseFlowNode);
    for (const node of nodes) {
      if (node) {
        recordNodeInGroups(node);
        addNode(graph, node);
      }
    }
    for (let index = 0; index < matches.length; index += 1) {
      const left = nodes[index];
      const right = nodes[index + 1];
      if (!left || !right) continue;
      const operator = matches[index][0];
      const isUndirected = operator === "---" || operator === "--" || operator === "==" || operator === "-.--";
      const isBidirectional = operator === "<-->" || operator === "<-.->" || operator === "<==>" || isUndirected;
      if (operator.startsWith("<")) addEdge(graph, right.id, left.id);
      else addEdge(graph, left.id, right.id);
      if (isBidirectional) {
        if (operator.startsWith("<")) addEdge(graph, left.id, right.id);
        else addEdge(graph, right.id, left.id);
      }
    }
  }
  if (groups.length > 0) {
    graph.groups = [...(graph.groups ?? []), ...groups];
  }
  return graph;
}

function parseC4(source: string, graph: ArchitectureGraph): void {
  const boundaryFunctions = new Set(["System_Boundary", "Container_Boundary", "Component_Boundary", "Enterprise_Boundary"]);
  const nodeFunctions = new Set([
    "Person", "Person_Ext", "System", "System_Ext", "SystemDb", "SystemDb_Ext",
    "SystemQueue", "SystemQueue_Ext", "Container", "Container_Ext", "ContainerDb",
    "ContainerDb_Ext", "ContainerQueue", "ContainerQueue_Ext", "Container_Boundary",
    "Component", "Component_Ext", "ComponentDb", "ComponentDb_Ext", "ComponentQueue",
    "ComponentQueue_Ext", "System_Boundary", "Component_Boundary", "Enterprise_Boundary",
    "Deployment_Node", "Deployment_Node_Ext", "Deployment_Node_L", "Deployment_Node_R",
    "Deployment_Node_U", "Deployment_Node_D"
  ]);
  const groups: ArchitectureGroup[] = [];
  const boundaryStack: ArchitectureGroup[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const line = stripMermaidComment(rawLine).trim();
    if (!line) continue;
    const call = /\b([A-Za-z_]\w*)\s*\(([^()]*)\)/.exec(line);
    if (call) {
      const functionName = call[1];
      const args = splitArguments(call[2]);
      if (boundaryFunctions.has(functionName) && args.length >= 2) {
        const id = unquote(args[0]);
        const label = unquote(args[1]) || id;
        if (id) {
          const group: ArchitectureGroup = { id, label, nodeIds: [] };
          groups.push(group);
          if (line.includes("{")) boundaryStack.push(group);
          addNode(graph, nodeFromLabel(id, label));
        }
        continue;
      }
      if (nodeFunctions.has(functionName) && args.length >= 2) {
        const id = unquote(args[0]);
        const label = unquote(args[1]);
        if (id) {
          const node = nodeFromLabel(id, label || id);
          const activeBoundary = boundaryStack.at(-1);
          if (activeBoundary) {
            node.group = activeBoundary.id;
            if (!activeBoundary.nodeIds.includes(id)) activeBoundary.nodeIds.push(id);
          }
          addNode(graph, node);
        }
        continue;
      }
      if (/^(?:Rel|Rel_Back|Rel_U|Rel_D|Rel_L|Rel_R|BiRel)$/.test(functionName) && args.length >= 2) {
        const first = unquote(args[0]);
        const second = unquote(args[1]);
        if (first && second) {
          if (functionName === "Rel_Back") addEdge(graph, second, first);
          else addEdge(graph, first, second);
          if (functionName === "BiRel") addEdge(graph, second, first);
        }
      }
    }
    if (line === "}" || line.endsWith("}")) {
      boundaryStack.pop();
    }
  }
  if (groups.length > 0) {
    graph.groups = [...(graph.groups ?? []), ...groups];
  }
}

function parseFlowNode(segment: string): ArchitectureNode | undefined {
  const value = segment.trim().replace(/^\|[^|]*\|\s*/, "").replace(/\s*:::.*$/, "").trim();
  if (!value || value.startsWith("&")) return undefined;
  const id = /^([A-Za-z_][\w-]*)/.exec(value)?.[1];
  if (!id) return undefined;
  const remainder = value.slice(id.length).trimStart();
  const label = readShapeLabel(remainder);
  return nodeFromLabel(id, label === undefined ? id : cleanDiagramLabel(label));
}

function readShapeLabel(value: string): string | undefined {
  const pairs: Array<[string, string]> = [["[", "]"], ["(", ")"], ["{", "}"]];
  const pair = pairs.find(([open]) => value.startsWith(open));
  const doubleParentheses = value.startsWith("((");
  const doubleBraces = value.startsWith("{{");
  const custom = value.startsWith(">") && value.includes("[");
  if (!pair && !doubleParentheses && !doubleBraces && !custom) return undefined;
  const open = custom ? "[" : doubleParentheses ? "((" : doubleBraces ? "{{" : pair?.[0] ?? "";
  const close = custom ? "]" : doubleParentheses ? "))" : doubleBraces ? "}}" : pair?.[1] ?? "";
  const start = custom ? value.indexOf("[") + 1 : open.length;
  let depth = doubleParentheses || doubleBraces ? 2 : 1;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (character === open[0]) depth += 1;
    else if (character === close[0]) {
      depth -= 1;
      if (depth === 0) return value.slice(start, index);
    }
  }
  return value.slice(start).replace(/["']$/, "");
}
