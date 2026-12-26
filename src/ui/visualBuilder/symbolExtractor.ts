import fs from "node:fs/promises";
import path from "node:path";
import { parseArchitectureDiagram } from "../../architecture/diagramParser";
import type { Contract } from "../../contract/schema";

export interface DiscoveredDiagramNode {
  id: string;
  label: string;
  paths: string[];
}

export interface DiscoveredDiagram {
  path: string;
  nodes: DiscoveredDiagramNode[];
}

export async function discoverDiagrams(root: string): Promise<DiscoveredDiagram[]> {
  const results: DiscoveredDiagram[] = [];
  const searchDirs = ["docs", "architecture", ".intent", "."];
  for (const subDir of searchDirs) {
    try {
      const dirPath = path.join(root, subDir);
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isFile() && (entry.name.endsWith(".mmd") || entry.name.endsWith(".drawio") || entry.name.endsWith(".dio"))) {
          const relPath = path.relative(root, path.join(dirPath, entry.name)).replace(/\\/g, "/");
          const nodes: DiscoveredDiagramNode[] = [];
          try {
            const content = await fs.readFile(path.join(dirPath, entry.name), "utf8");
            const graph = parseArchitectureDiagram(relPath, content);
            for (const [id, node] of graph.nodes) {
              const inferred = node.globs && node.globs.length > 0 ? node.globs : [`src/${id.toLowerCase()}/**`];
              nodes.push({ id, label: node.label || id, paths: inferred });
            }
          } catch {
            // ignore parse errors
          }
          results.push({ path: relPath, nodes });
        }
      }
    } catch {
      // ignore missing directory
    }
  }
  return results;
}

export async function discoverFolders(root: string): Promise<string[]> {
  const presets = ["src/**", "test/**", "app/**", "lib/**", "packages/**"];
  const found: string[] = [];
  for (const preset of presets) {
    const base = preset.replace("/**", "");
    try {
      const stat = await fs.stat(path.join(root, base));
      if (stat.isDirectory()) found.push(preset);
    } catch {
      // ignore
    }
  }
  return found.length > 0 ? found : ["src/**", "test/**"];
}

export function extractSymbolsFromText(text: string | undefined): string[] {
  if (!text) return [];
  const symbols = new Set<string>();
  const fnPattern = /(?:function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)|const\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>|class\s+([a-zA-Z_$][a-zA-Z0-9_$]*)|(?:public|private|protected|async|\s)*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\([^)]*\)\s*[{:])/g;
  let match: RegExpExecArray | null;
  while ((match = fnPattern.exec(text)) !== null) {
    const name = match[1] || match[2] || match[3] || match[4];
    if (name && !["if", "for", "while", "switch", "catch", "constructor"].includes(name)) {
      symbols.add(name);
    }
  }
  return [...symbols].slice(0, 15);
}

export function generateAgentPrompt(contract: Contract): string {
  const lines = [
    `TASK INTENT: ${contract.intent}`,
    "",
    "GUARDRAIL CONTRACT (Intent Contract enforced):",
    `- Allowed modification paths: ${contract.scope.modify.join(", ")}`
  ];

  if (contract.scope.read_only.length > 0) {
    lines.push(`- Protected read-only paths (DO NOT MODIFY): ${contract.scope.read_only.join(", ")}`);
  }

  if (contract.scope.modify_symbols && contract.scope.modify_symbols.length > 0) {
    lines.push(`- Allowed functions/symbols: ${contract.scope.modify_symbols.join(", ")} (Edits outside these symbols will be rejected)`);
  }

  if (contract.forbid.length > 0) {
    lines.push("- Forbidden actions:");
    if (contract.forbid.includes("test_weakening")) {
      lines.push("  * NO TEST WEAKENING: Do not delete assertions, downgrade matchers, skip tests, or make tautological tests.");
    }
    if (contract.forbid.includes("new_dependencies")) {
      lines.push("  * NO NEW DEPENDENCIES: Do not add or upgrade packages in package.json or other manifests.");
    }
    if (contract.forbid.includes("high_risk_files")) {
      lines.push("  * NO HIGH-RISK EDITS: Do not touch CI workflows, Dockerfiles, or secrets.");
    }
    if (contract.forbid.includes("architecture_drift")) {
      lines.push(`  * ARCHITECTURE BOUNDARIES: Must strictly conform to ${contract.architecture?.diagram ?? "architecture diagram"}.`);
    }
  }

  lines.push("", "Please implement the requested changes while strictly respecting these boundaries.");
  return lines.join("\n");
}
