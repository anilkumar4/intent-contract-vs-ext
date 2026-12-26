# Intent Contract v2.0 — Deep Audit, Redesign Verdict & Implementation Master Plan

> **Date:** 2026-12-26  
> **Baseline Audited:** `v1.0.2` (`c25d2c1`) — `83` TypeScript files, `18,068` lines, `2.38 MB` offline-safe VSIX, `25` test files / `191` passing tests, green CI & Release VSIX workflows  
> **Purpose:** Capture every verified security gap, silent bug, scalability ceiling, UX/DX friction point, and world-class next-generation capability for **Application Architects**, **Developers**, and **Testers / QA / SDETs**, following a full line-by-line audit of `src/`, `package.json`, `cli`, `mcp`, `ast`, `qa`, and `config`.

---

## Table of Contents

1. [Executive Verdict: Should We Redesign?](#1-executive-verdict-should-we-redesign)
2. [v2.0 Target Architecture](#2-v20-target-architecture)
3. [Phase 6 (`v1.1.0`) — P0 Security, Trust & Silent-Failure Remediation](#3-phase-6-v110--p0-security-trust--silent-failure-remediation)
4. [Phase 7 (`v1.2.0`) — Core Engine, Worktree-Safe Git & Scaling Redesign](#4-phase-7-v120--core-engine-worktree-safe-git--scaling-redesign)
5. [Phase 8 (`v1.3.0`) — Incremental Full-Graph Engine, Unified AST Fabric & Architect Power](#5-phase-8-v130--incremental-full-graph-engine-unified-ast-fabric--architect-power)
6. [Phase 9 (`v1.4.0`) — IDE-Native Developer Experience Redesign](#6-phase-9-v140--ide-native-developer-experience-redesign)
7. [Phase 10 (`v1.5.0` → `v2.0.0`) — QA/SDET Superpowers & Enterprise Control Plane](#7-phase-10-v150--v200--qasdet-superpowers--enterprise-control-plane)
8. [File Decomposition Plan (Top 5 Oversized Modules)](#8-file-decomposition-plan-top-5-oversized-modules)
9. [Recommended First PR Batch (`v1.1.0`)](#9-recommended-first-pr-batch-v110)
10. [Quality Gates & Success Metrics](#10-quality-gates--success-metrics)

---

## 1. Executive Verdict: Should We Redesign?

**Verdict: Targeted Architectural Redesign — evolve incrementally, do NOT rewrite from scratch.**

### What Is Already Strong (Keep)
- Clean entrypoint modularization: `src/extension.ts` (`109` lines) + `src/extension/{helpers,commands,sessionController}.ts`.
- Offline-safe `2.38 MB` VSIX with lazy-loaded `dist/typescript.js` chunk and bundled `media/mermaid.min.js`.
- Shared `ContractEngine` boundary across VS Code, CLI, MCP, and Git hooks.
- Strong baseline-tree immutability concept and `DIRC` v2/v3 `fast` mode (`~2.0 s` across `1k`–`10k` synthetic files).
- Full green test & release pipeline (`25/25` test files, `191/191` tests, automated `Release VSIX` with SHA-256 checksums).

### Five Layers That Warrant a Real Redesign
1. **Policy & Trust Kernel** (`src/contract/{merger,loader}.ts`, `src/state/{waivers,signedReceipt,report,prSummary}.ts`): Currently contains **fail-open** loopholes (inverted glob checks, silent malformed Tier 1 drops, default-error severity downgrades, bypassable `CODEOWNERS`, self-signed receipt acceptance) that undermine the core invariant *"a code change cannot approve itself."*
2. **Graph & AST Engine** (`src/detectors/architectureDrift.ts`, `symbolScope.ts`, `apiContract.ts`, `migrations.ts`, `src/ast/*`): Diff-only execution makes `no_cycles`, `transitive forbid_edges`, and `max_fan_out` silently blind to untouched files during normal checks, while several detectors still rely on regex/brace scanners instead of the existing `LanguageAstAdapter` layer.
3. **Multi-Root Runtime & Worktree-Safe Git Layer** (`src/core/{engine,sessionManager}.ts`, `src/runtime/contracts.ts`, `src/git/{snapshot,indexReader,cli,diff,revert,checkpoints}.ts`): UI swaps one global active root instead of monitoring multiple repos simultaneously; `withRepoLock()` breaks in Git worktrees/submodules; `ContractEngine.check()` lacks per-repo serialization; `DIRC` v4/SHA-256 silently disables racy-git invalidation.
4. **IDE-Native VS Code Surface** (`package.json`, `src/ui/*`): Missing manifest registrations for Chat/LM tools, real YAML schema validation (`yamlValidation` / LSP vs no-op `jsonValidation`), `CustomTextEditorProvider` for `.intent/*.yaml`, Testing API, Comments API, Workspace Trust, webview state persistence, and full theme/ARIA accessibility.
5. **QA / SDET Intelligence Suite** (`src/qa/*`, `src/detectors/{testWeakening,tautologicalTests,testIntegrityV2}.ts`): Contains two real live bugs (`snapshotsChanged` exponential doubling, Dashboard QA panel freezing at 0 findings) and shallow heuristics (substring test impact, raw `includes()` traceability, global line-only coverage) ready to be upgraded into genuine QA engineering tools.

---

## 2. v2.0 Target Architecture

```mermaid
flowchart TD
    subgraph Surfaces["IDE-Native & Headless Surfaces"]
        IDE["Multi-Root VS Code Host<br/>(Simultaneous Repo Controllers, Testing API, Comments API)"]
        DESIGNER["Custom YAML Editor & LSP<br/>(Bidirectional Form + parseDocument + Glob Preview)"]
        CHAT["Declared @intent Chat & LM Tools<br/>(contributes.chatParticipants + languageModelTools)"]
        CLI["Headless CLI + Simulation<br/>(check, audit, simulate, waive, status, init, mcp)"]
        MCP["MCP Server (Multi-Root)<br/>(roots/list, resources, prompts, dryRun tools)"]
        HOOKS["Version-Independent Hooks<br/>(Stable Launcher + Claude Stdin JSON Hook)"]
    end

    subgraph Kernel["Fail-Closed Policy & Trust Kernel"]
        FED["Federated Policy Loader<br/>(extends + SHA-256 Pin + Fail-Closed Tiers)"]
        MERGER["Semantic Monotonic Merger<br/>(Glob Containment, Default-Error Lock, max_modify)"]
        TRUST["Waiver & Receipt Trust Engine<br/>(Path-Aware CODEOWNERS, PR Attestation, External Key)"]
        SCHED["Per-Repo Job Scheduler<br/>(Mutex, AbortSignal, Epoch Guard, Worktree Locks)"]
    end

    subgraph Fabric["Incremental Graph & Unified AST Fabric"]
        INDEX["Blob-SHA Graph Index<br/>(Full-Graph Cycles, Transitive Edges, Fan-Out)"]
        AST["Unified LanguageAstAdapter<br/>(TS API, MultiLang, Optional Tree-Sitter WASM)"]
        GIT["Worktree-Safe Git Layer<br/>(DIRC v4 Fallback, Streaming Batch, Blob VFS)"]
    end

    subgraph QA["QA / SDET Intelligence Engine"]
        DIFFCOV["Diff Coverage & Report Delta<br/>(LCOV/Cobertura Lines + Branches + JUnit Dedup)"]
        IMPACT["Reverse-Import Test Impact<br/>(Powered by Persistent Graph Index)"]
        MUT["Mutation & Flaky Quarantine<br/>(Stryker/mutmut + Quarantine Ledger)"]
        MATRIX["Contract Coverage Matrix<br/>(Symbol x Req x Test x Waiver x Node)"]
    end

    IDE --> SCHED
    DESIGNER --> FED
    CHAT --> SCHED
    CLI --> SCHED
    MCP --> SCHED
    HOOKS --> CLI
    SCHED --> FED
    FED --> MERGER
    SCHED --> TRUST
    SCHED --> INDEX
    SCHED --> GIT
    INDEX --> AST
    INDEX --> IMPACT
    DIFFCOV --> MATRIX
    MUT --> MATRIX
    IMPACT --> MATRIX
```

---

## 3. Phase 6 (`v1.1.0`) — P0 Security, Trust & Silent-Failure Remediation

> **Status: Complete (`v1.1.0` released 2026-12-26)** — PR 1 (`23c6e90`), PR 2 (`0836045`), PR 3 (`1c551bb`), PR 4 (`38bb040`), and PR 5 (`v1.1.0` release: `29/29` test files, `212/212` tests passing).

**Objective:** Close every verified bypass, silent corruption, and live bug discovered in the `v1.0.2` audit before adding new capabilities.

### 6.1 Policy Merger & Fail-Closed Tier Loading
- **Problems Verified:**
  - `src/contract/merger.ts:79-93`: `picomatch.isMatch(ro, ignorePattern)` and `picomatch.isMatch(inc, excludePattern)` compare literal glob strings rather than glob containment — task `ignore: ["src/auth/login.ts"]` silently bypasses upstream `read_only: ["src/auth/**"]`, and `high_risk.exclude: ["infra/prod.tf"]` bypasses `high_risk.include: ["infra/**"]`. Exclusions against upstream `high_risk.packs` are unchecked.
  - `src/contract/merger.ts:56-60`: `severity_overrides` only guards keys explicitly listed upstream, letting task contracts downgrade built-in default-error rules (`read_only`, `forbidden_edge`, `api_breaking_changes`, `banned_dependency`, `test_weakening`, `destructive_migrations`) to `"warning"`.
  - `src/contract/merger.ts:105-107`: `allow_exceptions: false -> true` throws only when upstream also defines `exceptions !== undefined`.
  - `src/contract/merger.ts:206-208, 238`: `mergeArchitecture()` uses `configs.find(...)`, silently dropping Tier 2/3 `layers`, `diagram`, `debt_baseline`, and `mode`.
  - `src/contract/loader.ts:77-87`: `readTierFromTree()` uses `catch { continue; }`, silently swallowing malformed `.intent/policy.yaml` / `qa.yaml` (fail-open!). Line 82 also matches by filename even when `tier` is omitted, diverging from `discoverContracts()` (`loader.ts:149-151`).
  - `src/contract/schema.ts:1, 81, 127-130, 151-164`: imports legacy `zod/v3` despite `zod ^4.6.7`, leaves `scope.modify` untrimmed / allows negation-only `["!foo"]`, allows `hybrid` to omit either `diagram` or `layers`, leaves an empty `if` block (`:151-153`), and accepts ReDoS-vulnerable `require_ticket_pattern`.
- **Tasks:**
  - [x] Fixed `merger.ts` with runtime-time suppression precedence (`PolicyGuards` attached by `mergePolicyStack()`), path-segment `isPathPrefix` overlap detection, and `highRiskRule()` checking upstream `high_risk.include`/`packs` before task `high_risk.exclude`.
  - [x] Locked built-in default-error rule severities in `merger.ts` (`DEFAULT_ERROR_RULES`) and enforced runtime downgrade prevention in `applyContractPolicyAdjustments()` unless explicitly permitted upstream.
  - [x] Always reject `allow_exceptions: false -> true` regardless of whether upstream defines `exceptions`.
  - [x] Merged `architecture.layers`, `forbid_edges`, `rules`, `node_mappings`, and `diagram` additively across tiers (auto-promoting `diagram` + `layers` to `hybrid`, rejecting layer `can_depend_on` widening and `debt_baseline` replacement).
  - [x] Made `readTierFromTree()` fail closed with explicit `PolicyParseError` (skipping only missing Git blobs), and aligned canonical tier discovery predicates across `loader.ts` and `discoverContracts()`.
  - [x] Added optional `scope.max_modify` upstream ceiling (enforced as `outside_max_modify` error in `detectScope()` and synced in `schemas/intent-contract.schema.json`).
  - [x] Tightened `schema.ts`: trimmed `scope.modify`/`read_only`/`read_only_symbols`, rejected negation-only `scope.modify`, required both `diagram` and `layers` in `hybrid` mode, added `isSafeRegexPattern()` ReDoS guard on `require_ticket_pattern`, and removed the empty stub `if` block.
- **Verification:**
  - [x] Added adversarial policy-bypass regression tests in `test/core/phase6-policy.test.ts` (6/6 passing; covering glob subset bypass, sibling-dir non-collision, pack exclude, wildcard/implicit ignore, default-error downgrade, `allow_exceptions` flip, hybrid promotion, layer widening, `debt_baseline` replacement, `scope.max_modify`, malformed Tier 1 fail-closed, negation-only `scope.modify`, incomplete `hybrid`, and ReDoS ticket regex).

### 6.2 Waiver Trust, Path-Aware `CODEOWNERS` & Self-Inflicted `read_only` Fixes
- **Problems Verified:**
  - `src/state/waivers.ts:75`: `if (codeowners && codeowners.size > 0)` fails **open** when `CODEOWNERS` is missing, empty, or omitted.
  - `src/state/waivers.ts:152-171`: `readCodeowners()` flattens every owner into one global `Set<string>` (a `docs/` owner can waive `src/payments/`).
  - `src/state/report.ts:50, 82` & `src/state/prSummary.ts:12`: omit `codeowners` (`ReportContext` doesn't accept it).
  - `src/ui/dashboard.ts:196, 251`, `src/ui/codeLens.ts:65`, `src/ui/actions.ts:144, 154`, `src/ui/statusMenu.ts:21`: omit `codeowners` (and `codeLens.ts` ignores `contract.exceptions`).
  - `src/ui/sidebarViews.ts:167-169` (`PulseTreeProvider`): skips `filterActiveFindings()` completely, inflating QA/API/Migration counts with waived findings.
  - `src/state/waivers.ts:22, 202, 237-251`: omitted `expires_at` = permanent waiver; unbounded self-extension in `extendWaiverTtl()` with no `max_waiver_ttl_hours`; direct unlocked `fs.writeFile` in `addWaiver`/`revokeWaiver`/`writePrWaiver`.
  - `src/contract/template.ts:44` & `src/git/snapshot.ts:150`: omit `.intent/history.jsonl` and `.intent/waivers/` — causing self-inflicted `read_only` errors during active sessions.
  - `src/state/report.ts:62, 104, 116, 177, 197`: `prCommentMarkdown` counts expired/rejected waivers; `report.ts` ignores `read_only_symbols`, `dependencies` policy-only mode, `high_risk_files` scorecard row, and labels renames/copies/typechanges as `"Modified"`.
- **Tasks:**
  - [x] Made `require_approver_codeowners` fail closed when `CODEOWNERS` is missing, empty, unreadable, or has no matching owners.
  - [x] Replaced flat `Set<string>` checks with path-aware `readCodeownersEntries()` + `matchCodeownersForFile()` (GitHub last-match-wins semantics; backward-compatible `CodeownersInput`).
  - [x] Threaded `codeowners` (and `contract.exceptions`) into `report.ts`, `prSummary.ts`, `dashboard.ts`, `codeLens.ts`, `actions.ts`, `statusMenu.ts`, `treeView.ts`, `PulseTreeProvider`, `violations.ts`, `runtime/contracts.ts`, `cli/index.ts`, and `sessionController.ts`/`commands.ts`/`helpers.ts`.
  - [x] Added `exceptions.max_waiver_ttl_hours` and `exceptions.require_ttl` enforcement (synced in `schema.ts`, `merger.ts`, and `schemas/intent-contract.schema.json`); capped `extendWaiverTtl()` and wrapped all waiver mutations in `.intent/.waivers.lock` + atomic temp-rename writes with Windows retry.
  - [x] Added `history.jsonl` to `.intent/.gitignore` (`template.ts`) and `.intent/history.jsonl` to `git rm --cached` (`snapshot.ts`) so `INTENT_CONTRACT_HISTORY=1` never causes self-inflicted `read_only` errors (pending working-tree `.intent/waivers/*.yaml` remain intentionally visible as read-only until committed).
  - [x] Fixed `report.ts` gaps (`read_only_symbols`, `dependencies` policy-only mode, `High-Risk Files` scorecard row, `R`/`C`/`T` status labels, active-only waiver count in PR comment Markdown).
  - [x] Cleaned up stray root test directories (`intent-cli-test-FYT55S`, `intent-mcp-architecture-test-aNyCOP`) earlier in `4c3fb00`.

### 6.3 Signed Audit Receipt Hardening
- **Problems Verified:**
  - `src/state/signedReceipt.ts:65`: `verifySignedReceiptObject()` defaults `keyPem` to `receipt.publicKeyPem` (accepts self-signed forged receipts when `--public-key` is omitted).
  - `src/state/signedReceipt.ts:94, 110, 115`: `.replace(/\.md$/i, ".json")` overwrites non-`.md` reports with JSON; verify compares JSON against itself if non-`.json` and silently ignores missing companion Markdown.
  - `SignedReceiptPayload` omits `currentTreeHash`, `contractSha256`, `headSha`, `activeTiers`, `keyId`, and finding digest/IDs; `src/cli/index.ts:170` counts expired waivers (`includeExpired = true`).
- **Tasks:**
  - [x] Require an explicit external trust key (`--public-key`) by default; gated self-signed inspection behind `--allow-self-signed` (flagged `untrustedSelfSigned: true` / `[UNTRUSTED self-signed]`).
  - [x] Derived companion paths deterministically (`${path}.receipt.json` when non-`.md`) and failed verification when companion Markdown is missing/unreadable (unless `allowMissingCompanion: true`).
  - [x] Expanded `SignedReceiptPayload` to `schemaVersion: 2` binding `currentTreeHash`, `baselineTreeHash`, `contractSha256`, `headSha`, `activeTiers`, `keyId`, active-only `waiverCount`, and `activeFindingIdsSha256` (preserving v1 verify support).
  - [x] Verified via 4 new tests in `test/core/phase6-trust.test.ts` (4/4 passing; 49/49 across 8 suites).

### 6.4 Live UI / QA Bugs & Security Fixes
- **Problems Verified:**
  - `src/ui/dashboard.ts:454`: early `return` on `0` findings leaves `#qaContainer` blank/stale.
  - `src/qa/qaMetrics.ts:56`: `row.snapshotsChanged += Math.max(1, row.snapshotsChanged)` doubles exponentially (`1 → 2 → 4 → 8 → 16`).
  - `src/ui/hoverProvider.ts:35, 42, 47`: unrestricted `md.isTrusted = true` on untrusted `f.message`, full `Finding` serialized into `command:` URI args, and `[Add to Scope]` missing `[document.uri]`.
  - `src/ui/quickFix.ts:43, 55, 109-117`: substring diagnostic matching instead of `diag.code === f.id`; `addFileAction.isPreferred = true` even on `read_only` errors (weakens policy by default!); unconditional Dashboard `QuickFix`.
  - `src/ui/baselineContentProvider.ts` + `src/ui/actions.ts:38`: ignores `?tree=` query, has no `onDidChange` emitter (stale diffs), masks all git errors as `"[File did not exist in the baseline]"`.
  - `src/ui/scopeHelpers.ts:239, 315, 325, 338`: `yaml.parse`/`stringify` destroys all comments & ordering; overwrites `originalBaselineTreeHash`/`originalBaselineRef`; 4× duplicated unlocked read-modify-write; passes glob patterns to `matchesPatterns`.
  - `src/extension/helpers.ts:122, 147`: silent overwrite of `docs/architecture.*` and `.intent/<preset>.yaml`.
  - `src/extension/commands.ts:128, 163, 179` & `statusMenu.ts:61`: unconfirmed working-tree reverts (`onRevertFile`, `revertHunk`, `restoreSymbol`) and unconfirmed `stopContract`.
- **Tasks:**
  - [x] Fixed `dashboard.ts:454` to always render `#qaContainer` even when findings count is `0`.
  - [x] Fixed `qaMetrics.ts:56` to `row.snapshotsChanged += 1`.
  - [x] Locked `hoverProvider.ts` to `{ enabledCommands: [...] }`, escaped Markdown text, passed compact `{ id, file, line, detector, rule, severity, message }` references (truncated), and included `[document.uri]` in `addFileToScope`.
  - [x] Fixed `quickFix.ts`: matched strictly by finding ID when `diag.code` is present (exact/prefix fallback only when absent), ordered/preferred `Revert` on `read_only` / `outside_max_modify` errors, and removed unconditional `Open Dashboard`.
  - [x] Updated `BaselineContentProvider` to honor validated hex `?tree=` query param, expose `onDidChange` / `refresh()` / `dispose()`, and distinguish missing blobs from real Git errors.
  - [x] Refactored `scopeHelpers.ts` onto comment-preserving `yaml.parseDocument()`, kept `originalBaselineTreeHash`/`originalBaselineRef` strictly immutable (recording `amendedPolicyTreeHash`/`amendedPolicyRef`/`amendments` on `ContractSession` and honoring them in `policyTreeHash()`/`ensurePolicyBaselineRef()`/`releaseSessionBaselineRefs()`), serialized edits through a single `withRepoLock()` helper (`mutateContractFile()`), and fixed glob-vs-pattern overlap probing (`patternCoversTarget()`).
  - [x] Added modal overwrite/confirm dialogs (`confirmDestructiveAction()` honoring `intentContract.confirmDestructiveActions`, default `true`) to `generateArchitectureDiagramPrompt`, `applyPresetTemplate`, `onRevertFile`, `revertHunk`, `restoreSymbol`, and `stopContract`.

### 6.5 Agent Hooks, Auto-Update Resilience & Chat/LM Manifest
- **Problems Verified:**
  - `src/config/agentConfig.ts:129`: Claude Code `PreToolUse` hook reads `"$TOOL_INPUT_FILE_PATH"` instead of stdin JSON, exits `1` instead of exit `2`/JSON block decision, omits Electron fallback, and bakes a versioned extension path.
  - `src/config/agentConfig.ts:47, 50, 144, 179, 222-265`: Git hooks bake versioned `extensionPath/dist/cli.js` (break on every auto-update); `ensureStableMcpLauncher()` writes outside managed dir using `localeCompare` instead of semver.
  - `src/config/agentSync.ts:13-18, 208`: omits `AGENTS.md` (Codex) & `.opencode/rules/intent-contract.md` (OpenCode), yet instructs agents to call MCP even when MCP isn't configured.
  - `src/ui/chatIntegration.ts:52, 78, 90, 101` + `package.json`: registers `@intent` and 4 LM tools without declaring `contributes.chatParticipants` / `contributes.languageModelTools` (silently swallowed in `catch {}`); `intent_revert_out_of_scope` mutates files with no confirmation/dry-run.
  - `package.json:383`: `contributes.jsonValidation` on `.intent/*.yaml` / `.yml` is a no-op in VS Code.
- **Tasks:**
  - [x] Fixed Claude Code `PreToolUse` hook to parse JSON from stdin (`tool_input.file_path`, fallback `TOOL_INPUT_FILE_PATH`), include `ELECTRON_RUN_AS_NODE=1` fallback, exit `2` on block, and upsert idempotently.
  - [x] Routed Git hooks and `PreToolUse` through an unversioned stable launcher (`dist/cli-launcher.js`, shared `buildStableLauncherScript()`) sorted by `compareSemverDirNames()` (stable > prerelease, numeric core) so hooks survive extension auto-updates.
  - [x] Declared `contributes.chatParticipants` (`anilkumar4.intent`) and `contributes.languageModelTools` (all 4 tools) in `package.json` (keeping runtime version guard for VS Code 1.85 compatibility) and gated `intent_revert_out_of_scope` behind default `dryRun: true` preview requiring `{ dryRun: false, confirm: true }` to mutate.
  - [x] Added `AGENTS.md` (with do-not-synthesize guard) and `.opencode/rules/intent-contract.md` hot-sync targets in `agentSync.ts`, and made `renderTaskPromptSection()` MCP-aware (`hasAnyMcpConfig()`), strictly accepting either variant in `isPureAgentSyncChange()`.
  - [x] Replaced ineffective `contributes.jsonValidation` for `.intent/*.yaml`/`.yml` with `contributes.yamlValidation` (Red Hat YAML compatibility; native YAML LSP remains queued in Phase 9).

---

## 4. Phase 7 (`v1.2.0`) — Core Engine, Worktree-Safe Git & Scaling Redesign

> **Status: Complete (`v1.2.0` released 2026-12-26)** — PR 1 (`8307ff9`), PR 2 (`21f0fb8`), PR 3 (`f29332e`), and `v1.2.0` release (`32/32` test files, `230/230` tests passing, `2.63 MB` VSIX). All Phase 7 core engine, worktree lock, snapshot/`DIRC` v4, zero-checkout `VirtualTreeFs`, Git IPC/diff, revert/checkpoint, state, monorepo, Zod v4, and extension config items are implemented and verified.

**Objective:** Make the core engine rock-solid across Git worktrees, submodules, Linux case-sensitive filesystems, Windows 32 KB argv limits, `DIRC` v4 / SHA-256 repos, and concurrent multi-root workloads.

- **Tasks:**
  - [x] **Worktree & submodule lock resolution (`src/runtime/contracts.ts`):** Added `resolveGitDir()` (handles `.git` file `gitdir:` + `git rev-parse` fallback) and `resolveGitCommonDir()`; upgraded `withRepoLock()` with random 24-hex lock tokens, token-verified release, and `.reclaim`-guarded stale-lock reclamation (eliminating TOCTOU unlink races).
  - [x] **Concurrency & lifecycle hardening (`src/core/engine.ts`, `src/core/sessionManager.ts`):**
    - Added per-repo async job mutex (`runSerialized()`), `AbortSignal` support, generation/epoch guard (`getEpoch()`/`bumpEpoch()`), and optional `reuseIfTreeMatches` short-circuit.
    - Preserved path casing on case-sensitive POSIX filesystems in `SessionManager.normalizeKey()` (lowercasing only on `win32`/`darwin`).
    - Isolated listener exceptions inside `SessionManager.emit()`.
  - [x] **Snapshot & `DIRC` v4 / SHA-256 safety (`src/git/snapshot.ts`, `src/git/indexReader.ts`, `src/ui/fileWatcher.ts`):**
    - Automatically fell back to `strict` (`clearIndexStatCache()`) in `fast` mode whenever `parseGitIndex()` returns `undefined` (DIRC v4, `feature.manyFiles=true`, SHA-256, corrupt header) or selective invalidation fails.
    - Keyed `indexPathCache` by normalized realpath + `.git` entry signature (`isDirectory/size/mtimeMs/ino`) so `.git` changes invalidate cache automatically.
    - Excluded `.venv`, `target/`, `build/`, `out/`, `.next/`, `vendor/`, `__pycache__/`, `bin/`, `obj/`, and `coverage/` across both `snapshot.ts` (including nested `:(exclude,glob)**/<dir>`) and `fileWatcher.ts` (`isExcludedNestedPath()`).
    - Replaced argv spread `...ignoredFiles` with `git add -f --pathspec-from-file=- --pathspec-file-nul` (eliminating Windows `ENAMETOOLONG` 32 KB failures).
    - Replaced substring `.includes("secret") || .includes("token")` in `shouldTrackIgnoredFile()` with segment/basename boundary matching (`src/auth/tokenizer.ts` and `src/parser/tokens.ts` no longer pulled into snapshots).
  - [x] **Eliminate full-repo temp checkouts (`src/git/virtualTree.ts`, `src/runtime/contracts.ts`, `src/detectors/architectureDrift.ts`):**
    - Replaced `materializeTree()` on `--index` / `--revision` checks with zero-checkout `VirtualTreeFs` (`git ls-tree -r -z` + prefetched `tsconfig*.json`/`jsconfig.json`/`go.mod` blobs) routed through `detectFindingsForWorkspaceDetailed()` and `architectureDrift.ts`, while keeping `detectDeniedLicenses()` pointed at repo `node_modules`.
    - Made `--base`/`--index`/`--revision` strictly side-effect-free (skipping `.intent/.violations.md` writes).
    - Validated merged Tier 1/2/3 contract via `loadEffectiveContractFromDisk()` **before** capturing baseline and writing `.state.json` in `startIntentContract()`.
  - [x] **Git IPC & diff hardening (`src/git/cli.ts`, `src/git/diff.ts`):**
    - Added configurable timeout (`INTENT_CONTRACT_GIT_TIMEOUT_MS`, default `60_000 ms`) + `AbortSignal`, `LC_ALL=C`, `-c core.quotepath=false`, and `O(1)`-append `ByteQueue` chunk streaming in `readBlobsBatch()` (replacing `O(N^2)` `Buffer.concat` loop).
    - Matched `diff` patch sections by header path (`extractSectionPaths()`) instead of positional `entryIndex`, decoded UTF-16LE/UTF-16BE BOM blobs cleanly (`decodeTextBlob()`), passed configurable `-c diff.renameLimit=<N>` (`default 2000`), skipped submodule (`160000`) blob fetches, and made `maxBlobBytes` configurable (`INTENT_CONTRACT_MAX_BLOB_BYTES`, default `2 MB`).
  - [x] **Revert & checkpoint integrity (`src/git/revert.ts`, `src/git/checkpoints.ts`, `src/runtime/contracts.ts`):**
    - Fixed pure-deletion off-by-one (`currentCount === 0`) in `revertHunkToBaseline()`; refused silent full-file revert when `change.status !== "M"` or hunks are empty without `{ allowFullFileRevert: true }`; preserved `100755` executable mode bits and directory/Windows junction symlink types.
    - Wrapped `revertIntentSymbol()` in `withRepoLock()` + `resolveRepoFile()` + `ensureSafeParentDirectories()`.
    - Upgraded `checkpoints.ts` to commit-backed refs (`git commit-tree`) with timestamp/author/contract metadata, collision-free slugs, `maxRetention` pruning (default `50`), checkpoint lock + `previewRollbackToCheckpoint()`, and default protection against overwriting `.intent/*.yaml` & `.intent/waivers/*.yaml`.
  - [x] **State & monorepo wiring (`src/state/history.ts`, `src/state/session.ts`, `src/detectors/monorepo.ts`, `src/contract/loader.ts`, `src/contract/schema.ts`, `src/extension/*`):**
    - Added locked append (`.intent/.history.lock`), `5 MB` rotation (`history.jsonl.1`), and `64 KB` reverse-chunk tail-only reading to `history.ts`.
    - Added Windows rename retries, temp cleanup, `schemaVersion: 1`, and mismatch warning in `session.ts`.
    - Wired `src/detectors/monorepo.ts` (`findPackagePolicyCandidates()`) into nested per-package monotonic policy inheritance (`<pkg>/.intent/policy.{yaml,yml}`) in `loader.ts`.
    - Migrated `src/contract/schema.ts` from legacy `zod/v3` import to native Zod v4 (`zod`, `code: "custom"`).
    - Ignored `.intent/.architecture-drift.mmd`, `.intent/reports/`, `.intent/history.jsonl`, and build/cache dirs in `helpers.ts:isIgnoredPath()`, clamped `debounceMs >= 0`, deduplicated `warnOnIgnoredWorkspaceOverrides()`, and reacted to `onDidChangeConfiguration` (`treeSitterWasmDir`, `files.watcherExclude`, `ignoredPaths`/`severityOverrides`).

---

## 5. Phase 8 (`v1.3.0`) — Incremental Full-Graph Engine, Unified AST Fabric & Architect Power

> **Status: Complete (`v1.3.0` released 2026-12-26)** — Section 8.1 (`6a65995` + follow-ups below), Section 8.2 (`ae1b116`), Section 8.3 (`15f0155`), and `v1.3.0` release (`35/35` test files, `244/244` tests verified, `2.65 MB` VSIX). Optional future enhancements noted inline.

**Objective:** Turn Intent Contract into the gold standard for **Application Architects & Platform Leads** — eliminating diff-only graph blindness and regex detector ceilings while introducing org-wide policy federation and dry-run simulation.

### 8.1 Blob-SHA Incremental Module Graph Index
- **Problem:** `src/detectors/architectureDrift.ts:79-93` only feeds changed files into `evaluateArchitectureFiles()` during normal checks, blinding `no_cycles`, `transitive forbid_edges`, and `max_fan_out` whenever untouched files participate. `auditArchitecture()` also reads files from dirty disk instead of `policyTree`.
- **Tasks:**
  - [x] Built `src/architecture/graphIndex.ts`: persistent content-addressed cache keyed by Git blob SHA stored under `<gitDir>/intent-contract/graph-cache.json` (capped at 20,000 entries, atomic tmp+rename writes).
  - [x] Hydrated untouched repo files from `graphIndex.ts` on normal diff checks whenever `no_cycles`, `transitive forbid_edges`, or `max_fan_out` is enabled — delivering **full-graph** cycle (including self-loops `A -> A`), `transitive forbid_edges` (`matchesNodeOrPath`, `O(1)`-head queue, multi-path attribution via `findAllTransitivePaths()`), and whole-module `max_fan_out` detection while keeping direct per-edge checks scoped to changed files.
  - [x] Updated `auditArchitecture()` to read tracked/snapshotted source files from `policyTree` (`git ls-tree -r -z` + `readBlobsBatch`) so non-HEAD ref audits never leak dirty working-tree files; fixed `public_api_only` with `isNodeRootEntry()` to verify package/node root entrypoints (rejecting deep `internal/deep/index.ts`).
  - [x] Expanded JVM/.NET external namespace allowlist (`com.amazonaws.`, `io.grpc.`, `org.mockito.`, `mediatr.`, `polly.`, `fluentvalidation.`, `npgsql.`) and added `tsconfig.json` project `references` + `go.work` resolution inside `architectureDrift.ts`. *(Optional follow-up: Cargo workspace import resolution.)*
  - [x] Hardened `diagramParser.ts` (fixed `<-.` regex bug, undirected link handling, backslash-escaped `splitArguments()`, Draw.io swimlane/container `groups`), `graphAnalysis.ts` (JSON-array collision-free `debtKey`, self-loops, `O(1)` queue), and `generator.ts` (untracked non-ignored files, `excludeTests` default, extended skip dirs, topological layer sorting, and monorepo `packages/*`/`apps/*`/`services/*`/`libs/*` grouping). *(Optional follow-up: nested Mermaid quote-aware `end` and multi-page Draw.io `<diagram>` tab grouping.)*
  - [x] Fixed `detectors/index.ts` to pass filtered `effectiveDiff` to `analyzeArchitectureDrift()`, stop dropping colliding finding IDs in `deduped`, and updated `checkPathAgainstActivePolicy()` to honor `ignore`, `severity_overrides`, and `modify_symbols` hints.

### 8.2 Unified AST Fabric (Retire Regex/Brace Scanners)
- **Tasks:**
  - [x] Routed `src/detectors/symbolScope.ts` through `MultiLangStructuralAdapter` — unlocking **Go, Java, Kotlin, C#, and Rust** symbol-scope enforcement, Python triple-quoted string masking, `!negation` patterns via `matchesPatterns()`, and `=> ({...})` concise arrow object bodies.
  - [x] Upgraded `src/detectors/apiContract.ts`: TS re-exports (`export { x } from`, `export * from`), `export default`, class public member removals; OpenAPI JSON+YAML required params/body fields and removed response status codes; GraphQL nullability tightening and enum value removals; Protobuf enum value/number checks; and Python/Go/Java/Kotlin/C#/Rust public export extraction via `MultiLangStructuralAdapter`. *(Remaining follow-up: optional TS `TypeChecker` signature/type widening.)*
  - [x] Upgraded `src/detectors/migrations.ts`: statement-level SQL parser stripping block/line comments (multiline `DROP\nTABLE`, `ALTER COLUMN ... TYPE`, `RENAME`, `DELETE FROM` w/o `WHERE`, `DROP DATABASE/SCHEMA/INDEX`), **Prisma** `schema.prisma` diff rules (removed model/field, newly required field), **Django** `DeleteModel`/`RemoveField`/`RenameModel`/`RenameField` rules, and SHA-256 collision-free anchors.
  - [x] Upgraded `src/detectors/dependencies.ts`: workspace & pnpm `.pnpm` store license inspection, offline SPDX expression evaluation (`OR`/`AND`/parentheses), `lockfile_changed` under `mode: "policy"`, Gradle `libs.versions.toml`/`classpath`/`ksp`/`kapt`, Maven `<dependencyManagement>` & `${prop}` resolution, and fixed `parsePyproject()` state leak (`>`/`=` slicing bug). *(Remaining follow-up: CycloneDX/SPDX SBOM generation & diffing and non-JS license inspection.)*

### 8.3 Org-Wide Policy Federation, Simulation & Break-Glass Governance
- **Tasks:**
  - [x] **Federated `extends:` inheritance (`src/contract/federation.ts`):** Added offline-safe local relative `extends:` inheritance (cycle-guarded, depth-capped, repo-boundary-safe) verified against `.intent/policy.lock.json` SHA-256 digests (fail-closed on mismatch or missing entry), wired into both `loadEffectiveContractFromDisk()` and `loadEffectiveContractFromTree()`. *(Optional follow-up: remote Git/OCI mirror fetching.)*
  - [x] **Contract Simulation & Blast-Radius Analyzer (`src/architecture/simulate.ts` + CLI `simulate`):** Added `intent-contract simulate --policy <candidate.yaml> [--since <timespec>] [--limit <n>] [--format text|json]` replaying historical commits with zero working-tree mutations to report errors, warnings, hotspot files, and suggested `arch-debt` entries.
  - [x] **Rule Explainer (`--explain`):** Added `--explain` on `intent-contract check` printing effective `scope.modify`, `scope.max_modify`, `scope.read_only`, `ignore`, `severity_overrides`, and per-finding `detector`/`rule` attribution.
  - [x] **Break-Glass Emergency Override (`src/state/waivers.ts`):** Enforced `exceptions.allow_emergency_override` with mandatory ticket ID (and `require_ticket_pattern`), shorter TTL cap (`<= Math.min(24, max_waiver_ttl_hours)`), and `formatEmergencyBanner()` CI stderr notice on `intent-contract check`.
  - [x] **Opt-In Secret Content Scanning (`src/detectors/highRisk.ts`):** Added `high_risk.secrets` (synced to `schema.ts`, `types.ts`, and `schemas/intent-contract.schema.json`) scanning added diff lines offline for AWS/GitHub/Slack/API/Google tokens, private key headers, and high-entropy assignments (`>= 4.0` bits/char) with redacted evidence.

---

## 6. Phase 9 (`v1.4.0`) — IDE-Native Developer Experience Redesign

> **Status: Complete (`5707852`, verified in `v2.0.0`)** — Core platform batch (`d72838b`) plus simultaneous multi-root background checks, `CustomTextEditorProvider`, `Comments API`, shared external-CSS webview kit/serializers, `vscode.workspace.fs` file watcher, `l10n`, CLI (23 subcommands), MCP v2 (11 tools), diagnostics, badges, and QuickFix polish.

**Objective:** Elevate Intent Contract from "great extension" to **best-in-class VS Code citizen** with deep platform integration, zero friction, and full accessibility.

### 9.1 Simultaneous Multi-Root & Manifest Modernization
- [x] Added simultaneous multi-root `readonly repos = new Map<string, RepoControllerState>()` in `src/extension/sessionController.ts` with `syncWorkspaceFolders()` hooked to `vscode.workspace.onDidChangeWorkspaceFolders`.
- [x] Upgraded `StatusBar` (`src/ui/statusBar.ts`) with multi-repo count summary (`· N repos`), `$(sync~spin)` checking state (`setChecking()`), `E`/`W` error/warning breakdown, and distinct check-failure state (`setError()`).
- [x] Declared `capabilities.untrustedWorkspaces` (restricted `treeSitterWasmDir`; runtime `vscode.workspace.isTrusted` checks in `extension.ts` and `configureAgentsPrompt()`) and `capabilities.virtualWorkspaces: { supported: false }`.
- [x] Re-attaches `fileWatcher.ts` on `files.watcherExclude` changes (Phase 7 PR 3). *(Minor optional follow-up: swap `fs.stat`/`fs.readdir` inside `fileWatcher.ts` to `vscode.workspace.fs`.)*
- [x] Added `contributes.viewsWelcome` (`intentContractSession`, `intentContractFindings`), `contributes.keybindings` (`check`, `openDashboard`, `revertFile`), `contributes.problemMatchers` (`intent-contract`), `contributes.l10n` + `l10n/bundle.l10n.json` + `package.nls.json`, and `intentContract.sessionActive` context key gating `editor/context`, `explorer/context`, and `scm/title`.
- [x] Rebalanced sidebar title icons (`visualBuilder`/`openGuide` → `intentContractSession`, `visualizeArchitecture` → `intentContractPulse`, `intentContractFindings` focused on Dashboard/Group/Filter), added `minimum: 0`/`maximum: 60000` on `intentContract.debounce`, and throttled welcome toast to minor/major version bumps only.

### 9.2 Bidirectional Visual Contract Designer & YAML Intelligence
- [x] Registered bidirectional **`CustomTextEditorProvider` (`intentContract.yamlDesigner`)** in `src/ui/contractCustomEditor.ts` (`package.json` `contributes.customEditors`, `priority: "option"`) using `yaml.parseDocument()` (preserving comments & ordering) and shared external-stylesheet UI (`media/webview.css`).
- [x] Shipped lightweight **YAML intelligence** (`src/ui/yamlIntelligence.ts`, complementing `yamlValidation`): Hover docs, Completion (`forbid`, `high_risk.packs`, `tier`, top-level keys), Go-to-Definition (`extends`, `diagram`, `debt_baseline`), and live glob match-count CodeLens (`"matches N file(s)"`).

### 9.3 Comments API, SCM, Webview Platform & Polish
- [x] **Comments API (`src/ui/waiverComments.ts`):** Attached inline PR-style finding/waiver threads directly to offending lines using `vscode.comments.createCommentController`.
- [x] **SCM Integration:** Gated `scmPreCommitCheck` title action on `intentContract.sessionActive`. *(Minor optional follow-up: custom SCM resource-group count badge.)*
- [x] **Webview Platform Upgrade:**
  - Added shared external ThemeColor stylesheet (`media/webview.css`) + strict CSP helper (`src/ui/webview/shared.ts`, dropping `style-src 'unsafe-inline'`).
  - Registered `registerWebviewPanelSerializer` for all 3 panels (`intentContractDashboard`, `intentContractArchitectureInspector`, `intentContractVisualBuilder`) in `src/extension.ts` and persisted panel state via `vscode.getState()`/`setState()`.
  - Fixed Architecture Inspector zoom clipping (`justify-content: flex-start`) and set Mermaid `htmlLabels: false` in `src/ui/architectureInspector.ts`.
  - Added inline **Diff / Waive / Revert** action buttons per row in Mission Control Dashboard (`src/ui/dashboard.ts`).
- [x] **Diagnostics, Badges, QuickFix, CLI & MCP v2 Polish:**
  - **Diagnostics (`src/ui/diagnostics.ts`):** Semantic `diagnostic.code = { value: finding.id, target: docsUri }`.
  - **Badges (`src/ui/fileDecorations.ts`):** Targeted URI array firing, detector badges (`AR`, `AP`, `MG`, `TW`, `DP`), and stopped marking editable `.intent/*.yaml` files as `RO`.
  - **QuickFix (`src/ui/quickFix.ts`):** Added `openDiff`, `revertHunk`, JS/TS-gated `restoreSymbol`, and `waiveFinding` actions.
  - **CLI (`src/cli/index.ts`, `sarif.ts`):** Added `waive`, `revoke-waiver`, `mcp` (plus filename-guarded `src/mcp/server.ts` entrypoint preventing `dist/cli.js` stdin hang!), `status`, `init`, `--version`/`-v`, `--workspace=<path>`, `check-path --strict`, local `docs/vibe-coding-guide.md` output in `guide`, and SARIF `%SRCROOT%` / `helpUri` / `properties`.
  - **MCP v2 (`src/mcp/server.ts`):** Negotiated `2024-11-05` + `2025-03-26`, added `roots/list`, `resources/list`+`resources/read` (`intent://active-contract`, `intent://violations`), `prompts/list`+`prompts/get` (`safe_refactor`, `self_heal`), `dryRun` on `revert_out_of_scope_files`, per-call `workspace` arg, and all 11 tools (`check_path`, `audit_architecture`, `restore_symbol`, `get_qa_impact`, `checkpoint`).

---

## 7. Phase 10 (`v1.5.0` → `v2.0.0`) — QA/SDET Superpowers & Enterprise Control Plane

> **Status: Complete (`fdef697`, `d1dbf3f`, `eeb61d4`, released in `v2.0.0`)** — All Phase 10 AST hardening, VS Code Test Explorer + coverage badges, real diff-coverage/mutation/quarantine/traceability QA superpowers, pure-WASM `web-tree-sitter` + binary SQLite/Parquet export (zero native C++ addons), PR attestation helper, full `≤ 350`-line decomposition, strict CSP/ARIA webviews, and `10k`-file `< 1,000 ms` `fast` benchmark verified.

**Objective:** Give **QA Engineers / SDETs** and **Engineering Leaders** deterministic, CI-grade verification that AI-generated tests actually catch bugs and trace back to requirements.

### 7.1 AST & Multi-Language Test Integrity Hardening
- [x] Fix `src/ast/treeSitterAdapter.ts`: bundle pure-WASM `web-tree-sitter` `0.27.3` runtime (`dist/web-tree-sitter.wasm`, `207.77 KB`) with `0.20+`/`0.27+` runtime normalization, offline `intent-contract grammars status|install --from <dir>` CLI, and explicit UI warnings (`probeTreeSitterAvailability()` + `onWarning`) instead of silent `undefined` (language `.wasm` packs remain user-supplied instead of bundling the 51.8 MB `tree-sitter-wasms` package); fix `/skip\b/` false positives on names/strings, extract multiline assertions, extract mocks, and fix Go `type_spec` child lookup (plus out-of-bounds `collectDecoratorsText` guard).
- [x] Fix `src/ast/adapter.ts`: key `cachedWasmAdapters` cache by repo/setting hash and invalidate on config change (`invalidateAstAdapterCache()` wired in `src/extension.ts`).
- [x] Fix `src/ast/tsAdapter.ts`: handle `export { foo }`, `export default`, `module.exports`, `describe.skip`/`.only` inheritance, `test.each`, `expect.soft`/`.poll`, `node:assert`, Chai, Cypress, `sinon`/`nock`/`msw`, and `await Promise.all([expect(...)])`.
- [x] Fix `src/ast/multiLangAdapter.ts`: stop matching `"import ("` inside Go strings/comments, make `findMatchingBraceLine` comment/string/raw-string aware, fix Python `"not"`/`"#fff"` and in-body `pytest.skip(...)`, preserve `//` in URLs, support braceless `if`/`else`/`match`, and preserve Rust `impl` / nested class `qualifiedName`.
- [x] Fix `src/detectors/testIntegrityV2.ts`: match `__tests__/*.ts`, switch file-global conditional counts to per-test-block diffs, close `assertion_dilution` extra-`toBeDefined()` bypass, extend Python conditional scan beyond `i - 1`, and expand `RUNNER_SABOTAGE_PATTERNS` (`.github/workflows/*.yml`, `pytest.ini`, `setup.cfg`, `tox.ini`, `playwright.config.*`, `build.gradle`, `pom.xml`, `Cargo.toml`, multi-line thresholds).
- [x] Fix `src/detectors/testWeakening.ts` & `tautologicalTests.ts`: deduplicate `empty_test_block` vs `assertion_free_test` (in `src/detectors/index.ts`), honor `!assertion.negated` in `isTriviallyTrue` (+ `expect(x).toBe(x)`, `null`, `not.toBeFalsy`), detect Vitest `.skipIf`/`.runIf`, Playwright `test.fixme`, `it.failing`, `parametrize(..., marks=skip)`, skip block comments/regex literals in `tautologicalTests.ts`, and migrate multi-lang weakening off diff-line regexes to AST nodes reporting accurate `newLine` (with `beforeContent`-absent fallback).

### 7.2 VS Code Testing API & QA Superpowers
- [x] **Native Testing API (`vscode.tests.createTestController`):** `src/ui/testingController.ts` discovers and runs `.intent/policy.test.yaml`, reverse-import impacted tests, and AST-verified requirement-traceability checks directly in Test Explorer (wired and auto-refreshed from `src/extension.ts`).
- [x] **Real Diff-Coverage Gate (`src/qa/reportDelta.ts`):** Intersect LCOV `DA:` / Cobertura `<line hits>` with `FileChange.additions` (`computeDiffCoverage`), add branch/function/per-file coverage (`BRF`/`BRH`, `FNF`/`FNH`), fix nested JUnit `<testsuite>` double-counting, fail closed when `minCoveragePct` is set and coverage is missing, guard mismatched formats, and validate Vitest/Jest JSON schemas.
- [x] **Reverse-Import Test Impact (`src/qa/testImpact.ts`):** Replace substring `testBase.includes(stem)` with exact import-graph reverse lookup powered by Phase 8's persistent graph index (`architectureAnalysis.fileEdges` + inline relative fallback); give `missing_test_update` its own `test_impact` detector ID across detectors, MCP, report, and UI providers.
- [x] **Mutation-Score Ingestion (`src/qa/mutationScore.ts`):** Ingest Stryker / `mutmut` / `pitest` JSON reports to detect *"green tests with weak mutation kill rates"* on modified lines (+ CLI `mutation` command).
- [x] **Snapshot Review Workflow:** Dedicated `Review Diff` (`openFindingDiff`), `Approve` (`waiveFinding`), and `Revert` (`revertFindingFile`) actions for `.snap` and inline snapshot findings in Mission Control Dashboard & preferred QuickFixes in `src/ui/quickFix.ts`.
- [x] **Flaky-Test Quarantine Ledger (`src/qa/quarantine.ts`):** First-class `.intent/quarantine.yaml` Zod-validated ledger tracking quarantined test IDs, owner, ticket, expiry, and automatic expired-entry findings (+ CLI `quarantine` command).
- [x] **Contract Coverage Matrix & Real Requirement Linking (`src/qa/traceability.ts`):** Replace `content.includes(req)` with AST-verified requirement tags/annotations inside non-skipped tests containing real assertions; surface a **Contract Coverage Matrix** (`file × requirement × test × waiver × arch-node`) in Mission Control Dashboard.
- [x] **Policy Self-Test Parity (`src/qa/policyTest.ts`):** Add repo-containment guards, deduplicate findings, test warning-level rules (`expect_severity`), and run `applyContractPolicyAdjustments`, `api_contract`, license checks, and `architecture_drift`.

### 7.3 Enterprise Control Plane Export
- [x] **Real Binary SQLite & Apache Parquet Drift History Export** (`src/state/historyExport.ts` + CLI `history --export json|csv|sql|sqlite|parquet [--output <path>]`): pure-WASM `sql.js` (`dist/sql-wasm.wasm`, `672.15 KB`) writes binary SQLite 3 databases and pure-JS `hyparquet-writer` writes binary Apache Parquet (`.parquet`) files — zero native C++ addons, keeping the offline VSIX at `3.2 MB` and Remote-Linux compatible.
- [x] **PR / Merge-Queue Attestation Integration:** Zero-dependency `scripts/attest-receipt.mjs` helper + `.github/workflows/receipt-attestation.example.yml` binding v2 Ed25519 signed receipts to commit SHAs and emitting GitHub Check-Run / GitLab note summaries.

---

## 8. File Decomposition Plan (Top 5 Oversized Modules) — Complete

All 5 oversized modules have been decomposed into focused sub-modules (≤ 308 lines each), with the original file paths retained as thin re-export facades for 100% import compatibility:

| Original File | Before | Decomposed Directory | Largest Sub-Module | Status |
| --- | ---: | --- | ---: | --- |
| `src/detectors/testWeakening.ts` | `1,169` | `src/detectors/testWeakening/{index,types,files,assertions,matchers,disabled,multiLang,tokenizer}.ts` | `295` lines | [x] Done |
| `src/detectors/architectureDrift.ts` | `1,100` | `src/detectors/architectureDrift/{index,types,imports,resolvers,evaluators,renderer}.ts` | `308` lines | [x] Done |
| `src/ui/visualBuilder.ts` | `1,041` | `src/ui/visualBuilder/{index,panel,html,clientScript,symbolExtractor}.ts` | `260` lines | [x] Done |
| `src/runtime/contracts.ts` | `853` | `src/runtime/contracts/{index,types,lock,lifecycle,verify,revert,audit,checkPath}.ts` | `209` lines | [x] Done |
| `src/ui/architectureInspector.ts` | `799` | `src/ui/architectureInspector/{index,panel,payload,html,clientScript}.ts` | `294` lines | [x] Done |

---

## 9. Recommended First PR Batch (`v1.1.0`) — Complete

All 5 Phase 6 PRs are implemented, verified, and released in `v1.1.0`:

1. **PR 1 — Fail-Closed Policy Kernel (`23c6e90`):** Fix `merger.ts` (`ignore`/`exclude`/`packs`/default-error downgrades/`allow_exceptions`/multi-tier `architecture`), fail-closed `loader.ts`, and `schema.ts` tightening + adversarial unit tests.
2. **PR 2 — Waiver & Receipt Trust (`0836045`):** Path-aware fail-closed `CODEOWNERS` threaded to all CLI/UI surfaces (`report`, `prSummary`, `dashboard`, `codeLens`, `actions`, `statusMenu`, `PulseTreeProvider`), `max_waiver_ttl_hours`, `history.jsonl` / `waivers/` gitignore & snapshot exclusions, and v2 `signedReceipt.ts` external-key requirement.
3. **PR 3 — Live QA & UI Bugs (`1c551bb`):** Fix `qaMetrics.ts:56` doubling, `dashboard.ts:454` empty QA panel, `hoverProvider.ts` `isTrusted`, `quickFix.ts` `read_only` default, `baselineContentProvider.ts` `?tree=` + `onDidChange`, and `scopeHelpers.ts` `yaml.parseDocument()` + immutable `originalBaselineRef`.
4. **PR 4 — Safety Prompts & Auto-Update-Safe Hooks (`38bb040`):** Confirmation modals on destructive overwrites/reverts/`stopContract`, Claude Code stdin JSON `PreToolUse` hook, version-independent Git hook launcher, and declared `chatParticipants` / `languageModelTools` with dry-run revert.
5. **PR 5 — Workspace Hygiene & Release (`v1.1.0`):** Stray temp test dirs cleaned (`4c3fb00`), `report.ts` missing scorecard dimensions fixed (`0836045`), full test suite green (`29/29` files, `212/212` tests), metadata bumped, and `v1.1.0` released.

---

## 10. Quality Gates & Success Metrics

| Metric | `v1.0.2` Baseline | `v2.0.0` Target | `v2.0.0` Verified Actual |
| --- | --- | --- | --- |
| Policy / waiver fail-open paths | Multiple verified | **0** (adversarially tested) | **0** (`phase6-policy`, `phase6-trust` green) |
| Signed receipt self-sign acceptance | Accepted by default | **Rejected** unless `--allow-self-signed` | **Rejected** (`--public-key` required by default) |
| Graph rule coverage on normal `check` | Changed files only | **100% full graph** via blob-SHA cache | **100% full graph** (`graphIndex.ts`, `20k` cap) |
| Symbol-scope languages | JS/TS + Python (regex) | **7+ languages** via `LanguageAstAdapter` | **8 languages** (JS/TS + Py/Go/Java/Kt/C#/Rust; bundled `web-tree-sitter` WASM) |
| `fast` check latency (`10,000` files) | `2008 ms` | **< 1,000 ms** (with scoped watch + cached graph) | **`984 ms`** (`start`: `1927 ms`, `strict`: `1811 ms`, `stop`: `311 ms`) |
| Worktree / DIRC v4 / SHA-256 support | Broken / silent degrade | **Fully supported** (safe `strict` fallback) | **Fully supported** (`resolveGitDir`, `DIRC` v4 fallback) |
| Simultaneous multi-root repos | Single active root | **All workspace repos live** | **All repos live** (`repos` Map + `refreshBackgroundRepos`) |
| `.intent/*.yaml` authoring | Plain text + no-op schema | **Bidirectional Designer + YAML LSP** | **Bidirectional Designer + hover/completion/def/CodeLens + `yamlValidation`** |
| VS Code `Test Explorer` & `Comments` API | None | **Native policy tests, impact & waiver threads** | **Native Test Explorer + `addCoverage()` badges + `Comments API` threads** |
| Largest single `src/` file | `1,130` lines | **≤ 350 lines** (after decomposition) | **`349` lines** (`controller.ts`; **0** of `191` files > `350`) |
| Webview theme/keyboard/state persistence | Partial / hardcoded colors | **100% ThemeColor, ARIA & reload-safe** | **100% `media/webview.css`, zero `'unsafe-inline'`, ARIA & serializers** |
