export {
  normalizeContractPath,
  policyTreeHash,
  type ArchitectureAuditOptions,
  type ArchitectureAuditResult,
  type CheckTimings,
  type ContractSummary,
  type OutOfScopePreview,
  type PathPolicyCheck,
  type RevertOutOfScopeResult,
  type VerificationOptions,
  type VerificationResult
} from "./types";
export { resolveGitCommonDir, resolveGitDir, withRepoLock } from "./lock";
export {
  ensurePolicyBaselineRef,
  getActiveContract,
  releaseSessionBaselineRefs,
  startIntentContract,
  stopIntentContract
} from "./lifecycle";
export { verifyIntentContract } from "./verify";
export {
  previewOutOfScopeRevert,
  revertIntentFile,
  revertIntentHunk,
  revertIntentSymbol,
  revertOutOfScopeFiles,
  revertOutOfScopeFilesDetailed
} from "./revert";
export { checkPathAgainstActivePolicy } from "./checkPath";
export { addContractWaiver, auditIntentArchitecture } from "./audit";
