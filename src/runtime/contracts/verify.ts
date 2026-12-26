import { loadEffectiveContractFromTree } from "../../contract/loader";
import { detectFindingsForWorkspaceDetailed } from "../../detectors";
import { gitBuffer, gitText } from "../../git/cli";
import { diffTrees } from "../../git/diff";
import { createIndexCandidateTree, createRevisionCandidateTree, createWorkingTreeSnapshot } from "../../git/snapshot";
import { loadVirtualTreeFs } from "../../git/virtualTree";
import { formatFindingsForAgent } from "../../state/formatViolations";
import { readSession } from "../../state/session";
import { writeViolationSummary } from "../../state/violations";
import { filterActiveFindings, readCodeownersEntries, readWaiversForContract } from "../../state/waivers";
import { ensurePolicyBaselineRef } from "./lifecycle";
import { normalizeContractPath, policyTreeHash, type VerificationOptions, type VerificationResult } from "./types";

export async function verifyIntentContract(
  root: string,
  options: VerificationOptions = {}
): Promise<VerificationResult> {
  const totalStart = Date.now();
  if (options.index && options.revision) throw new Error("--index and --revision cannot be used together.");
  let session = await readSession(root);
  if (session) session = await ensurePolicyBaselineRef(root, session);
  if ((options.index || options.revision) && !session) {
    throw new Error("--index and --revision require an active Intent Contract session.");
  }
  let policyTree: string;
  if (options.base) {
    policyTree = (await gitText(root, ["rev-parse", "--verify", options.base + "^{tree}"])).trim();
  } else if (session) {
    policyTree = policyTreeHash(session);
  } else {
    policyTree = (await gitText(root, ["rev-parse", "--verify", "HEAD^{tree}"])).trim();
  }

  const contractFile = options.contractPath
    ? normalizeContractPath(options.contractPath, root)
    : session?.activeContract;
  if (!contractFile) throw new Error("No active contract. Start one or pass --contract <path>.");
  const contractYaml = (await gitBuffer(root, ["cat-file", "blob", policyTree + ":" + contractFile])).toString("utf8");
  const effective = await loadEffectiveContractFromTree(root, policyTree, contractFile, contractYaml);
  const contract = effective.contract;

  const snapshotStart = Date.now();
  const currentTree = options.index
    ? await createIndexCandidateTree(root, policyTree, session?.headSha ?? null)
    : options.revision
      ? await createRevisionCandidateTree(
        root,
        policyTree,
        session?.headSha ?? null,
        (await gitText(root, ["rev-parse", "--verify", "--end-of-options", options.revision + "^{commit}"])).trim()
      )
      : await createWorkingTreeSnapshot(root, contract.scope.read_only, { mode: options.snapshotMode });
  const snapshotMs = Date.now() - snapshotStart;

  const diffStart = Date.now();
  const diff = await diffTrees(root, policyTree, currentTree);
  const diffMs = Date.now() - diffStart;

  const detectStart = Date.now();
  const needsVirtualTree = Boolean((options.index || options.revision) && contract.architecture && contract.forbid.includes("architecture_drift"));
  const virtualFs = needsVirtualTree ? await loadVirtualTreeFs(root, currentTree) : undefined;
  const detailed = await detectFindingsForWorkspaceDetailed(root, policyTree, diff, contract, contractFile, root, virtualFs);
  const allFindings = detailed.findings;
  const architectureAnalysis = detailed.architectureAnalysis;
  const detectMs = Date.now() - detectStart;

  const waivers = await readWaiversForContract(root, contract.allow_exceptions);
  const codeowners = contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(root) : undefined;
  const findings = filterActiveFindings(allFindings, waivers, Date.now(), contract, codeowners);
  const isSideEffectFree = Boolean(options.base || options.index || options.revision);
  if (!isSideEffectFree) {
    try {
      await writeViolationSummary(root, allFindings, waivers, contract, codeowners);
    } catch {
      // Ignore if directory cannot be written
    }
  }
  const errorCount = findings.filter((finding) => finding.severity === "error").length;
  const warningCount = findings.filter((finding) => finding.severity === "warning").length;
  return {
    passed: errorCount === 0,
    errorCount,
    warningCount,
    findings,
    allFindings,
    waivers,
    remediationInstructions: formatFindingsForAgent(findings),
    diff,
    contract,
    policyTree,
    currentTree,
    architectureAnalysis,
    timings: { snapshotMs, diffMs, detectMs, totalMs: Date.now() - totalStart }
  };
}
