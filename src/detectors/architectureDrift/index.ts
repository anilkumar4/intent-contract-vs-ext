import fs from "node:fs/promises";
import path from "node:path";
import { parseArchitectureDiagram, type DirectedArchitectureEdge } from "../../architecture/diagramParser";
import type { ArchDebtEntry } from "../../architecture/graphAnalysis";
import { indexTreeImports } from "../../architecture/graphIndex";
import { loadTypeScriptApi } from "../../util/typescriptLoader";
import { gitBuffer, gitText, readBlobsBatch } from "../../git/cli";
import type { VirtualTreeFs } from "../../git/virtualTree";
import { makeFinding } from "../finding";
import type { Contract, Finding, ParsedDiff } from "../types";
import { applyGraphRulesAndDebt, archWarning, buildMappings, isNodeRootEntry, matchesNodeOrPath, matchNode, safeDiagramPath } from "./evaluators";
import { extractImportsForFile } from "./imports";
import { loadCompilerOptions, loadGoModule, resolveImportForFile } from "./resolvers";
import {
  emptyAnalysis,
  MAX_AUDIT_FILE_BYTES,
  MAX_DIAGRAM_BYTES,
  SOURCE_EXTENSIONS,
  type ArchitectureAnalysis,
  type ArchitectureViolation,
  type ImportRef,
  type ResolvedImportEdge
} from "./types";

export { SOURCE_EXTENSIONS, type ArchitectureAnalysis, type ArchitectureViolation, type ImportRef, type ResolvedImportEdge } from "./types";
export { extractImportsForFile } from "./imports";
export { loadArchResolutionContext, resolveImportForFile } from "./resolvers";
export { renderArchitectureDriftDiagram } from "./renderer";

export async function detectArchitectureDrift(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile = ".intent/contract.yaml",
  resolutionRoot = root
): Promise<Finding[]> {
  return (await analyzeArchitectureDrift(root, policyTree, diff, contract, contractFile, resolutionRoot)).findings;
}

export async function analyzeArchitectureDrift(
  root: string,
  policyTree: string,
  diff: ParsedDiff,
  contract: Contract,
  contractFile = ".intent/contract.yaml",
  resolutionRoot = root,
  virtualFs?: VirtualTreeFs
): Promise<ArchitectureAnalysis> {
  const architecture = contract.architecture;
  if (!architecture || !contract.forbid.includes("architecture_drift")) {
    return emptyAnalysis();
  }
  const files: Array<{ file: string; content: string }> = [];
  for (const change of diff.changes) {
    if (change.status !== "M" && change.status !== "A" && change.status !== "R") continue;
    const sourcePath = change.newFile ?? change.file;
    const extension = path.extname(sourcePath).toLowerCase();
    if (change.afterContent === undefined || !SOURCE_EXTENSIONS.has(extension)) continue;
    files.push({ file: sourcePath, content: change.afterContent });
  }
  return evaluateArchitectureFiles(root, policyTree, files, contract, contractFile, resolutionRoot, false, virtualFs);
}

/**
 * Full-repository architecture audit reading tracked (and snapshotted) source files from `policyTree`
 * so audits of non-HEAD refs never leak dirty working-tree files.
 */
