import {
  getActiveContract,
  previewOutOfScopeRevert,
  revertIntentFile,
  revertOutOfScopeFilesDetailed,
  startIntentContract,
  stopIntentContract,
  verifyIntentContract,
  type CheckTimings,
  type ContractSummary,
  type OutOfScopePreview,
  type RevertOutOfScopeResult,
  type VerificationOptions,
  type VerificationResult
} from "../runtime/contracts";
import type { SnapshotMode } from "../git/snapshot";
import { SessionManager, type RepoSessionState } from "./sessionManager";

export class ContractEngine {
  public readonly sessions: SessionManager;

  constructor(sessions = new SessionManager()) {
    this.sessions = sessions;
  }

  public async startSession(root: string, name: string, options: { force?: boolean } = {}): Promise<ContractSummary> {
    const started = await startIntentContract(root, name, options);
    this.sessions.setActiveRoot(root);
    this.sessions.update(root, {
      session: started.session,
      contract: started.contract
    });
    return started;
  }

  public async stopSession(root: string): Promise<void> {
    await stopIntentContract(root);
    this.sessions.clear(root);
  }

  public async getActive(root: string): Promise<ContractSummary> {
    return getActiveContract(root);
  }

  public async check(
    root: string,
    options: VerificationOptions & { snapshotMode?: SnapshotMode } = {}
  ): Promise<VerificationResult> {
    const result = await verifyIntentContract(root, options);
    this.sessions.update(root, {
      contract: result.contract,
      findings: result.allFindings,
      changes: result.diff.changes,
      waivers: result.waivers,
      architectureAnalysis: result.architectureAnalysis,
      lastCheckedTree: result.currentTree,
      lastTimings: result.timings
    });
    return result;
  }

  public getLatestState(root: string): RepoSessionState | undefined {
    return this.sessions.get(root);
  }

  public getLatestTimings(root: string): CheckTimings | undefined {
    return this.sessions.get(root)?.lastTimings;
  }

  public async previewRevertOutOfScope(root: string): Promise<OutOfScopePreview> {
    return previewOutOfScopeRevert(root);
  }

  public async revertOutOfScope(root: string, files?: string[]): Promise<RevertOutOfScopeResult> {
    return revertOutOfScopeFilesDetailed(root, files);
  }

  public async revertFile(root: string, file: string): Promise<void> {
    return revertIntentFile(root, file);
  }
}
