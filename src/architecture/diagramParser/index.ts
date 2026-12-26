import { parseDrawio, parseDrawioSvg } from "./drawio";
import { parseMarkdownMermaid, parseMermaid } from "./mermaid";
import { type ArchitectureGraph, DiagramParseError } from "./utils";

export {
  type ArchitectureGraph,
  type ArchitectureGroup,
  type ArchitectureNode,
  type DirectedArchitectureEdge,
  DiagramParseError
} from "./utils";
export { parseDrawio } from "./drawio";
export { parseMarkdownMermaid, parseMermaid } from "./mermaid";

export function parseArchitectureDiagram(filePath: string, source: string): ArchitectureGraph {
  const normalized = filePath.toLowerCase();
  if (normalized.endsWith(".drawio.svg")) return parseDrawioSvg(source);
  if (normalized.endsWith(".drawio") || normalized.endsWith(".dio")) return parseDrawio(source);
  if (normalized.endsWith(".mmd")) return parseMermaid(source);
  if (/\.md(?:#.*)?$/i.test(normalized)) return parseMarkdownMermaid(filePath, source);
  throw new DiagramParseError("Unsupported architecture diagram format: " + filePath);
}
