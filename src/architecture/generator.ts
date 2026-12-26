import fs from "node:fs/promises";
import path from "node:path";
import {
  extractImportsForFile,
  loadArchResolutionContext,
  resolveImportForFile,
  SOURCE_EXTENSIONS
} from "../detectors/architectureDrift";
import { gitText } from "../git/cli";

export interface SuggestedLayer {
  name: string;
  globs: string[];
  can_depend_on: string[];
}

export interface GeneratedArchitecture {
  format: "mermaid" | "drawio";
  content: string;
  nodes: Array<{ id: string; label: string; glob: string; files: number }>;
  edges: Array<{ from: string; to: string; count: number }>;
  suggestedLayers: SuggestedLayer[];
}

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "out", "build", "coverage",
  ".vscode-test", ".venv", "target", ".next", "vendor", "__pycache__", "bin", "obj"
]);

const TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?|spec)\/|(?:\.(?:test|spec)|_test)\.[a-z0-9]+$/i;

export async function generateArchitectureFromCode(
  root: string,
  options: { format?: "mermaid" | "drawio"; depth?: number; excludeTests?: boolean } = {}
): Promise<GeneratedArchitecture> {
  const format = options.format ?? "mermaid";
  const depth = Math.max(1, Math.min(5, Math.floor(options.depth ?? 2)));
  const excludeTests = options.excludeTests ?? true;
  const repoFiles = await listSourceFiles(root, excludeTests);
  const archCtx = await loadArchResolutionContext(root);

  const fileGroups = new Map<string, number>();
  const groupForFile = (repoPath: string): string => {
    const normalized = repoPath.replace(/\\/g, "/");
    const dir = path.posix.dirname(normalized);
    if (dir === "." || !dir) return "root";
    const segments = dir.split("/").filter(Boolean);
    if (
      options.depth === undefined &&
      segments.length >= 2 &&
      (segments[0] === "packages" || segments[0] === "apps" || segments[0] === "services" || segments[0] === "libs")
    ) {
      return `${segments[0]}/${segments[1]}`;
    }
    return segments.slice(0, depth).join("/");
  };

  for (const file of repoFiles) {
    const group = groupForFile(file);
    fileGroups.set(group, (fileGroups.get(group) ?? 0) + 1);
  }

  const edgeCounts = new Map<string, number>();
  for (const file of repoFiles) {
    const abs = path.join(root, file);
    let content: string;
    try {
      const stat = await fs.stat(abs);
      if (!stat.isFile() || stat.size > 1024 * 1024) continue;
      content = await fs.readFile(abs, "utf8");
    } catch {
      continue;
    }
    const sourceGroup = groupForFile(file);
    const imports = extractImportsForFile(file, content, archCtx.typescript);
    for (const imp of imports) {
      const resolved = await resolveImportForFile(
        root,
        file,
        imp.specifier,
        imp.fallbackSpecifier,
        archCtx.compilerOptions,
        archCtx.goModule,
        archCtx.typescript
      );
      if (!resolved.internal || !resolved.targetPath) continue;
      const targetGroup = groupForFile(resolved.targetPath);
      if (!targetGroup || targetGroup === sourceGroup) continue;
      if (!fileGroups.has(targetGroup)) continue;
      const key = `${sourceGroup}->${targetGroup}`;
      edgeCounts.set(key, (edgeCounts.get(key) ?? 0) + 1);
    }
  }

  const sortedGroups = [...fileGroups.entries()].sort(([a], [b]) => a.localeCompare(b));
  const idMap = new Map<string, string>();
  const nodes = sortedGroups.map(([group, files]) => {
    const id = sanitizeNodeId(group, idMap);
    const glob = group === "root" ? "*" : `${group}/**`;
    const label = group;
    idMap.set(group, id);
    return { id, label, glob, files };
  });

  const edges = [...edgeCounts.entries()]
    .map(([key, count]) => {
      const split = key.indexOf("->");
      return { from: key.slice(0, split), to: key.slice(split + 2), count };
    })
    .sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const outgoingByGroup = new Map<string, string[]>();
  for (const edge of edges) {
    const list = outgoingByGroup.get(edge.from) ?? [];
    if (!list.includes(edge.to)) list.push(edge.to);
    outgoingByGroup.set(edge.from, list);
  }

  const suggestedLayers: SuggestedLayer[] = topologicalSortLayers(
    nodes.map((node) => ({
      name: node.id,
      globs: [node.glob],
      can_depend_on: (outgoingByGroup.get(node.label) ?? [])
        .map((targetLabel) => idMap.get(targetLabel))
        .filter((id): id is string => Boolean(id))
        .sort()
    }))
  );

  const content = format === "drawio"
    ? renderDrawio(nodes, edges, idMap)
    : renderMermaid(nodes, edges, idMap);

  return { format, content, nodes, edges, suggestedLayers };
}

