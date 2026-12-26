import {
  addContractWaiver,
  auditIntentArchitecture,
  getActiveContract,
  previewOutOfScopeRevert,
  revertIntentFile,
  revertOutOfScopeFilesDetailed,
  startIntentContract,
  stopIntentContract,
  verifyIntentContract,
  type ArchitectureAuditOptions,
  type ArchitectureAuditResult,
  type CheckTimings,
  type ContractSummary,
  type OutOfScopePreview,
  type RevertOutOfScopeResult,
  type VerificationOptions,
  type VerificationResult
} from "../runtime/contracts";
import { generateArchitectureFromCode, type GeneratedArchitecture } from "../architecture/generator";
import type { SnapshotMode } from "../git/snapshot";
import type { Waiver } from "../state/waivers";
import { SessionManager, type RepoSessionState } from "./sessionManager";

export interface EngineCheckOptions extends VerificationOptions {
  snapshotMode?: SnapshotMode;
  signal?: AbortSignal;
  /** Optional known tree SHA to short-circuit check() when unchanged and no overrides are passed. */
  reuseIfTreeMatches?: string;
}

export class ContractEngine {
  public readonly sessions: SessionManager;
  private readonly queues = new Map<string, Promise<void>>();
  private readonly cachedResults = new Map<string, VerificationResult>();

  constructor(sessions = new SessionManager()) {
    this.sessions = sessions;
  }

  private runSerialized<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const key = this.sessions.normalizeKey(root);
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.queues.set(key, tail);
    void tail.finally(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return run;
  }

  private throwIfAborted(signal: AbortSignal | undefined): void {
    if (!signal?.aborted) return;
    const err = new Error("Contract operation aborted.");
    err.name = "AbortError";
    throw err;
  }

  public async startSession(root: string, name: string, options: { force?: boolean } = {}): Promise<ContractSummary> {
    return this.runSerialized(root, async () => {
      const started = await startIntentContract(root, name, options);
      const key = this.sessions.normalizeKey(root);
      this.cachedResults.delete(key);
      this.sessions.bumpEpoch(root);
      this.sessions.setActiveRoot(root);
      this.sessions.update(root, {
        session: started.session,
        contract: started.contract
      });
      return started;
    });
  }

  public async stopSession(root: string): Promise<void> {
    return this.runSerialized(root, async () => {
      const key = this.sessions.normalizeKey(root);
      this.cachedResults.delete(key);
      this.sessions.bumpEpoch(root);
      await stopIntentContract(root);
      this.sessions.clear(root);
    });
  }

  public async getActive(root: string): Promise<ContractSummary> {
    return getActiveContract(root);
  }

  public async check(
    root: string,
    options: EngineCheckOptions = {}
  ): Promise<VerificationResult> {
    return this.runSerialized(root, async () => {
      this.throwIfAborted(options.signal);
      const key = this.sessions.normalizeKey(root);
      const isDefaultTarget = !options.base && !options.index && !options.revision && !options.contractPath;
      if (isDefaultTarget && options.reuseIfTreeMatches) {
        const cached = this.cachedResults.get(key);
        if (cached && cached.currentTree === options.reuseIfTreeMatches) {
          return cached;
        }
      }
      const epoch = this.sessions.getEpoch(root);
      const result = await verifyIntentContract(root, options);
      this.throwIfAborted(options.signal);
      if (this.sessions.getEpoch(root) === epoch) {
        if (isDefaultTarget) {
          this.cachedResults.set(key, result);
        }
        this.sessions.update(root, {
          contract: result.contract,
          findings: result.allFindings,
          changes: result.diff.changes,
          waivers: result.waivers,
          architectureAnalysis: result.architectureAnalysis,
          lastCheckedTree: result.currentTree,
          lastTimings: result.timings
        });
      }
      return result;
    });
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
    return this.runSerialized(root, async () => {
      this.cachedResults.delete(this.sessions.normalizeKey(root));
      return revertOutOfScopeFilesDetailed(root, files);
    });
  }

  public async revertFile(root: string, file: string): Promise<void> {
    return this.runSerialized(root, async () => {
      this.cachedResults.delete(this.sessions.normalizeKey(root));
      return revertIntentFile(root, file);
    });
  }

  public async auditArchitecture(root: string, options: ArchitectureAuditOptions = {}): Promise<ArchitectureAuditResult> {
    return this.runSerialized(root, async () => {
      const epoch = this.sessions.getEpoch(root);
      const result = await auditIntentArchitecture(root, options);
      if (this.sessions.getEpoch(root) === epoch) {
        this.sessions.update(root, {
          contract: result.contract,
          architectureAnalysis: result.analysis
        });
      }
      return result;
    });
  }

  public async generateArchitecture(
    root: string,
    options: { format?: "mermaid" | "drawio"; depth?: number } = {}
  ): Promise<GeneratedArchitecture> {
    return generateArchitectureFromCode(root, options);
  }

  public async addWaiver(
    root: string,
    waiver: Waiver,
    finding: { rule?: string; detector?: string; file?: string } = {}
  ): Promise<{ pathKind: "local" | "pr_yaml"; filePath?: string }> {
    return this.runSerialized(root, async () => {
      this.cachedResults.delete(this.sessions.normalizeKey(root));
      return addContractWaiver(root, waiver, finding);
    });
  }
}
