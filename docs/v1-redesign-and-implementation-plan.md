# Intent Contract — Deep Redesign & Implementation Master Plan (`v0.4.9` → `v1.0.0`)

> **Date:** 2026-12-25  
> **Baseline Audited:** `v0.4.8` (`Intent-Contract-VS-EXT`)  
> **Current Progress:** **Phase 0 (`v0.4.9`), Phase 1 (`v0.5.0`), Phase 2 (`v0.6.0`), & Phase 3 (`v0.7.0` — Developer Cockpit, including inline gutters, AST Restore Symbol & embedded Visual Builder v2) complete (22/22 test files, 178/178 tests green)**  
> **Goal:** Eliminate all P0 correctness, security, and trust loopholes discovered in the `v0.4.8` audit, redesign the core into a unified multi-root hierarchical policy engine, and deliver best-in-class controls for **Application Architects**, **Developers**, and **Testers / QA / SDETs**.

---

## Table of Contents

1. [Executive Verdict & Guiding Principles](#1-executive-verdict--guiding-principles)
2. [Target Architecture Overview](#2-target-architecture-overview)
3. [Phase 0 — P0 Critical Bug, Security & Integrity Fixes (`v0.4.9`)](#3-phase-0--p0-critical-bug-security--integrity-fixes-v049)
4. [Phase 1 — Unified `ContractEngine`, Performance & Bundling (`v0.5.0`)](#4-phase-1--unified-contractengine-performance--bundling-v050)
5. [Phase 2 — Application Architect Power & 3-Tier Policy Engine (`v0.6.0`)](#5-phase-2--application-architect-power--3-tier-policy-engine-v060)
6. [Phase 3 — Developer Cockpit & Native VS Code Experience (`v0.7.0`)](#6-phase-3--developer-cockpit--native-vs-code-experience-v070)
7. [Phase 4 — Tester / QA / SDET Integrity Suite & AST Upgrade (`v0.8.0`)](#7-phase-4--tester--qa--sdet-integrity-suite--ast-upgrade-v080)
8. [Phase 5 — Enterprise Audit, Hardening & `v1.0.0` Polish](#8-phase-5--enterprise-audit-hardening--v100-polish)
9. [Cross-Cutting Testing & Quality Strategy](#9-cross-cutting-testing--quality-strategy)
10. [Risks, Trade-Offs & Backwards Compatibility](#10-risks-trade-offs--backwards-compatibility)
11. [Recommended First PR Batch](#11-recommended-first-pr-batch)

---

## 1. Executive Verdict & Guiding Principles

**Verdict: Evolutionary Core Redesign — NOT a rewrite from scratch.**

### Keep (Already Defensible & Strong)
- **Zero-LLM deterministic verification** (local, air-gapped, immune to prompt injection, reproducible in CI).
- **Isolated temporary-index Git snapshots** (`refs/intent-contract/baselines/...`).
- **Tamper-resistant baseline policy loading** (`git cat-file blob <policyTree>:<path>`).
- **Multi-format diagram parsing** (Mermaid flowcharts/C4, Markdown section anchors, Draw.io XML/SVG) in `src/architecture/diagramParser.ts`.
- **Tri-surface footprint** (VS Code extension, CLI, stdio MCP server, Git pre-commit/pre-push hooks).

### Redesign (Current Architectural Ceiling)
1. **Flat YAML → 3-Tier Monotonic Policy Hierarchy** (Architect Policy → Tester Quality Gate → Developer Task Contract; downstream tiers can only tighten, never loosen).
2. **Global single-root extension state → Shared multi-root `ContractEngine`** (one implementation used identically by VS Code, CLI, MCP, and hooks).
3. **Regex/token detectors → Pluggable AST adapter layer** (TypeScript Compiler API for JS/TS first, optional WASM `tree-sitter` for Python, Go, Java, Kotlin, C#, and Rust).
4. **Full HTML webview rewrites → Incremental `postMessage` webviews with strict CSP + nonces.**
5. **Subprocess-per-file Git calls → Batched Git IPC + targeted stat-cache validation.**

### Non-Negotiable Engineering Principles
- **Single Source of Truth:** VS Code, CLI, MCP, and Git hooks must produce identical verdicts for the same tree and policy.
- **Monotonic Security:** Neither a developer task contract, `.vscode/settings.json`, nor an AI agent tool call may weaken repo-committed architect or QA policies.
- **Fail-Closed on Ambiguity:** Corrupt expiration timestamps, unverified waiver signatures, or broken policy merges never silently pass.
- **Zero Collateral Data Loss:** Automated remediation (`self_heal_contract`, `revertOutOfScopeFiles`) never deletes legitimate in-scope edits unless explicitly requested.

---

## 2. Target Architecture Overview

```mermaid
flowchart TD
    subgraph Policies["3-Tier Policy Layer (Monotonic Inheritance)"]
        T1["Tier 1: .intent/policy.yaml (Architect, Git-tracked)"]
        T2["Tier 2: .intent/qa.yaml (Tester/QA, Git-tracked)"]
        T3["Tier 3: .intent/tasks/ticket.yaml (Developer, Ephemeral)"]
        T1 --> Merger["Policy Merger and Validator"]
        T2 --> Merger
        T3 --> Merger
    end

    subgraph Core["Shared ContractEngine (src/core/)"]
        Merger --> SM["SessionManager (Map by repoRoot)"]
        Git["Batched Git Adapter (cat-file --batch, update-index --index-info)"]
        AST["AST Adapter Layer (TS Compiler API + optional tree-sitter WASM)"]
        Det["Detectors (Scope, Symbols, Arch, Deps, Risk, Test Integrity, Schemas)"]
        Waiv["Waiver Engine (Granular Rules, Ticket Regex, Approver Check)"]
        SM --> Git
        Git --> Det
        AST --> Det
        Det --> Waiv
    end

    subgraph Surfaces["Unified Delivery Surfaces"]
        VSC["VS Code Extension (Multi-root UI, Decorators, Chat, Test View)"]
        CLI["CLI and CI (text, json, github, SARIF, audit, test-policy)"]
        MCP["MCP Server (stdio JSON-RPC, Scoped Remediation)"]
        HK["Git Hooks (pre-commit, pre-push, PreToolUse advisory)"]
    end

    Waiv --> VSC
    Waiv --> CLI
    Waiv --> MCP
    Waiv --> HK
```

---

## 3. Phase 0 — P0 Critical Bug, Security & Integrity Fixes (`v0.4.9`)

**Objective:** Eliminate silent data loss, policy divergence, baseline pollution, invalid state crashes, and webview XSS exposure **before** starting structural refactors.

### 0.1 Fix Data-Loss Bug in `revertOutOfScopeFiles` & `self_heal_contract`
- **Problem:** `src/runtime/contracts.ts:270-291` builds `violatingFiles = new Set(allFindings.map((finding) => finding.file))` across **all detectors and severities**. When `self_heal_contract` (`src/mcp/server.ts:150-174`) or the Dashboard's **Revert Out-of-Scope Files** button calls `revertOutOfScopeFiles(root)`, it wipes legitimate in-scope edits in files that also have `test_weakening`, `architecture_drift`, `dependencies`, or even `warning` findings.
- **Tasks:**
  - [x] Change `revertOutOfScopeFiles(root, files?, options?)` to filter strictly to `finding.detector === "scope"` (and `finding.rule === "outside_modify" || finding.rule === "read_only"`), preserving active waivers and handling renamed files without duplicate reverts.
  - [x] Return structured remediation details via `revertOutOfScopeFilesDetailed()`: `{ reverted: string[]; skippedNonScopeFiles: string[] }` (plus `previewOutOfScopeRevert()` for modal confirmation).
  - [x] Update `self_heal_contract` in `src/mcp/server.ts:150-174` so it reports accurately which files were reverted for scope violations vs. which files were intentionally preserved because they require targeted code fixes (`test_weakening`, `architecture_drift`, `dependencies`).
  - [x] Update `MissionControlDashboardPanel` button label/count and confirmation modal to display the exact list of files that will be reverted *before* touching the working tree.
- **Files:** `src/runtime/contracts.ts`, `src/mcp/server.ts`, `src/ui/dashboard.ts`, `src/extension.ts`.
- **Verification:**
  - [x] Add regression tests in `test/mcp/server.test.ts` verifying out-of-scope/read-only files are reverted, in-scope files with `architecture_drift` are preserved, passing non-scope files is rejected, and waived scope violations are preserved.

### 0.2 Close Policy Divergence (`ignoredPaths` & `severityOverrides`)
- **Problem:** `src/extension.ts:698-712` applies `intentContract.ignoredPaths` and `intentContract.severityOverrides` only inside VS Code's `performCheck()`, never inside `verifyIntentContract()` (`src/runtime/contracts.ts:52-115`) used by CLI, MCP, and Git hooks.
- **Tasks:**
  - [x] Stop allowing workspace `.vscode/settings.json` to silently downgrade policy `error` findings to `warning` or ignore enforced files during active sessions (logs a `[Policy Parity Notice]` to Output when deprecated settings are set).
  - [x] Move legitimate ignore patterns and severity overrides into the contract YAML schema (`ignore:` and `severity_overrides:` — locked inside `policyTree` and applied in shared `applyContractPolicyAdjustments()`!).
  - [x] Deprecated `intentContract.ignoredPaths` / `severityOverrides` in `package.json` with migration messages pointing to contract YAML.
- **Files:** `src/contract/schema.ts`, `src/detectors/types.ts`, `src/detectors/index.ts`, `src/extension.ts`, `package.json`.
- **Verification:**
  - [x] Add unit test in `test/contract.test.ts` verifying `ignore` and `severity_overrides` are applied inside shared `detectFindings()`. *(Full cross-surface CLI vs VS Code parity integration test remains queued in Phase 1.)*

### 0.3 Unify Session Start & Fix Agent Hot-Sync Baseline Pollution
- **Problem:**
  - `startContract()` (`src/extension.ts:420-481`) and `startContractByName()` (`src/extension.ts:483-526`) duplicate `startIntentContract()` (`src/runtime/contracts.ts:117-195`), bypassing `withRepoLock`, baseline ref verification, and orphan ref cleanup.
  - Both call `syncActiveContractToAgents()` **before** `captureBaseline()` (`src/extension.ts:468-470`, `512-514`), baking generated rule blocks into the baseline snapshot so `stopContract()` leaves dirty Git diffs.
- **Tasks:**
  - [x] Refactor `startContract()` and `startContractByName()` in `src/extension.ts` to delegate directly to `startIntentContract()` in `src/runtime/contracts.ts`.
  - [x] Move `syncActiveContractToAgents()` **after** `captureBaseline()` and `writeSession()`.
  - [x] Implemented `isPureAgentSyncChange()` in `src/config/agentSync.ts` (called by `detectFindings`) so only an exact, untampered generated `INTENT_CONTRACT_ACTIVE_TASK_START..END` block is exempted — any edit to user text or inside the block is still flagged.
  - [x] Route `stopContract()` (`src/extension.ts`) through `stopIntentContract()`.
- **Files:** `src/extension.ts`, `src/runtime/contracts.ts`, `src/config/agentSync.ts`, `src/detectors/index.ts`.
- **Verification:**
  - [x] Unit test in `test/config/agentSync.test.ts` verifies pure generated sync blocks are skipped while tampered blocks or user-instruction edits are still flagged. Lifecycle integration test in `test/core/phase1.test.ts` verifies `start → syncActiveContractToAgents → check → stop → clear` passes with zero findings and leaves user rules intact without stale task text.

### 0.4 Fix Waiver Fail-Open Bugs & `report.ts` Mismatches
- **Problem:**
  - `isWaiverActive()` in `src/state/waivers.ts:11-16` returns `true` when `expires_at` fails `Date.parse()`.
  - `src/state/violations.ts:8` and `src/ui/dashboard.ts:172` check `!waivers.has(finding.id)` instead of `isWaiverActive(...)`.
  - `src/state/report.ts:114-120` checks `forbid.includes("tautological_tests")` and `"dependencies"`, which are not valid enum values in `src/contract/schema.ts:21` (schema uses `"test_weakening"` and `"new_dependencies"`).
  - `src/state/report.ts:239-246` labels plain Git SHA strings as a "Cryptographic Audit Seal".
- **Tasks:**
  - [x] Change `isWaiverActive()` to return `false` (fail-closed) when `expires_at` is present but unparseable.
  - [x] Exported shared `filterActiveFindings(findings, waivers, now)` helper and switched `violations.ts` and `dashboard.ts` to use it.
  - [x] Fix `src/state/report.ts` to check `"test_weakening"` and `"new_dependencies"` accurately (matching `contractSchema`).
  - [x] Rename "Cryptographic Audit Seal" to "Baseline Integrity Reference" (noting it is a Git tree hash reference, not a signature).
  - [x] Added git-tracked PR waiver YAML support (`.intent/waivers/<id>.yaml`) alongside `.intent/waivers.json`, plus fail-closed `exceptions` policy validation (`waivable_rules`, `non_waivable_rules`, `require_ticket_pattern`, `require_approver_codeowners`) in `src/state/waivers.ts`.
- **Files:** `src/state/waivers.ts`, `src/state/violations.ts`, `src/state/report.ts`, `src/ui/dashboard.ts`.
- **Verification:**
  - [x] Updated `test/state/waivers.test.ts` (invalid `expires_at` fails closed + `filterActiveFindings`) and `test/state/report.test.ts` (`Baseline Integrity Reference`).

### 0.5 Harden `scopeHelpers.ts` Against Invalid YAML & Stale Refs
- **Problem:**
  - `markFileReadOnly()` (`src/ui/scopeHelpers.ts:144-196`) can remove the last element from `scope.modify`, violating `modify: z.array(...).min(1)` (`src/contract/schema.ts:7`) and breaking reload.
  - `addFileToScope()` (`src/ui/scopeHelpers.ts:89-142`) handles `!negation` in `read_only`, not in `modify`.
  - `syncBaselineContract()` (`src/ui/scopeHelpers.ts:283-304`) updates `baselineRef` but never updates `originalBaselineRef`.
- **Tasks:**
  - [x] Validate updated contract YAML with `contractSchema.safeParse()` **before** writing to disk in all 4 helpers (`addSymbolToScope`, `addFileToScope`, `markFileReadOnly`, `addPathPatternToScope`).
  - [x] Reject removing the sole positive pattern from `scope.modify` with a clear warning instead of writing invalid empty `scope.modify`.
  - [x] Handle `!negation` removal/override symmetrically for both `scope.modify` and `scope.read_only`.
  - [x] Update `session.originalBaselineRef` (if present) inside `syncBaselineContract()`, and run baseline sync under exported `withRepoLock`.
  - [x] Roll back YAML file on disk to `previousYaml` when baseline sync fails so `.intent/<contract>.yaml` never triggers a self-inflicted policy-integrity error.
- **Files:** `src/ui/scopeHelpers.ts`, `src/runtime/contracts.ts`.
- **Verification:**
  - [ ] Add dedicated unit tests in `test/ui/scopeHelpers.test.ts` covering `min(1)` guard, negation cleanup in `scope.modify`, and rollback on sync failure.

### 0.6 Add Strict Webview CSP, Nonces & XSS Fixes
- **Problem:**
  - None of `architectureInspector.ts`, `dashboard.ts`, or `visualBuilder.ts` define a `Content-Security-Policy` meta tag or script nonces.
  - `visualBuilder.ts:319-328` places `escapeHtml(...)` inside JS single-quoted string literals inside inline `onclick="..."` handlers (HTML decoding exposes JS injection on single quotes/backslashes). `visualBuilder.ts:656` builds HTML via `innerHTML`.
  - `architectureInspector.ts:521-523` embeds raw `${mermaidSrc}` inside `<pre class="mermaid">`, and `escapeAttr` (`666-668`) omits `<`, `>`, and newlines.
- **Tasks:**
  - [x] Created shared helper `src/ui/webviewSecurity.ts` exporting `createNonce()`, `buildCspMeta()`, `escapeHtml()`, and `escapeJsonForScript()`.
  - [x] Added `<meta http-equiv="Content-Security-Policy" ...>` with script nonces across all 3 webviews (`architectureInspector.ts`, `dashboard.ts`, `visualBuilder.ts`).
  - [x] Replaced all inline `onclick="..."` / `onchange="..."` handlers with `data-*` attributes and delegated event listeners inside nonced `<script nonce="${nonce}">`.
  - [x] Passed `mermaidSrc` safely via `<script type="application/json" id="mermaidSrcData">` + `escapeJsonForScript()` and assigned `graphEl.textContent` before `mermaid.run()`.
  - [x] Replaced `innerHTML` node card rendering in `visualBuilder.ts` with `document.createElement`, `replaceChildren()`, and `textContent`.
- **Files:** `src/ui/webviewSecurity.ts` (new), `src/ui/architectureInspector.ts`, `src/ui/dashboard.ts`, `src/ui/visualBuilder.ts`.
- **Verification:**
  - [x] Added regression test in `test/ui/defectsRegression.test.ts` verifying CSP header, nonce script policy, zero inline `onclick`, and escaped malicious `</script><img onerror=...>` node labels in `ArchitectureInspectorPanel`.

### 0.7 Quick Hygiene & Release Script Fixes
- **Tasks:**
  - [ ] Fix `expected_value_changed_with_implementation` (`src/detectors/testWeakening.ts:42-45, 159`): scoped to related/imported production files (queued for Phase 4.2 alongside AST import graph upgrade).
  - [x] Update `scripts/build-vsix.mjs` to keep `package-lock.json` root version fields in sync with `package.json`.
  - [x] Remove hardcoded version fallbacks `"0.4.5"` and `"0.3.0"` in `src/extension.ts` (now reads `packageManifest.version`).
  - [x] Update `package.json` `categories` from `["Other"]` to `["Testing", "Linters", "Programming Languages", "Other"]` and add `keywords` + `galleryBanner`.
  - [ ] Clean stale local `.vsix` / `.zip` artifacts from the workspace root directory when cutting releases (document release dir `out/releases/`).

---

## 4. Phase 1 — Unified `ContractEngine`, Performance & Bundling (`v0.5.0`)

**Objective:** Replace duplicated single-root code with a fast, multi-root-safe core service shared across all 4 surfaces.

### 1.1 Create `src/core/engine.ts` & `SessionManager`
- **Tasks:**
  - [x] Created `src/core/engine.ts` (`ContractEngine` exposing `startSession`, `stopSession`, `getActive`, `check`, `getLatestState`, `getLatestTimings`, `previewRevertOutOfScope`, `revertOutOfScope`, `revertFile`).
  - [x] Created `src/core/sessionManager.ts` (`SessionManager` with `Map<string, RepoSessionState>` keyed by normalized repo root + typed `onDidChange` listener notifications).
  - [x] Wired `SessionManager` + active-editor multi-root switching (`syncActiveWorkspaceFolder`) in `src/extension.ts`.
  - [x] Fixed `VisualContractBuilderPanel.resolveRoot()` in `src/ui/visualBuilder.ts` to use the active editor's workspace folder instead of hardcoding `workspaceFolders[0]`.
  - [x] Routed CLI (`src/cli/index.ts`) and MCP (`src/mcp/server.ts`) through `ContractEngine` for unified `start`/`check`/`revert`/`stop`/`getActive`/`revertOutOfScope` execution.
  - [x] Extracted Status Bar QuickPick HUD (`src/ui/statusMenu.ts`) and scoped workspace watcher (`src/ui/fileWatcher.ts`) from `src/extension.ts` (currently `844` lines).
  - [ ] Full slimming of `src/extension.ts` to `< 250` lines (queued alongside Phase 2/3 UI split).

### 1.2 Eliminate Duplicate / Triple Checks
- **Problem:** `src/extension.ts:696-725` runs `analyzeArchitectureDrift()` twice per check (once inside `detectFindingsForWorkspace` and once right after), and `exportArchitectureDriftDiagram()` (`741-784`) calls `runCheck()` then snapshots, diffs, and analyzes a third time.
- **Tasks:**
  - [x] Added `detectFindingsForWorkspaceDetailed()` in `src/detectors/index.ts` returning `{ findings, architectureAnalysis }` — eliminates duplicate `analyzeArchitectureDrift()` calls in `performCheck()` and `exportArchitectureDriftDiagram()`.
  - [x] Cached `architectureAnalysis`, `lastCheckedTree`, and `lastTimings` per repo root in `SessionManager`.
  - [x] Logged per-stage timings (`snapshotMs`, `diffMs`, `detectMs`, `totalMs`) in `OutputChannel` and returned them from `verifyIntentContract()`.

### 1.3 Batched Git IPC Layer
- **Problem:**
  - `src/git/diff.ts:71-86` spawns 2 `git cat-file blob` subprocesses per changed file.
  - `src/git/snapshot.ts:174-198` (`applyCandidatePaths`) spawns 2 sequential Git subprocesses per changed file.
- **Tasks:**
  - [x] Added `gitStdin()` and streaming `readBlobsBatch(root, objectIds, maxBlobBytes)` in `src/git/cli.ts` (`git cat-file --batch`), and migrated `src/git/diff.ts` to fetch all blobs in one subprocess.
  - [x] Refactored `applyCandidatePaths()` in `src/git/snapshot.ts` to stream all updates/removals via `git update-index -z --index-info`, and batched `ls-files --stage -z` / `ls-tree -r -z` in `createIndexCandidateTree` / `createRevisionCandidateTree`.
  - [x] Upgraded `withRepoLock()` in `src/runtime/contracts.ts`: configurable timeout (`INTENT_CONTRACT_LOCK_TIMEOUT_MS`, default `15s`), jittered exponential backoff (`25ms → 150ms`), and `{ pid, startedAt }` lock metadata with dead-PID stale lock recovery.

### 1.4 Optimize Snapshot Performance (Keep Racy-Git Correctness)
- **Problem:** `src/git/snapshot.ts:68-78` runs `write-tree` + `read-tree` unconditionally on every check, clearing stat-cache metadata on all 3,000+ tracked files and forcing `git add -A` to re-hash every file (`~2.5s` vs `~0.23s` previously).
- **Tasks:**
  - [x] Added `scripts/bench.mjs` (`--files <count>`) and ran a 1,000-file synthetic benchmark: `start` (strict baseline) `4958 ms`, `check` (strict) `5116 ms`, `check` (fast) `2177 ms` (**2.35× faster**), `stop` `855 ms`.
  - [ ] Run full-scale synthetic 3,000-file and 10,000-file benchmarks with `node scripts/bench.mjs --files 3000|10000`.
  - [x] Added `SnapshotMode = "strict" | "fast"` (default `"strict"` for CLI/MCP/hooks/manual checks; `"fast"` used by VS Code auto-check watch loop and selectable via `INTENT_CONTRACT_SNAPSHOT_MODE=fast`). `"fast"` preserves the copied stat cache with `fs.utimes` aligned to the real index timestamp.
  - [x] Implemented binary `DIRC` v2/v3 selective racy-entry invalidation (`src/git/indexReader.ts` wired into `"fast"` mode in `src/git/snapshot.ts`; invalidates only entries with `mtimeMs === 0` or `mtimeMs >= indexMtimeMs - 2000` via `git update-index -z --index-info`, falling back to full reset if all entries are racy, and safely returning `undefined` for v4/SHA-256/invalid headers). Covered by unit & same-second same-length edit tests in `test/core/phase1.test.ts`.
  - [x] Verified the racy-git integration test in `test/git/snapshot.integration.test.ts` remains 100% green.
  - [x] Scoped recursive OS-level workspace watcher (`src/ui/fileWatcher.ts`: `createScopedWorkspaceWatcher`, `isExcludedTopLevel`) to skip `.git`, `node_modules`, `dist`, `out`, `build`, `coverage`, `.vscode-test`, and `files.watcherExclude`, dynamically watching newly created top-level directories.

### 1.5 Stable Finding IDs (So Waivers Survive Whitespace/Line Shifts)
- **Problem:** `src/detectors/finding.ts:15-18` hashes `[detector, normalizedFile, rule, evidence]`. A trivial whitespace change or neighboring line edit changes `evidence`, mutating `id` and silently breaking active waivers.
- **Tasks:**
  - [x] Added optional `anchor` parameter to `makeFinding(...)`, hashing `[detector, normalizedFile, rule, anchor]` for stable `id`, storing `evidenceHash` separately, and preserving `legacyId`.
  - [x] Passed stable anchors in `scope.ts`, `symbolScope.ts`, `dependencies.ts`, `highRisk.ts`, and `architectureDrift.ts`.
  - [x] Added `findWaiverForFinding()` and updated `filterActiveFindings()`, `treeView.ts`, `codeLens.ts`, and `actions.ts` to keep honoring legacy `v0.4.x` waiver IDs.

### 1.6 Bundle Optimization & JSON Schema for `.intent/*.yaml`
- **Tasks:**
  - [x] Externalized `typescript` into a shared lazy-loaded chunk (`sharedTypescriptPlugin` in `esbuild.mjs` → `dist/typescript.js` `3.4 MB` built once; `dist/extension.js` `419.0 KB` down from `3.82 MB`, `dist/cli.js` `307.9 KB` down from `3.71 MB`, `dist/mcp-server.js` `303.7 KB` down from `3.70 MB`; VSIX `2.28 MB` down from `4.24 MB`).
  - [x] Created `schemas/intent-contract.schema.json` (Draft-07), whitelisted `!schemas/**` in `.vscodeignore`, registered under `contributes.jsonValidation` for `.intent/*.yaml` and `.intent/*.yml` in `package.json`, and validated parity in `test/core/phase1.test.ts`.
  - [x] Added YAML snippet templates (`snippets/intent-contract.code-snippets`: `ic-bugfix`, `ic-feature`, `ic-refactor`, `ic-arch`, `ic-docs`, `ic-deps`), registered under `contributes.snippets` for `yaml` in `package.json`, whitelisted `!snippets/**` in `.vscodeignore`, un-ignored in `.gitignore`, and validated in `test/core/phase1.test.ts`.

---

## 5. Phase 2 — Application Architect Power & 3-Tier Policy Engine (`v0.6.0`)

**Objective:** Give software architects real, enforceable, repository-wide control that works for both **greenfield** and **brownfield** codebases.

### 2.1 3-Tier Hierarchical & Monotonic Policy Schema
- **Files:** `src/contract/schema.ts`, `src/contract/merger.ts` (new), `src/contract/loader.ts`.
- **Schema Design:**
  ```yaml
  # Tier 1: .intent/policy.yaml (committed to Git, owned by Architects)
  schema_version: 2
  tier: policy
  name: repo-architecture-policy
  scope:
    read_only: [".github/workflows/**", "infra/prod/**"]
    read_only_symbols: ["src/auth/verifyToken.ts::verifyJwt"]
  architecture:
    mode: layered # layered | diagram | hybrid
    diagram: "docs/system.mmd"
    default_policy: deny_unlisted_edges # or allow_unless_forbidden (brownfield!)
    layers:
      - name: presentation
        globs: ["src/ui/**", "src/web/**"]
        can_depend_on: [application, shared]
      - name: application
        globs: ["src/services/**"]
        can_depend_on: [domain, shared]
      - name: domain
        globs: ["src/domain/**"]
        can_depend_on: [shared]
      - name: shared
        globs: ["src/shared/**"]
        can_depend_on: []
    forbid_edges:
      - from: billing
        to: inventory/internal
        transitive: true
        reason: "Use public InventoryAPI facade"
    rules:
      no_cycles: true
      public_api_only:
        enabled: true
        entry_files: ["index.ts", "index.js", "__init__.py"]
      max_fan_out: 12
    debt_baseline: ".intent/arch-debt.json"
  dependencies:
    mode: allowlist # forbid_all_changes | allowlist | policy
    allowed_packages: []
    banned_packages: ["left-pad", "event-stream"]
    denied_licenses: ["GPL-3.0", "AGPL-3.0"]
    forbid_script_changes: ["preinstall", "install", "postinstall", "test", "build"]
  high_risk:
    packs: [ci_cd, secrets, iac, containers, migrations, api_schemas, agent_configs]
    include: []
    exclude: []
  exceptions:
    waivable_rules: [outside_modify, lockfile_changed]
    non_waivable_rules: [read_only, test_weakening, architecture_drift]
    require_ticket_pattern: "^(JIRA|GH)-[0-9]+$"
    require_approver_codeowners: true
  ```
- **Monotonic Merge Rules & Implementation Status:**
  - [x] Extended `src/contract/schema.ts`, `src/detectors/types.ts`, and `schemas/intent-contract.schema.json` with `schema_version: 2`, `tier: policy|qa|task`, layered/hybrid architecture, `forbid_edges`, `rules` (`no_cycles`, `public_api_only`, `max_fan_out`), `debt_baseline`, `dependencies` policies, `high_risk.packs`, `scope.read_only_symbols`, `exceptions`, and forbid rules `api_breaking_changes` / `destructive_migrations` (full v1 backwards compatibility preserved).
  - [x] Implemented `src/contract/merger.ts` (`mergePolicyStack`, `PolicyMergeError`): unions `read_only`, `read_only_symbols`, `forbid`, `forbid_edges`, `non_waivable_rules`, `banned_packages`; intersects `modify_symbols` and `allowed_packages`; rejects weakening attempts (`severity_overrides` error→warning, `default_policy` deny→allow, `waivable_rules` overriding `non_waivable_rules`, `high_risk.exclude` vs upstream `include`, `ignore` vs upstream `read_only`, re-enabling disabled `allow_emergency_override`).
  - [x] Wired `loadEffectiveContractFromTree` / `loadEffectiveContractFromDisk` in `src/contract/loader.ts`, `src/runtime/contracts.ts`, `src/extension.ts`, and `discoverContracts()` (skipping `tier: policy|qa` when selecting task contracts).
  - [x] Enforced `scope.read_only_symbols` in `src/detectors/symbolScope.ts` even when `modify_symbols` is empty.
  - `read_only`, `read_only_symbols`, `forbid`, `forbid_edges`, `non_waivable_rules`, `banned_packages` = **union** (downstream can only add restrictions).
  - `scope.modify` (Tier 3) = **intersection** / narrowed subset (cannot remove Tier 1 `read_only`!).
  - `default_policy`: `deny_unlisted_edges` always beats `allow_unless_forbidden`.
  - Detect and reject attempts by Tier 3 task contracts to weaken Tier 1/Tier 2 rules with explicit field-level error messages.
  - Keep full backwards compatibility with `v1` single-file `.intent/*.yaml` contracts.

### 2.2 Full-Repo Architecture Audit & Brownfield Debt Ratchet
- **Tasks:**
  - [x] Added `intent-contract audit [--policy <path>] [--save-baseline .intent/arch-debt.json] [--format text|json|sarif]` to CLI (`src/cli/index.ts`), `src/runtime/contracts.ts`, and `ContractEngine`.
  - [x] Added `auditArchitecture()` in `src/detectors/architectureDrift.ts` scanning **all** tracked source files (`git ls-files -z`) for layer breaches, unlisted edges, forbidden edges, cycles, public-API bypasses, and max fan-out violations.
  - [x] **Debt Ratchet:** Implemented `src/architecture/graphAnalysis.ts` (`readDebtBaseline`, `writeDebtBaseline`, `freezeDebtEntry`, `debtKey`). Legacy frozen breaches are excluded from blocking violations (`frozenViolations`), new breaches fail, and resolved baseline entries are reported in `resolvedDebt`.
  - [x] Implemented **transitive edge detection** (`findTransitivePath` BFS) and **Tarjan's SCC algorithm** (`findCycles`) for `no_cycles`, plus `computeNodeMetrics()` (`fanIn`, `fanOut`, `coupling`, `inCycle`).
  - [x] Added **diagram-to-code staleness detection** (`findStaleDiagramEdges`) emitting `stale_diagram_edge` warnings in full-repo audits.
  - [x] Added Mermaid `subgraph` and C4 `System_Boundary`/`Container_Boundary`/`Component_Boundary`/`Enterprise_Boundary` logical group parsing in `src/architecture/diagramParser.ts`.

### 2.3 Deterministic Reverse Architecture Diagram Generator
- **Tasks:**
  - [x] Added VS Code command `intentContract.archInit` (`Intent Contract: Generate Architecture Diagram from Code`) and CLI `intent-contract arch init [--format mermaid|drawio] [--depth 2] [--output <path>]`.
  - [x] Created `src/architecture/generator.ts` building the module dependency graph deterministically (zero LLM) reusing shared import extractors/resolvers across JS/TS, Python, Go, Java, Kotlin, C#, and newly added Rust (`use crate::/super::/self::` and `mod`).
  - [x] Emits clean `.mmd` or `.drawio` files with inline `[glob/**]` tags (verified round-tripping through `parseArchitectureDiagram`) plus `suggestedLayers`.

### 2.4 Monorepo, Public API & Schema Stability Guards
- **Tasks:**
  - [x] Created `src/detectors/monorepo.ts` (`detectMonorepoWorkspaces`) auto-detecting `pnpm-workspace.yaml`, `package.json#workspaces`, `nx.json`, `turbo.json`, `go.work`, and `Cargo.toml` `[workspace]`.
  - [x] Created **Public API Contract Detector** (`src/detectors/apiContract.ts`, enabled via `forbid: [api_breaking_changes]`):
    - Detects breaking removal/narrowing of exported TS/JS functions (including added required params), classes, interfaces (members), and enums (members) via TS Compiler API.
    - Detects breaking removals in OpenAPI (`*.openapi.ya?ml`), GraphQL (`*.graphql`), and Protobuf (`*.proto`, including field tag changes).
  - [x] Created **Database Migration Guard** (`src/detectors/migrations.ts`, enabled via `forbid: [destructive_migrations]`): flags `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, `op.drop_table`/`op.drop_column`, `dropTable`/`dropColumn`, and SQL DDL files missing a `-- down` / rollback marker.
  - [x] Expanded `src/detectors/highRisk.ts` with named risk packs (`ci_cd`, `secrets`, `iac`, `containers`, `migrations`, `api_schemas`, `agent_configs`) while preserving default v1 behavior when `high_risk.packs` is omitted.
  - [x] Expanded `src/detectors/dependencies.ts` with `mode` (`forbid_all_changes`, `allowlist`, `policy`), `allowed_packages`, `banned_packages`, `forbid_script_changes`, and offline `detectDeniedLicenses()` reading local `node_modules/*/package.json`.

### 2.5 Granular Waivers, Ownership & SARIF Export
- **Tasks:**
  - [x] Enforced `exceptions.waivable_rules`, `non_waivable_rules`, `require_ticket_pattern`, and `require_approver_codeowners` inside `validateWaiverAgainstPolicy()`, `filterActiveFindings()`, `verifyIntentContract()`, and `ContractEngine.addWaiver()`.
  - [x] Added **Git-tracked PR Waiver Files** (`.intent/waivers/<id>.yaml`) loaded in `readWaivers()` and written by `writePrWaiver()` when `require_approver_codeowners` is enabled.
  - [x] Added `src/cli/sarif.ts` and `--format sarif` output on CLI `check` and `audit` producing valid SARIF 2.1.0.

### 2.6 Architecture Inspector v2 (Incremental & Interactive)
- **Tasks:**
  - [x] Converted `src/ui/architectureInspector.ts` to static shell HTML + incremental `postMessage` (`updateState`) preserving zoom, active tab, and selected node across re-checks (strict CSP + nonces + DOM `textContent` construction, zero unsafe `innerHTML`).
  - [x] Added interactive **Detail Drawer** on clicking a node: inbound/outbound edges, fan-in/fan-out, coupling score, cycle badge, mapped globs, plus violation actions (`Jump`, `Freeze Debt`, `Copy Edge`, `Revert`).
  - [x] Added view tabs: **Live Drift Overlay**, **Dependency Matrix (DSM)**, **Cycles**, **Stale Edges**, and **Debt Burn-Down**.
  - [x] Added dynamic light/dark VS Code theme switching via `vscode.window.onDidChangeActiveColorTheme` (`setTheme` message).

---

## 6. Phase 3 — Developer Cockpit & Native VS Code Experience (`v0.7.0`)

**Objective:** Make guardrails feel effortless, transparent, and *helpful* in daily coding — zero friction, zero flashing panels, surgical control.

### 3.1 Native Explorer & Editor Affordances
- **Tasks:**
  - [x] **`FileDecorationProvider`** (`src/ui/fileDecorations.ts`): badges files in VS Code Explorer with `RO`, `RO!`, `MOD`, `OUT`, `HR` using `ThemeColor` tinting.
  - [x] **Surgical Remediation — `Revert Hunk` & Hover Actions:**
    - Added `revertHunkToBaseline()` (`src/git/revert.ts`), `revertIntentHunk()` (`src/runtime/contracts.ts`), and `intentContract.revertHunk` restoring only the single diff hunk containing `targetLine` while preserving other edits in the file.
    - Added `IntentContractHoverProvider` (`src/ui/hoverProvider.ts`) showing the enforcing policy tier/detector/rule with clickable `Revert Hunk`, `Open Diff`, `Add to Scope`, `Waive`, and `Revert File` links.
    - Kept `Revert File` as an explicit secondary option.
    - [x] Added inline diff gutter decorations (`src/ui/gutterDecorations.ts`: `IntentGutterDecorator` with error, warning, and modified-hunk bars) and AST-level `Restore Symbol` (`src/ast/tsSymbols.ts`: `extractTsSymbols`, `restoreSymbolFromBaseline`, `revertIntentSymbol`, `intentContract.restoreSymbol`, and hover action link for JS/TS files).
  - [x] **Enhanced Diagnostics:**
    - Populated `diagnostic.relatedInformation` in `src/ui/diagnostics.ts` linking straight to the enforcing diagram or contract/policy YAML.
    - Kept full-line range (`0..MAX_SAFE_INTEGER`).

### 3.2 Multi-View Sidebar Redesign
Split the single tree (`src/ui/treeView.ts`) into 4 focused views inside `intent-contract-sidebar` (`src/ui/sidebarViews.ts`):
- [x] **Active Session & Scope** (`intentContractSession`) — baseline SHA, elapsed timer, allowed/read-only path trees, `Save Checkpoint`, `Copy PR Summary`, `Stop Session`.
- [x] **Findings** (`intentContractFindings`) — group toggle (`By File` | `By Severity` | `By Detector` | `By Persona`), text filter (`intentContract.filterFindings`), inline `Diff` / `Revert` / `Waive`.
- [x] **Waivers & Debt** (`intentContractWaivers`) — grouped into `Active`, `Expiring <24h`, `Expired`, and `Legacy Arch Debt`, with inline `Extend Waiver (+24h)` and `Revoke Waiver` (`extendWaiverTtl` / `revokeWaiver` in `src/state/waivers.ts`).
- [x] **Architecture & QA Pulse** (`intentContractPulse`) — compact counts for boundary breaches, cycles, frozen debt, resolved debt, QA findings, API breaking changes, and migration findings.

### 3.3 Source Control (SCM) Integration & Checkpoints
- **Tasks:**
  - [x] Contributed `scm/title` action button: `intentContract.scmPreCommitCheck` (**Intent Contract Pre-Commit Check**).
  - [x] Added **Baseline Checkpoints** (`src/git/checkpoints.ts` using `refs/intent-contract/checkpoints/<name>`): `saveCheckpoint`, `listCheckpoints`, `rollbackToCheckpoint`, `deleteCheckpoint`, VS Code commands (`intentContract.saveCheckpoint`, `intentContract.rollbackCheckpoint`), and CLI (`intent-contract checkpoint save|list|rollback`).
  - [x] Added **Generate PR Contract Summary** (`src/state/prSummary.ts`, `intentContract.copyPrSummary`) copying a clean Markdown summary block to the clipboard.

### 3.4 Visual Contract Builder v2 & Mission Control v2
- **Tasks:**
  - [x] Converted `MissionControlDashboardPanel` (`src/ui/dashboard.ts`) to static shell HTML + incremental `postMessage` (`updateState`) with inline session **trend sparkline SVG**, `Copy PR Summary` button, and clickable finding rows that jump to editor file/line (zero unsafe `innerHTML`).
  - [x] Added **Preset Template Gallery** (`src/ui/presets.ts`: `Bugfix (Single File)`, `Feature Slice (Code + Tests)`, `Strict Refactor (Freeze Tests)`, `Docs Only`, `Dependency Upgrade`, `Security Hotfix`) exposed via `intentContract.applyPreset`.
  - [x] Added **Auto-Scope Suggestion** (`suggestAutoScope`) and **Impact Preview** (`calculateScopeImpact`) helpers in `src/ui/presets.ts` (unit-tested in `test/core/phase3.test.ts`).
  - [x] Embedded interactive **Preset Template Gallery**, **Auto-Scope Suggestions** (Git diff + open tabs), **Impact Preview**, `api_breaking_changes` / `destructive_migrations` checkboxes, and inline `#formNotice` validation directly inside `VisualContractBuilderPanel` (`src/ui/visualBuilder.ts`, replacing native `alert()` calls).

### 3.5 Native VS Code Chat & Pre-Edit Agent Hooks
- **Tasks:**
  - [x] Added runtime feature-detected **VS Code Language Model Tools** (`src/ui/chatIntegration.ts`: `intent_get_active_contract`, `intent_verify_contract`, `intent_get_remediation`, `intent_revert_out_of_scope`) preserving compatibility with `engines.vscode: ^1.85.0`.
  - [x] Added runtime feature-detected **`@intent` Chat Participant** (`src/ui/chatIntegration.ts`) supporting `/status`, `/check`, `/explain`, `/scope`, `/prompt`, `/audit`.
  - [x] Upgraded `src/config/agentConfig.ts` with optional **Claude Code `PreToolUse` advisory hook** (`installPreEditAdvisoryHook` calling `intent-contract check-path`) and added `intent-contract check-path <file> [--format json]` to CLI (`src/cli/index.ts`).
  - [x] Added OpenAI Codex CLI (`AGENTS.md`) and OpenCode (`.opencode/rules/intent-contract.md`) targets alongside Cursor, Antigravity, Claude Code, and GitHub Copilot.

---

## 7. Phase 4 — Tester / QA / SDET Integrity Suite & AST Upgrade (`v0.8.0`)

**Objective:** Turn Intent Contract into the strongest deterministic anti-"faking green" and test-governance guardrail on the market.

### 4.1 Pluggable AST Adapter Layer (`src/ast/`)
- **Tasks:**
  - [ ] Build `src/ast/adapter.ts` defining a uniform `LanguageAstAdapter` interface:
    - `extractSymbols(source, file): SymbolNode[]` (functions, methods, classes, exports, decorators, exact line/column spans)
    - `extractImports(source, file): ImportRef[]`
    - `extractTestBlocks(source, file): TestBlock[]` (test name, skipped/focused flags, assertions with callee/matcher/args/polarity/await state, mocks, try/catch wrappers)
  - [ ] Implement **`src/ast/tsAdapter.ts`** using the already-bundled TypeScript Compiler API (`JS`, `JSX`, `TS`, `TSX`, `MTS`, `CTS`, `MJS`, `CJS`) — immediately replaces regex in `src/detectors/symbolScope.ts` and token scanning in `src/detectors/testWeakening.ts` / `tautologicalTests.ts` / `architectureDrift.ts` for JS/TS.
  - [ ] Add optional lazy-loaded **`tree-sitter` WASM adapters** for **Python, Go, Java, Kotlin, C#, and Rust** (bring parity so Go/Java/Kt/C# get full assertion-loss, matcher-downgrade, tolerance-widening, and empty-test-block detection — closing the gap at `src/detectors/testWeakening.ts:88-112`!).
  - [ ] Ensure fallback behavior gracefully degrades if WASM fails to load in restricted environments.

### 4.2 Anti-"Faking Green" v2 Detectors
Expand `src/detectors/testWeakening.ts` and `src/detectors/tautologicalTests.ts` to catch sneaky agent shortcuts currently missed:
- [ ] **Test Runner Sabotage:** detect `"test": "true"`, `|| true`, `--passWithNoTests`, `pytest -k nonexistent`, `--bail=0`, or lowered coverage thresholds in `package.json`, `pyproject.toml`, `vitest.config.*`, `jest.config.*`, `.coveragerc`, `Makefile`.
- [ ] **Conditional Assertions:** flag newly introduced `if (...) { expect(...) }` / `if ...: assert ...` inside tests where assertions can silently skip at runtime.
- [ ] **Swallowed Exceptions:** flag `try { expect(...); } catch {}` or `except Exception: pass` wrapping assertions.
- [ ] **Unawaited Async Assertions:** flag `expect(fn()).resolves...` / `.rejects...` missing `await` or `return`.
- [ ] **Mock Escalation:** flag replacing real assertions with `toHaveBeenCalled()`, or newly mocking the **system under test itself** (`vi.mock("./moduleUnderTest")` / `patch("module_under_test.fn")`).
- [ ] **Flaky-Masking Inflation:** flag raised timeouts (`setTimeout(99999)` / `timeout: 60000`), added retries (`retries: 5`), or `xfail(strict=False)`.
- [ ] **Assertion Dilution:** detect net equal assertion count where domain assertions were replaced by trivial `expect(x).not.toBeNull()` / `expect(true).toBe(true)`.
- [ ] **Import-Scoped Expected-Value Checks:** replace repo-wide `implementationChanged` boolean (`src/detectors/testWeakening.ts:42-45, 159`) with actual dependency graph scoping — only trigger `expected_value_changed_with_implementation` when the **module imported by that test** (or same-stem file) changed!

### 4.3 Test Impact Analysis & Coverage / Result Delta Gate
- **Tasks:**
  - [ ] Add **Reverse Import Graph Test Impact**: map modified production files → impacted test files. Optional policy rule `require_tests_for_changes: true` emits warnings/errors when production behavior changes with zero corresponding test updates.
  - [ ] Add **`intent-contract verify-tests --baseline <report> --current <report>`** ingesting standard **LCOV (`lcov.info`), Cobertura XML, JUnit XML, and Vitest/Jest JSON**:
    - Fail if executed test count dropped vs. baseline.
    - Fail if skipped/disabled test count increased.
    - Fail if line/branch coverage dropped on modified files below policy threshold.
    - Zero LLM, works with any existing CI test step.
  - [ ] Add **Requirement / Test-ID Traceability**: optional `requirements: ["REQ-104", "AC-2"]` in task contract checking that matching test tags/titles exist and pass.

### 4.4 QA Integrity View & Policy Self-Testing
- **Tasks:**
  - [ ] Add dedicated **QA Integrity Panel** (or tab inside Mission Control): per-test-file table showing `Assertion Delta (+/-)`, `Matchers Changed`, `Snapshots Changed`, `Mocks Added`, `Skips Added`, `Impacted Untested Prod Files`, and `Coverage Delta`.
  - [ ] Add **`intent-contract test-policy`** (inspired by Conftest/OPA): allow Architects & QA engineers to define `.intent/policy.test.yaml` fixtures containing sample diffs/imports labeled `expect: pass` or `expect: fail` with specific rule IDs, runnable in CI to prove org policies actually work before enforcement.

---

## 8. Phase 5 — Enterprise Audit, Hardening & `v1.0.0` Polish

- [ ] **Signed Audit Receipts:** Optional GPG / SSH / Ed25519 signing of generated compliance certificates (`.intent/reports/compliance-report-*.json` + `.md`) and CI verification command `intent-contract report --verify`.
- [ ] **Historical Drift Trend Store:** Optional local SQLite/JSONL log (`.intent/history.jsonl` — gitignored or CI artifact) tracking violation counts, waiver frequency, and architecture debt over time.
- [ ] **Extension Distribution & Remote-SSH Reliability:**
  - Document Remote-SSH installation troubleshooting (`extensions.verifySignature`, `vsce-sign` OpenSSL/ICU libs on minimal Linux VMs, offline VSIX install).
  - Add automated **GitHub Release workflow** on tag push (`v*`) running `compile`, `test`, `test:smoke`, `vsce package`, SHA-256 checksums, and attaching `.vsix` to GitHub Releases.
  - Keep `vsce` packaging strictly offline-safe (no CDN dependencies, local assets only, zero SVG external badges in `README.md`).
- [ ] **Documentation & Onboarding Refresh:**
  - Update `README.md`, `docs/intent-contract-architecture.md`, `docs/vibe-coding-guide.md`, and walkthrough steps for 3-tier policies, QA Suite, and Architect Workbench.

---

## 9. Cross-Cutting Testing & Quality Strategy

| Test Layer | Location | Must Cover |
|---|---|---|
| **Unit Tests** | `test/**/*.test.ts` | Policy monotonic merger, waiver fail-closed & ticket regex, stable finding IDs, TS/tree-sitter AST adapters, `scopeHelpers` `min(1)` guard, XSS escaping, `revertOutOfScopeFiles` isolation, SARIF validity |
| **Git Integration Tests** | `test/git/*.integration.test.ts` | Racy-git stat check (3,000-file benchmark + same-ms/same-len test), `cat-file --batch`, `update-index --index-info`, checkpoints, `withRepoLock` 30-way contention stress test, `git worktree` support |
| **CLI & MCP Contract Tests** | `test/cli/*.test.ts`, `test/mcp/*.test.ts` | Exit codes (`0`/`1`/`2`), `self_heal_contract` never reverts non-scope files, parity between CLI/MCP/VS Code verdicts, `audit` + debt ratchet, `test-policy`, `verify-tests` |
| **Real Extension Host E2E** | `test/smoke/` + `@vscode/test-electron` | Command registration, multi-root switching, `Ctrl+.` mid-line Quick Fix, `FileDecorationProvider` badges, Architecture Inspector Mermaid SVG render with zero console errors, `postMessage` state updates |
| **Performance Budgets (CI)** | `scripts/bench.mjs` (new) | 3,000-file repo: `start < 1.5s`, warm incremental `check < 500ms`, strict `check < 2.5s`, `extension.js` startup activation `< 150ms` |

---

## 10. Risks, Trade-Offs & Backwards Compatibility

| Risk | Mitigation |
|---|---|
| **Breaking existing `v1` `.intent/*.yaml` contracts** | Keep `schema_version: 1` valid automatically; treat standalone `.intent/*.yaml` files as implicit Tier 3 task contracts with no repo policy unless `.intent/policy.yaml` exists. |
| **Adding `tree-sitter` WASM increases VSIX size & load risk** | Ship TS Compiler API adapter as built-in zero-extra-dep baseline; load `tree-sitter` grammars lazily and gracefully fall back to existing parsers if unavailable. |
| **3,000-file `fast` snapshot mode missing exotic `utimes` tampering** | Default editor watch loop to targeted racy-index check (`fast`), and default CI / `pre-commit` / `pre-push` / `verify_intent_contract` to full verification (`strict`) — configurable in policy. |
| **Stricter waiver rules blocking emergency hotfixes** | Provide explicit `emergency` break-glass mode logged loudly in compliance report, PR comment, and SARIF output (disabled if Tier 1 sets `allow_emergency_override: false`). |
| **Overwhelming developers with too many views/settings** | Progressive disclosure: keep default setup to 1 click ("Start Contract"); hide Architect/QA advanced views unless configured or toggled on. |
| **Lock contention on 30+ parallel CLI calls** | Move read-only checks out of the exclusive lock; add jittered exponential backoff + configurable timeout + dead-PID lock reclamation. |

---

## 11. Recommended First PR Batch (`v0.4.9` — Immediate Execution)

Execute these 5 small, focused, high-value PRs first in order:

1. **PR 1 — Safe Remediation:** Fix `revertOutOfScopeFiles` + `self_heal_contract` + Dashboard modal preview (stops collateral data loss).
2. **PR 2 — Policy Parity & Lifecycle:** Unify `startContract`/`stopContract` with `startIntentContract`/`stopIntentContract`, fix `syncActiveContractToAgents` ordering, and resolve `ignoredPaths`/`severityOverrides` divergence.
3. **PR 3 — Waiver & Scope Integrity:** Fail-closed `isWaiverActive`, fix `report.ts` rule names + audit-seal label, guard `scopeHelpers.ts` against emptying `scope.modify` and update `originalBaselineRef`.
4. **PR 4 — Webview Security:** Introduce `src/ui/webviewSecurity.ts`, add CSP + nonces to all 3 webviews, remove inline `onclick` string interpolation, and safely pass `mermaidSrc`.
5. **PR 5 — Hygiene & Release Pipeline:** Sync `package-lock.json` in `scripts/build-vsix.mjs`, remove hardcoded version fallbacks in `extension.ts`, update `package.json` Marketplace categories/keywords, and bump to `v0.4.9`.

> Once `v0.4.9` lands with 100% green unit/integration/smoke tests, kick off **Phase 1 (`ContractEngine` + batched Git IPC + JSON Schema)** on a feature branch before cutting `v0.5.0`.