function renderMermaid(
  nodes: Array<{ id: string; label: string; glob: string }>,
  edges: Array<{ from: string; to: string; count: number }>,
  idMap: Map<string, string>
): string {
  const lines = [
    "%% Generated deterministically by Intent Contract (zero LLM)",
    "flowchart LR"
  ];
  for (const node of nodes) {
    lines.push(`  ${node.id}["${node.label} [${node.glob}]"]`);
  }
  for (const edge of edges) {
    const fromId = idMap.get(edge.from);
    const toId = idMap.get(edge.to);
    if (!fromId || !toId) continue;
    lines.push(`  ${fromId} --> ${toId}`);
  }
  return `${lines.join("\n")}\n`;
}

function renderDrawio(
  nodes: Array<{ id: string; label: string; glob: string }>,
  edges: Array<{ from: string; to: string; count: number }>,
  idMap: Map<string, string>
): string {
  const cols = Math.max(1, Math.ceil(Math.sqrt(nodes.length)));
  const cells: string[] = [
    `<mxCell id="0"/>`,
    `<mxCell id="1" parent="0"/>`
  ];
  nodes.forEach((node, index) => {
    const col = index % cols;
    const row = Math.floor(index / cols);
    const x = 40 + col * 240;
    const y = 40 + row * 120;
    const label = escapeXml(`${node.label} [${node.glob}]`);
    cells.push(
      `<mxCell id="${node.id}" value="${label}" style="rounded=1;whiteSpace=wrap;html=1;" vertex="1" parent="1">` +
      `<mxGeometry x="${x}" y="${y}" width="180" height="60" as="geometry"/></mxCell>`
    );
  });
  edges.forEach((edge, index) => {
    const fromId = idMap.get(edge.from);
    const toId = idMap.get(edge.to);
    if (!fromId || !toId) return;
    cells.push(
      `<mxCell id="edge_${index}" edge="1" parent="1" source="${fromId}" target="${toId}" style="endArrow=block;html=1;">` +
      `<mxGeometry relative="1" as="geometry"/></mxCell>`
    );
  });
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<mxfile host="intent-contract">`,
    `  <diagram name="Architecture">`,
    `    <mxGraphModel>`,
    `      <root>`,
    ...cells.map((line) => `        ${line}`),
    `      </root>`,
    `    </mxGraphModel>`,
    `  </diagram>`,
    `</mxfile>`,
    ""
  ].join("\n");
}

function sanitizeNodeId(group: string, existing: Map<string, string>): string {
  const base = group.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(\d)/, "_$1").replace(/^_+|_+$/g, "") || "root";
  const used = new Set(existing.values());
  let candidate = base;
  let n = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`;
  }
  return candidate;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function topologicalSortLayers(layers: SuggestedLayer[]): SuggestedLayer[] {
  const byName = new Map(layers.map((l) => [l.name, l]));
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const ordered: SuggestedLayer[] = [];
  const visit = (name: string): void => {
    if (visited.has(name) || visiting.has(name)) return;
    const layer = byName.get(name);
    if (!layer) return;
    visiting.add(name);
    for (const dep of layer.can_depend_on) visit(dep);
    visiting.delete(name);
    visited.add(name);
    ordered.push(layer);
  };
  for (const layer of [...layers].sort((a, b) => a.name.localeCompare(b.name))) {
    visit(layer.name);
  }
  return ordered;
}

async function listSourceFiles(root: string, excludeTests: boolean): Promise<string[]> {
  const raw = await gitText(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]).catch(() => "");
  const discovered = [...new Set(raw.split("\0").map((entry) => entry.trim().replace(/\\/g, "/")).filter(Boolean))];
  if (discovered.length > 0) {
    return discovered.filter((file) => {
      if (!SOURCE_EXTENSIONS.has(path.posix.extname(file).toLowerCase())) return false;
      if (excludeTests && TEST_FILE_RE.test(file)) return false;
      return !file.split("/").some((part) => SKIP_DIRS.has(part));
    }).sort();
  }
  const collected: string[] = [];
  await walkDir(root, root, collected, excludeTests);
  return collected.sort();
}

async function walkDir(root: string, dir: string, out: string[], excludeTests: boolean): Promise<void> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDir(root, full, out, excludeTests);
    } else if (entry.isFile()) {
      const rel = path.relative(root, full).replace(/\\/g, "/");
      if (excludeTests && TEST_FILE_RE.test(rel)) continue;
      if (SOURCE_EXTENSIONS.has(path.posix.extname(rel).toLowerCase())) {
        out.push(rel);
      }
    }
  }
}
