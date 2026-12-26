import path from "node:path";
import type { Contract } from "../contract/schema";
import type { ArchitectureAnalysis } from "../detectors/architectureDrift";
import type { FileChange, Finding } from "../detectors/types";
import type { ContractSession } from "../state/session";
import type { Waiver } from "../state/waivers";
import type { CheckTimings } from "../runtime/contracts";

export interface RepoSessionState {
  root: string;
  session?: ContractSession;
  contract?: Contract;
  findings: Finding[];
  changes: FileChange[];
  waivers: Map<string, Waiver>;
  architectureAnalysis?: ArchitectureAnalysis;
  lastCheckedTree?: string;
  lastTimings?: CheckTimings;
}

export type SessionChangeListener = (repoRoot: string | undefined, state: RepoSessionState | undefined) => void;

export class SessionManager {
  private readonly states = new Map<string, RepoSessionState>();
  private readonly epochs = new Map<string, number>();
  private readonly listeners = new Set<SessionChangeListener>();
  private activeRoot: string | undefined;

  public normalizeKey(repoRoot: string): string {
    const resolved = path.resolve(repoRoot).replace(/\\/g, "/");
    return process.platform === "win32" || process.platform === "darwin"
      ? resolved.toLowerCase()
      : resolved;
  }

  public getEpoch(repoRoot: string): number {
    return this.epochs.get(this.normalizeKey(repoRoot)) ?? 0;
  }

  public bumpEpoch(repoRoot: string): number {
    const key = this.normalizeKey(repoRoot);
    const next = (this.epochs.get(key) ?? 0) + 1;
    this.epochs.set(key, next);
    return next;
  }

  public getActiveRoot(): string | undefined {
    return this.activeRoot;
  }

  public setActiveRoot(repoRoot: string | undefined): void {
    this.activeRoot = repoRoot ? path.resolve(repoRoot) : undefined;
    this.emit(this.activeRoot);
  }

  public get(repoRoot: string): RepoSessionState | undefined {
    return this.states.get(this.normalizeKey(repoRoot));
  }

  public getActive(): RepoSessionState | undefined {
    return this.activeRoot ? this.get(this.activeRoot) : undefined;
  }

  public list(): RepoSessionState[] {
    return [...this.states.values()];
  }

  public getOrCreate(repoRoot: string): RepoSessionState {
    const resolved = path.resolve(repoRoot);
    const key = this.normalizeKey(resolved);
    let state = this.states.get(key);
    if (!state) {
      state = {
        root: resolved,
        findings: [],
        changes: [],
        waivers: new Map()
      };
      this.states.set(key, state);
    }
    return state;
  }

  public update(repoRoot: string, patch: Partial<Omit<RepoSessionState, "root">>): RepoSessionState {
    const state = this.getOrCreate(repoRoot);
    Object.assign(state, patch);
    if (!this.activeRoot) {
      this.activeRoot = state.root;
    }
    this.emit(state.root);
    return state;
  }

  public clear(repoRoot: string): void {
    const resolved = path.resolve(repoRoot);
    this.bumpEpoch(resolved);
    const state = this.getOrCreate(resolved);
    state.session = undefined;
    state.contract = undefined;
    state.findings = [];
    state.changes = [];
    state.waivers = new Map();
    state.architectureAnalysis = undefined;
    state.lastCheckedTree = undefined;
    state.lastTimings = undefined;
    this.emit(resolved);
  }

  public onDidChange(listener: SessionChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(repoRoot: string | undefined): void {
    const state = repoRoot ? this.get(repoRoot) : undefined;
    for (const listener of [...this.listeners]) {
      try {
        listener(repoRoot, state);
      } catch {
        // Isolate failing listeners so remaining subscribers always receive updates.
      }
    }
  }
}
