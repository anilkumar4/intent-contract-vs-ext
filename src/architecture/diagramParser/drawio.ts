import { inflateRawSync } from "node:zlib";
import {
  type ArchitectureGraph,
  type ArchitectureGroup,
  DiagramParseError,
  addEdge,
  addNode,
  cleanDiagramLabel,
  decodeXmlText,
  emptyGraph,
  errorMessage,
  nodeFromLabel,
  parseXmlAttributes
} from "./utils";

const MAX_EXPANDED_DIAGRAM_BYTES = 5 * 1024 * 1024;

export function parseDrawio(source: string): ArchitectureGraph {
  if (/<\s*!DOCTYPE|<\s*!ENTITY/i.test(source)) {
    throw new DiagramParseError("Draw.io XML with DTD or entity declarations is not supported.");
  }
  let xml = source;
  if (hasCompressedDiagram(xml)) {
    try {
      xml = expandCompressedDiagrams(xml);
    } catch (error) {
      throw new DiagramParseError("Could not decompress Draw.io diagram: " + errorMessage(error));
    }
  }
  const embedded = extractDrawioCompressedPayload(xml);
  if (embedded) {
    try {
      xml = inflateDrawioPayload(embedded);
    } catch (error) {
      throw new DiagramParseError("Could not decompress Draw.io diagram: " + errorMessage(error));
    }
  }
  if (!/<(?:mxfile|mxGraphModel)\b/i.test(xml)) {
    throw new DiagramParseError("Draw.io XML does not contain an mxfile or mxGraphModel root.");
  }

  const graph = emptyGraph();
  const stack: Array<{ name: string; value?: string; id?: string }> = [];
  const swimlaneGroups = new Map<string, ArchitectureGroup>();
  const nodeParents = new Map<string, string>();
  const tags = xml.match(/<!--[\s\S]*?-->|<\?[^>]*\?>|<!\[CDATA\[[\s\S]*?\]\]>|<[^>]+>/g) ?? [];
  for (const tag of tags) {
    if (tag.startsWith("<!--") || tag.startsWith("<?") || tag.startsWith("<![CDATA[")) continue;
    if (tag.startsWith("</")) {
      const name = /^<\/\s*([^\s>]+)/.exec(tag)?.[1];
      if (!name) continue;
      const index = stack.map((item) => item.name).lastIndexOf(name);
      if (index >= 0) stack.splice(index);
      continue;
    }
    if (tag.startsWith("<!")) continue;
    const name = /^<\s*([^\s/>]+)/.exec(tag)?.[1];
    if (!name) continue;
    const attrs = parseXmlAttributes(tag.slice(name.length + 1));
    const parent = stack.at(-1);
    const value = attrs.value ?? attrs.label ?? parent?.value;
    const id = attrs.id ?? parent?.id;
    if (name === "mxCell" && id) {
      if (attrs.vertex === "1") {
        const label = cleanDiagramLabel(value ?? "");
        const node = nodeFromLabel(id, label || id);
        if (attrs.parent && attrs.parent !== "0" && attrs.parent !== "1") {
          nodeParents.set(id, attrs.parent);
        }
        if (/(?:^|;)(?:swimlane|container=1)/i.test(attrs.style ?? "")) {
          swimlaneGroups.set(id, { id, label: node.label, nodeIds: [] });
        }
        addNode(graph, node);
      } else if (attrs.edge === "1" && attrs.source && attrs.target) {
        const style = attrs.style ?? "";
        const startArrow = /(?:^|;)startArrow=([^;]*)/i.exec(style)?.[1]?.toLowerCase();
        const endArrow = /(?:^|;)endArrow=([^;]*)/i.exec(style)?.[1]?.toLowerCase();
        const hasExplicitArrowStyle = /(?:^|;)(?:startArrow|endArrow)=/i.test(style);
        const hasStartArrow = Boolean(startArrow && startArrow !== "none");
        const hasEndArrow = Boolean(endArrow && endArrow !== "none");
        if (hasExplicitArrowStyle && !hasStartArrow && !hasEndArrow) continue;
        if (hasStartArrow && !hasEndArrow) {
          addEdge(graph, attrs.target, attrs.source);
        } else {
          addEdge(graph, attrs.source, attrs.target);
          if (hasStartArrow && hasEndArrow) {
            addEdge(graph, attrs.target, attrs.source);
          }
        }
      }
    }
    if (!tag.endsWith("/>")) stack.push({ name, value, id });
  }
  for (const [nodeId, parentId] of nodeParents) {
    const group = swimlaneGroups.get(parentId);
    if (!group) continue;
    if (!group.nodeIds.includes(nodeId)) group.nodeIds.push(nodeId);
    const node = graph.nodes.get(nodeId);
    if (node && !node.group) node.group = parentId;
  }
  if (swimlaneGroups.size > 0) {
    graph.groups = [...(graph.groups ?? []), ...swimlaneGroups.values()];
  }
  return graph;
}

export function parseDrawioSvg(source: string): ArchitectureGraph {
  if (/<\s*!DOCTYPE|<\s*!ENTITY/i.test(source)) {
    throw new DiagramParseError("Draw.io SVG with DTD or entity declarations is not supported.");
  }
  const tags = source.match(/<[^>]+>/g) ?? [];
  for (const tag of tags) {
    const attrs = parseXmlAttributes(tag.slice(1));
    const content = attrs.content;
    if (content && /mxfile|mxGraphModel/i.test(content)) return parseDrawio(content);
  }
  const encodedXml = /&lt;(?:mxfile|mxGraphModel)\b[\s\S]*?&gt;[\s\S]*?&lt;\/(?:mxfile|mxGraphModel)&gt;/i.exec(source)?.[0];
  if (encodedXml) return parseDrawio(decodeXmlText(encodedXml));
  throw new DiagramParseError("The SVG does not contain embedded Draw.io XML.");
}

function extractDrawioCompressedPayload(source: string): string | undefined {
  const match = /<diagram\b[^>]*>([\s\S]*?)<\/diagram\s*>/i.exec(source);
  const content = match?.[1]?.trim();
  return content && !/<mxGraphModel\b/i.test(content) ? content : undefined;
}

function hasCompressedDiagram(source: string): boolean {
  return [...source.matchAll(/<diagram\b[^>]*>([\s\S]*?)<\/diagram\s*>/gi)]
    .some((match) => {
      const content = match[1].trim();
      return content.length > 0 && !/<(?:mxGraphModel|mxfile)\b/i.test(content);
    });
}

function expandCompressedDiagrams(source: string): string {
  let expandedBytes = Buffer.byteLength(source, "utf8");
  return source.replace(/(<diagram\b[^>]*>)([\s\S]*?)(<\/diagram\s*>)/gi, (whole, open: string, body: string, close: string) => {
    const content = body.trim();
    if (!content || /<(?:mxGraphModel|mxfile)\b/i.test(content)) return whole;
    const replacement = open + inflateDrawioPayload(content) + close;
    expandedBytes += Buffer.byteLength(replacement, "utf8") - Buffer.byteLength(whole, "utf8");
    if (expandedBytes > MAX_EXPANDED_DIAGRAM_BYTES) {
      throw new Error("expanded diagram exceeds 5 MiB");
    }
    return replacement;
  });
}

function inflateDrawioPayload(payload: string): string {
  const inflated = inflateRawSync(Buffer.from(payload.replace(/\s+/g, ""), "base64"), {
    maxOutputLength: MAX_EXPANDED_DIAGRAM_BYTES
  }).toString("utf8");
  return decodeURIComponent(inflated);
}