export async function auditArchitecture(
  root: string,
  policyTree: string,
  contract: Contract,
  contractFile = ".intent/policy.yaml",
  resolutionRoot = root
): Promise<ArchitectureAnalysis> {
  if (!contract.architecture) return emptyAnalysis();
  const treeRaw = await gitText(root, ["ls-tree", "-r", "-z", policyTree]).catch(() => "");
  const entries: Array<{ file: string; blobSha: string }> = [];
  for (const record of treeRaw.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [, type, blobSha] = record.slice(0, tab).split(" ");
    if (type !== "blob" || !blobSha) continue;
    const repoFile = record.slice(tab + 1).replace(/\\/g, "/");
    if (!SOURCE_EXTENSIONS.has(path.extname(repoFile).toLowerCase())) continue;
    if (repoFile.split("/").some((part) => ["node_modules", "dist", "out", ".git", "target", ".venv"].includes(part))) continue;
    entries.push({ file: repoFile, blobSha });
  }
  const files: Array<{ file: string; content: string }> = [];
  if (entries.length > 0) {
    const blobs = await readBlobsBatch(root, entries.map((e) => e.blobSha), MAX_AUDIT_FILE_BYTES);
    for (const entry of entries) {
      const buf = blobs.get(entry.blobSha);
      if (!buf || buf.includes(0)) continue;
      files.push({ file: entry.file, content: buf.toString("utf8") });
    }
  } else {
    const raw = await gitText(root, ["ls-files", "-z"]).catch(() => "");
    for (const repoFile of raw.split("\0").map((entry) => entry.trim()).filter(Boolean)) {
      if (!SOURCE_EXTENSIONS.has(path.extname(repoFile).toLowerCase())) continue;
      const normalized = repoFile.replace(/\\/g, "/");
      if (normalized.split("/").some((part) => ["node_modules", "dist", "out", ".git"].includes(part))) continue;
      try {
        const abs = path.join(resolutionRoot, repoFile);
        const stat = await fs.stat(abs);
        if (!stat.isFile() || stat.size > MAX_AUDIT_FILE_BYTES) continue;
        files.push({ file: normalized, content: await fs.readFile(abs, "utf8") });
      } catch {
        continue;
      }
    }
  }
  return evaluateArchitectureFiles(root, policyTree, files, contract, contractFile, resolutionRoot, true);
}

