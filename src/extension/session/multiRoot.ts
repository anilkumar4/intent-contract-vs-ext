import { detectFindingsForWorkspaceDetailed } from "../../detectors";
import type { Contract } from "../../contract/schema";
import { diffTrees } from "../../git/diff";
import { createWorkingTreeSnapshot, type SnapshotMode } from "../../git/snapshot";
import { ensurePolicyBaselineRef, policyTreeHash } from "../../runtime/contracts";
import { readSession } from "../../state/session";
import { filterActiveFindings, readCodeownersEntries, readWaiversForContract } from "../../state/waivers";
import { loadContractFromBaseline } from "../helpers";
import type { RepoControllerState } from "./types";

/**
 * Checks a background workspace repository without mutating the active editor UI,
 * keeping `controller.repos` live across simultaneous multi-root workspaces.
 */
export async function checkSingleRepoState(
  repoRoot: string,
  previousState: RepoControllerState | undefined,
  snapshotMode: SnapshotMode = "fast"
): Promise<RepoControllerState | undefined> {
  const savedSession = await readSession(repoRoot).catch(() => undefined);
  if (!savedSession) return undefined;

  const pinnedSession = (
    previousState?.session &&
    previousState.session.baselineTreeHash === savedSession.baselineTreeHash &&
    previousState.session.originalBaselineRef === savedSession.originalBaselineRef
  )
    ? previousState.session
    : await ensurePolicyBaselineRef(repoRoot, savedSession);

  const contract: Contract = (
    previousState?.session && previousState.contract &&
    policyTreeHash(previousState.session) === policyTreeHash(pinnedSession) &&
    previousState.session.activeContract === pinnedSession.activeContract
  )
    ? previousState.contract
    : await loadContractFromBaseline(repoRoot, pinnedSession);

  const activePolicyTree = policyTreeHash(pinnedSession);
  const currentTreeHash = await createWorkingTreeSnapshot(repoRoot, contract.scope.read_only, { mode: snapshotMode });
  const diff = await diffTrees(repoRoot, activePolicyTree, currentTreeHash);
  const detailed = await detectFindingsForWorkspaceDetailed(repoRoot, activePolicyTree, diff, contract, pinnedSession.activeContract);
  const waivers = await readWaiversForContract(repoRoot, contract.allow_exceptions);
  const codeowners = contract.exceptions?.require_approver_codeowners ? await readCodeownersEntries(repoRoot) : undefined;
  filterActiveFindings(detailed.findings, waivers, Date.now(), contract, codeowners);

  return {
    root: repoRoot,
    session: pinnedSession,
    contract,
    findings: detailed.findings,
    changes: diff.changes,
    waivers,
    codeowners,
    architectureAnalysis: (contract.architecture && contract.forbid.includes("architecture_drift"))
      ? detailed.architectureAnalysis
      : undefined
  };
}