export async function evaluateArchitectureFiles(
  root: string,
  policyTree: string,
  files: Array<{ file: string; content: string }>,
  contract: Contract,
  contractFile: string,
  resolutionRoot: string,
  isFullRepoAudit: boolean,
  virtualFs?: VirtualTreeFs
): Promise<ArchitectureAnalysis> {
  const result = emptyAnalysis();
  const architecture = contract.architecture;
  if (!architecture) return result;

  if (architecture.diagram) {
    const diagramPath = safeDiagramPath(architecture.diagram);
    if (!diagramPath) {
      result.findings.push(archWarning(architecture.diagram, "diagram_path", "Architecture diagram path must stay inside the repository."));
      return result;
    }
    try {
      const blob = await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + diagramPath]);
      if (blob.byteLength > MAX_DIAGRAM_BYTES) throw new Error("diagram exceeds 5 MiB");
      result.graph = parseArchitectureDiagram(architecture.diagram, blob.toString("utf8"));
    } catch (error) {
      result.findings.push(archWarning(diagramPath, "diagram_unavailable", "Could not read or parse architecture diagram from the policy baseline: " + (error instanceof Error ? error.message : String(error))));
      return result;
    }
  }

  for (const layer of architecture.layers ?? []) {
    if (!result.graph.nodes.has(layer.name)) {
      result.graph.nodes.set(layer.name, { id: layer.name, label: layer.name, globs: [...layer.globs] });
    } else {
      const existing = result.graph.nodes.get(layer.name)!;
      existing.globs = [...new Set([...existing.globs, ...layer.globs])];
    }
    for (const target of layer.can_depend_on ?? []) {
      result.graph.allowedEdges.add(`${layer.name}->${target}` as DirectedArchitectureEdge);
    }
  }

  if (!result.graph.nodes.size) {
    result.findings.push(archWarning(architecture.diagram ?? contractFile, "diagram_empty", "Architecture configuration contains no recognized nodes or layers."));
    return result;
  }

  const mappingResult = buildMappings(result.graph, architecture.node_mappings ?? {});
  result.findings.push(...mappingResult.warnings.map((message) => archWarning(contractFile, "node_mapping", message)));
  const warningMessages = new Set(result.findings.map((finding) => finding.message));

  const typescript = await loadTypeScriptApi();
  const compilerOptions = await loadCompilerOptions(resolutionRoot, typescript, virtualFs);
  const goModule = await loadGoModule(resolutionRoot, virtualFs);

  const observedEdgeSet = new Set<DirectedArchitectureEdge>();
  const fileEdges: ResolvedImportEdge[] = [];
  const edgeWitness = new Map<DirectedArchitectureEdge, ResolvedImportEdge>();
  const candidateViolations: Array<{ finding: Finding; violation: ArchitectureViolation; debtEntry: ArchDebtEntry }> = [];
  const nodeFileRep = new Map<string, string>();
  const globsByNode = new Map(mappingResult.mappings.map((m) => [m.nodeId, m.patterns]));

  const needsFullGraph = !isFullRepoAudit && Boolean(
    architecture.rules?.no_cycles ||
    architecture.rules?.max_fan_out !== undefined ||
    (architecture.forbid_edges ?? []).some((rule) => rule.transitive)
  );
  const overrideMap = new Map(files.map((item) => [item.file.replace(/\\/g, "/"), item.content]));
  const changedFilesSet = new Set(overrideMap.keys());
  const workItems: Array<{ file: string; imports: ImportRef[]; isChanged: boolean }> = [];

  if (needsFullGraph) {
    try {
      const indexed = await indexTreeImports(
        root, policyTree, SOURCE_EXTENSIONS,
        (repoPath, content) => extractImportsForFile(repoPath, content, typescript),
        overrideMap
      );
      for (const item of indexed.files) {
        workItems.push({ file: item.file, imports: item.imports, isChanged: changedFilesSet.has(item.file) });
      }
    } catch {
      for (const item of files) {
        const sourcePath = item.file.replace(/\\/g, "/");
        workItems.push({ file: sourcePath, imports: extractImportsForFile(sourcePath, item.content, typescript), isChanged: true });
      }
    }
  } else {
    for (const item of files) {
      const sourcePath = item.file.replace(/\\/g, "/");
      workItems.push({ file: sourcePath, imports: extractImportsForFile(sourcePath, item.content, typescript), isChanged: true });
    }
  }

  for (const item of workItems) {
    if (!item.imports.length) continue;
    const sourcePath = item.file;
    const sourceNode = matchNode(sourcePath, mappingResult.mappings);
    if (sourceNode.nodeId && !nodeFileRep.has(sourceNode.nodeId)) nodeFileRep.set(sourceNode.nodeId, sourcePath);

    for (const imported of item.imports) {
      const resolved = await resolveImportForFile(resolutionRoot, sourcePath, imported.specifier, imported.fallbackSpecifier, compilerOptions, goModule, typescript, virtualFs);
      if (resolved.issue) {
        if (item.isChanged && !warningMessages.has(resolved.issue)) {
          warningMessages.add(resolved.issue);
          result.findings.push(archWarning(sourcePath, "import_resolution", resolved.issue, imported.line));
        }
        continue;
      }
      if (!resolved.internal || !resolved.targetPath) continue;
      const witness: ResolvedImportEdge = { sourceFile: sourcePath, targetFile: resolved.targetPath, line: imported.line, specifier: imported.specifier };
      if (item.isChanged || isFullRepoAudit) fileEdges.push(witness);

      const targetNode = matchNode(resolved.targetPath, mappingResult.mappings);
      if (targetNode.nodeId && !nodeFileRep.has(targetNode.nodeId)) nodeFileRep.set(targetNode.nodeId, resolved.targetPath);
      const mappingIssue = sourceNode.issue ?? targetNode.issue;
      if (mappingIssue) {
        if (item.isChanged && !isFullRepoAudit && !warningMessages.has(mappingIssue)) {
          warningMessages.add(mappingIssue);
          result.findings.push(archWarning(sourcePath, "node_mapping", mappingIssue, imported.line));
        }
        continue;
      }
      if (!sourceNode.nodeId || !targetNode.nodeId || sourceNode.nodeId === targetNode.nodeId) continue;

      const sourceId = sourceNode.nodeId;
      const targetId = targetNode.nodeId;
      const edge = `${sourceId}->${targetId}` as DirectedArchitectureEdge;
      observedEdgeSet.add(edge);
      if (!edgeWitness.has(edge) || item.isChanged) edgeWitness.set(edge, witness);
      if (!item.isChanged && !isFullRepoAudit) continue;

      const directForbidden = (architecture.forbid_edges ?? []).find((rule) =>
        !rule.transitive && matchesNodeOrPath(sourceId, sourcePath, rule.from) && matchesNodeOrPath(targetId, resolved.targetPath!, rule.to)
      );
      if (directForbidden) {
        const reasonSuffix = directForbidden.reason ? ` (${directForbidden.reason})` : "";
        const detail: ArchitectureViolation = { sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath, line: imported.line, rule: "forbidden_edge" };
        candidateViolations.push({
          violation: detail,
          debtEntry: { rule: "forbidden_edge", sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath },
          finding: makeFinding(
            "architecture_drift", sourcePath, "forbidden_edge", JSON.stringify(detail), "error",
            `Architectural Drift: Forbidden dependency \`${sourceId}\` (\`${sourcePath}\`) → \`${targetId}\` (\`${resolved.targetPath}\`)${reasonSuffix}.`,
            imported.line, "Remove this forbidden import or update the architecture policy.", `${sourceId}->${targetId}:${resolved.targetPath}`
          )
        });
      }

      if (architecture.rules?.public_api_only?.enabled) {
        const entryFiles = new Set(architecture.rules.public_api_only.entry_files.map((e) => e.toLowerCase()));
        if (!isNodeRootEntry(resolved.targetPath, globsByNode.get(targetId) ?? [], entryFiles)) {
          const detail: ArchitectureViolation = { sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath, line: imported.line, rule: "public_api_bypass" };
          candidateViolations.push({
            violation: detail,
            debtEntry: { rule: "public_api_bypass", sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath },
            finding: makeFinding(
              "architecture_drift", sourcePath, "public_api_bypass", JSON.stringify(detail), "error",
              `Public API Violation: \`${sourcePath}\` bypasses \`${targetId}\` public entrypoint and imports internal file \`${resolved.targetPath}\` (allowed entry files: ${[...entryFiles].join(", ")}).`,
              imported.line, `Import from a root public entrypoint (${[...entryFiles].join(", ")}) of "${targetId}" instead.`, `${sourceId}=>${targetId}:${resolved.targetPath}`
            )
          });
        }
      }

      if (architecture.default_policy === "deny_unlisted_edges" && !result.graph.allowedEdges.has(edge)) {
        const sourceLabel = result.graph.nodes.get(sourceId)?.label ?? sourceId;
        const targetLabel = result.graph.nodes.get(targetId)?.label ?? targetId;
        const allowed = [...new Set(
          [...result.graph.allowedEdges]
            .filter((value) => value.startsWith(sourceId + "->"))
            .map((value) => result.graph.nodes.get(value.slice(sourceId.length + 2))?.label ?? value.slice(sourceId.length + 2))
        )].sort().join(", ") || "none";
        const refLabel = architecture.diagram ?? contractFile;
        const detail: ArchitectureViolation = { sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath, line: imported.line, rule: "unlisted_edge" };
        candidateViolations.push({
          violation: detail,
          debtEntry: { rule: "unlisted_edge", sourceNode: sourceId, targetNode: targetId, sourceFile: sourcePath, targetFile: resolved.targetPath },
          finding: makeFinding(
            "architecture_drift", sourcePath, "unlisted_edge", JSON.stringify(detail), "error",
            "Architectural Drift: Module `" + sourceLabel + "` (`" + sourcePath + "`) imports from `" + targetLabel + "` (`" + resolved.targetPath + "`), which violates `" + refLabel + "` (allowed outgoing dependencies from `" + sourceLabel + "`: `" + allowed + "`).",
            imported.line, "Add an explicit " + sourceLabel + " → " + targetLabel + " arrow to the baseline diagram/layers, or remove the import.", `${sourceId}->${targetId}:${resolved.targetPath}`
          )
        });
      }
    }
  }

  await applyGraphRulesAndDebt(root, contract, contractFile, isFullRepoAudit, result, observedEdgeSet, edgeWitness, nodeFileRep, candidateViolations);
  result.observedEdges = [...observedEdgeSet].sort((a, b) => a.localeCompare(b));
  result.fileEdges = fileEdges;
  return result;
}
