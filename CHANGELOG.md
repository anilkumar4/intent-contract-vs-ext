# Changelog

All notable changes to the **Intent Contract** extension, CLI, and MCP server are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [2.0.4] - 2026-12-27

### Fixed
- **Destructive Action Confirmation Setting (`revertFindingFile`, `revertOutOfScopeWithConfirm`)**:
  - Updated `revertFindingFile()` in `src/ui/actions.ts` and `revertOutOfScopeWithConfirm()` in `src/extension/commands.ts` to respect `intentContract.confirmDestructiveActions: false` consistently alongside `revertHunk` and `restoreSymbol`.

---

## [2.0.3] - 2026-12-27

### Fixed
- **Bundled TypeScript Compiler API Interop (`dist/*.js` / VSIX)**:
  - Added `loadTypeScriptApi()` in `src/util/typescriptLoader.ts` to unwrap `(mod.default ?? mod)` when esbuild's CJS bundle loads externalized `./typescript.js` via dynamic `import("typescript")`.
  - Fixed `TypeError: Cannot read properties of undefined (reading 'fileExists')` across `dist/cli.js`, `dist/mcp-server.js`, `dist/extension.js`, and the packaged VSIX whenever `architecture_drift`, `api_breaking_changes`, `tsAdapter`, or `restoreSymbol` runs.
  - Added regression guard in `test/core/v2-alignment.test.ts` ensuring no raw `import("typescript")` bypasses `loadTypeScriptApi()`.
- **Federated / Tiered `high_risk.secrets` Merging**:
  - Updated `mergeHighRisk()` in `src/contract/merger/sections.ts` to monotonically preserve `high_risk.secrets: true` when merging upstream/extended/task policies instead of dropping it.
- **CLI Waiver Governance CODEOWNERS Resolution**:
  - Updated `waive` in `src/cli/runner/commandsGovernance.ts` to look up the active finding's `rule`, `detector`, and `file` before calling `engine.addWaiver()`, so `exceptions.require_approver_codeowners` and `non_waivable_rules` validate against the real affected file instead of `<unknown>`.

---

## [2.0.1] - 2026-12-26

Post-release alignment patch fixing a broken keybinding command ID, wiring `package.nls.json` and `vscode.l10n.t(...)`, completing Dashboard trend reload persistence, and syncing remaining stale docs.

### Fixed
- **Keybinding Command Mismatch**: Updated `ctrl+alt+i c` / `cmd+alt+i c` in `package.json` from unregistered `intentContract.check` to registered `intentContract.recheck`.
- **Dashboard Reload Persistence**: Updated `src/ui/dashboard/clientScript.ts` to read `vscode.getState()` on startup and call `vscode.setState()` on every render (including `0` violations).
- **Manifest & Runtime Localization Wiring**: Wired `%displayName%`, `%description%`, `%view.session%`, `%view.findings%`, `%view.waivers%`, and `%view.pulse%` in `package.json` to `package.nls.json`, and wired `vscode.l10n.t(...)` (with mock-safe fallback) for bundled keys in `src/ui/statusBar.ts`, `src/ui/sidebarViews.ts`, and `src/ui/treeView.ts`.
- **Docs Sync**: Updated `docs/intent-contract-architecture.md` (Section 12, 11 MCP tools, 23 CLI subcommands, 8-language symbol scope, `984 ms` 10k-file `fast` benchmark), `docs/vibe-coding-guide.md` (`984 ms`), `docs/v2-deep-audit-and-redesign-plan.md` (`fileWatcher.ts` `vscode.workspace.fs` note), `docs/how-to-investigate-issues.md`, `.github/ISSUE_TEMPLATE/bug_report.yml`, and `project_analysis.md`.
- **Regression Guards**: Expanded `test/core/v2-alignment.test.ts` to enforce keybinding command registration, `package.nls.json` token parity, and Dashboard `getState`/`setState` persistence.

---

## [2.0.0] - 2026-12-26

Major v2.0.0 release completing Phase 9 (`5707852`), Phase 10 (`fdef697`), bundled pure-WASM `web-tree-sitter` / binary SQLite / Apache Parquet (`d1dbf3f`), Section 8 top-5 module decomposition (`eeb61d4`), full `≤ 350`-line decomposition across all `src/` modules, strict external-CSS webview CSP (zero `'unsafe-inline'`), VS Code Test Explorer coverage badges, live multi-root background checks, and `v2.0.0` docs/schema alignment (`39/39` test files, `264/264` tests verified).

### Added
- **IDE-Native Developer Experience (Phase 9, `5707852`)**:
  - Simultaneous multi-root repository map (`readonly repos = new Map<string, RepoControllerState>()`) with live background repository checks (`checkSingleRepoState()` / `refreshBackgroundRepos()`) and multi-repo status bar summary.
  - Bidirectional `CustomTextEditorProvider` visual YAML designer (`intentContract.yamlDesigner`), lightweight YAML intelligence (hover, completion, go-to-definition, glob match-count CodeLens), and inline `Comments API` waiver threads (`src/ui/waiverComments.ts`).
  - Shared ThemeColor external stylesheet (`media/webview.css`), panel serializers across Dashboard / Architecture Inspector / Visual Builder, `l10n` bundle (`l10n/bundle.l10n.json`, `package.nls.json`), `viewsWelcome`, `keybindings`, `problemMatchers`, and Workspace Trust declarations.
  - CLI expanded to **23 subcommands** (+ `--version`/`-v`, `--workspace`) and MCP v2 expanded to **11 tools** with `2025-03-26` negotiation, `roots/list`, `resources`, `prompts`, and `dryRun` reverts.
- **QA/SDET Superpowers & Enterprise Control Plane (Phase 10, `fdef697`, `d1dbf3f`)**:
  - Native VS Code Test Explorer controller (`src/ui/testingController.ts`) with LCOV/Cobertura `TestRun.addCoverage()` coverage badges (guarded for VS Code `>= 1.88`).
  - Real diff coverage (`computeDiffCoverage`), branch/function/per-file LCOV & Cobertura metrics, nested JUnit leaf dedup, fail-closed `minCoveragePct`, reverse-import `test_impact` detector, mutation-score ingestion (`intent-contract mutation`), flaky-test quarantine ledger (`.intent/quarantine.yaml` + `intent-contract quarantine`), AST-verified `@req` traceability, Contract Coverage Matrix (scanning untouched repo tests via `src/qa/repoTestScanner.ts`), and policy self-test parity.
  - Pure-WASM `web-tree-sitter` `0.27.3` runtime (`dist/web-tree-sitter.wasm`, `207.77 KB`) with `intent-contract grammars status|install --from <dir>`, plus real binary SQLite 3 (pure-WASM `sql.js`, `dist/sql-wasm.wasm`, `672.15 KB`) and binary Apache Parquet (`hyparquet-writer`) drift history exports — zero native C++ addons (offline VSIX `26 files / 3.2 MB`).
  - Zero-dependency PR/merge-queue attestation helper (`scripts/attest-receipt.mjs`) and `.github/workflows/receipt-attestation.example.yml`.
- **Alignment Regression Tests**: Added `test/core/v2-alignment.test.ts` (3 tests verifying zero `'unsafe-inline'` + ARIA landmarks across all 3 webviews, untouched repo test scanning in the Dashboard Coverage Matrix, and `TestRun.addCoverage()` badge attachment).

### Changed
- **Full `≤ 350`-Line Decomposition (`eeb61d4` + `v2.0.0`)**: Decomposed the top-5 oversized modules plus all 18 remaining `src/` files exceeding 350 lines into focused sub-modules with thin re-export facades. Every `.ts` file under `src/` is now `≤ 349` lines (`191` files, `24,890` lines; largest file: `src/extension/session/controller.ts` at `349` lines).
- **Strict External-CSS Webviews & Accessibility**: Migrated `dashboard`, `visualBuilder`, and `architectureInspector` onto shared `media/webview.css` with VS Code ThemeColors, strict CSP (`buildStrictExternalCsp`), ARIA landmarks/tabs/live regions, and removed `'unsafe-inline'` from `src/ui/webviewSecurity.ts`.
- **Remote-Friendly File Watching**: Switched `src/ui/fileWatcher.ts` to prefer `vscode.workspace.fs` with `node:fs` fallback.
- **10,000-File Benchmark Verification**: Re-ran `scripts/bench.mjs --files 10000` — `start (strict)` `1927 ms`, `check (strict)` `1811 ms`, `check (fast)` **`984 ms`** (< `1,000 ms` target), `stop` `311 ms`.
- **Schema & Documentation Sync**: Updated `schemas/intent-contract.schema.json` `requirements` description, `README.md` (all 23 CLI commands & 11 MCP tools), `project_analysis.md`, `docs/v2-deep-audit-and-redesign-plan.md`, `docs/how-to-investigate-issues.md`, and `.github/ISSUE_TEMPLATE/bug_report.yml`.

### Fixed
- **AST & Multi-Language Hardening (`fdef697`, `d1dbf3f`)**: Fixed `treeSitterAdapter.ts` skip false positives, multiline assertions, mocks, Go `type_spec`, and `collectDecoratorsText` bounds; fixed `tsAdapter.ts` exports/describe.skip/Chai/Cypress/sinon/nock/msw/Promise.all; fixed `multiLangAdapter.ts` Go strings/brace-matching/Python skips; fixed `testIntegrityV2.ts` per-block diffs, dilution bypass, and sabotage patterns; deduplicated `empty_test_block` vs `assertion_free_test`; and updated `resolveBundledTreeSitterWasmPath()` relative depth after decomposition into `src/ast/treeSitter/loader.ts`.
- **Contract Coverage Matrix**: Updated `src/qa/traceability.ts` so untouched repository test files covering contract requirements appear in the Dashboard Coverage Matrix.

---

## [1.3.0] - 2026-12-26

Phase 8 release delivering the blob-SHA incremental full-graph architecture engine, unified multi-language AST detector upgrades, offline policy federation, historical simulation, rule explainer, break-glass overrides, and opt-in offline secret scanning (`35/35` test files, `244/244` tests verified).

### Added
- **Blob-SHA Incremental Graph Index (`6a65995`)**: Added `src/architecture/graphIndex.ts` storing extracted `ImportRef[]` caches keyed by Git blob SHA under `<gitDir>/intent-contract/graph-cache.json` (`20,000` entry cap, atomic tmp+rename writes). Hydrates untouched repo files during normal diff checks whenever `no_cycles`, `transitive forbid_edges`, or `max_fan_out` is enabled.
- **Federated `extends:` + SHA-256 Lockfile (`15f0155`)**: Added `src/contract/federation.ts` supporting offline local relative `extends:` inheritance (cycle-guarded, depth-capped, repo-boundary checked) verified against `.intent/policy.lock.json` SHA-256 digests (fail-closed on tamper/missing lock).
- **Historical Policy Simulation & `--explain` (`15f0155`)**: Added `src/architecture/simulate.ts` + CLI `intent-contract simulate --policy <path> [--since <timespec>] [--limit <n>] [--format text|json]` and `intent-contract check --explain`.
- **Break-Glass Emergency Overrides (`15f0155`)**: Enforced `exceptions.allow_emergency_override` in `src/state/waivers.ts` with mandatory ticket ID, `<= 24h` TTL cap, and `formatEmergencyBanner()` CI stderr notice.
- **Opt-In Offline Secret Content Scanning (`15f0155`)**: Added `high_risk.secrets` in `src/detectors/highRisk.ts` (synced to `schema.ts`, `types.ts`, and JSON Schema) scanning added diff lines offline for AWS/GitHub/Slack/API/Google tokens, private key headers, and high-entropy assignments with redacted evidence.
- **Phase 8 Regression Suites**: Added `test/core/phase8-graph-engine.test.ts` (6 tests), `test/core/phase8-ast-detectors.test.ts` (4 tests), and `test/core/phase8-federation-sim.test.ts` (4 tests).

### Changed
- **Unified AST Fabric Detector Upgrades (`ae1b116`)**:
  - Routed `symbolScope.ts` through `MultiLangStructuralAdapter` for Go/Java/Kotlin/C#/Rust, added Python triple-quoted string masking, `!negation` patterns via `matchesPatterns()`, and concise `=> ({...})` arrow object bodies.
  - Upgraded `apiContract.ts` with TS re-exports, `export default`, class public member removals, OpenAPI JSON+YAML required params/body fields & response codes, GraphQL nullability tightening & multi-value enums, Protobuf enum values, and multi-language public export diffing.
  - Upgraded `migrations.ts` to a comment-stripping SQL statement parser (multiline `DROP\nTABLE`, `ALTER COLUMN ... TYPE`, `RENAME`, `DELETE FROM` w/o `WHERE`, `DROP DATABASE/SCHEMA/INDEX`), Prisma model/field diffs, Django `DeleteModel`/`RemoveField`/`Rename` rules, and SHA-256 collision-free anchors.
  - Upgraded `dependencies.ts` with workspace & `.pnpm` license lookup, offline SPDX expression evaluation, `lockfile_changed` under `mode: "policy"`, Gradle `libs.versions.toml`/`classpath`/`ksp`/`kapt`, and Maven `<dependencyManagement>` / `${prop}` resolution.
- **Monorepo & Generator Enhancements (`6a65995`, `15f0155`)**: Added `tsconfig.json` project `references` path merging and `go.work` module lookup in `architectureDrift.ts`; added untracked non-ignored files, `excludeTests` default, topological layer sorting, and monorepo `packages/*`/`apps/*`/`services/*`/`libs/*` grouping in `generator.ts`.

### Fixed
- **Architecture & Parser Fixes (`6a65995`)**: Read `auditArchitecture()` from `policyTree` (`ls-tree` + `readBlobsBatch`), enforced package-root `public_api_only` via `isNodeRootEntry()`, switched `transitive forbid_edges` to `matchesNodeOrPath` + `findAllTransitivePaths()`, expanded JVM/.NET namespace allowlists, fixed Mermaid `<-.` regex bug, handled undirected links and escaped `splitArguments()`, parsed Draw.io swimlane groups, detected self-loops, switched `debtKey` to JSON-array encoding, used `O(1)`-head BFS queues, passed filtered `effectiveDiff` and collision-safe dedup in `detectors/index.ts`, and honored `ignore`/`severity_overrides`/`modify_symbols` in `checkPathAgainstActivePolicy()`.
- **Manifest Parser Fixes (`ae1b116`)**: Fixed `pyproject.toml` `>=` slicing bug and multi-value same-line GraphQL enum token parsing.

---

## [1.2.0] - 2026-12-26

Phase 7 release hardening the core engine, Git worktree/IPC/diff layer, zero-checkout candidate checks, revert/checkpoint safety, state persistence, monorepo policy inheritance, and native Zod v4 (`32/32` test files, `230/230` tests passing).

### Added
- **Zero-Checkout `VirtualTreeFs` (`21f0fb8`)**: Added `src/git/virtualTree.ts` (`git ls-tree -r -z` + prefetched `tsconfig*.json`, `jsconfig.json`, `go.mod` blobs) and routed `--index`/`--revision` import resolution across JS/TS, Python, Go, Rust, Java, Kotlin, and C# without full-repo temp checkouts.
- **Worktree & Submodule Helpers (`8307ff9`)**: Added `resolveGitDir()` and `resolveGitCommonDir()` handling `.git` file `gitdir:` redirects with `git rev-parse` fallback.
- **Commit-Backed Checkpoints (`f29332e`)**: Upgraded `src/git/checkpoints.ts` to commit-backed refs (`git commit-tree`) storing timestamp, author, contract name, and tree hash, with collision-free slugs, `maxRetention` pruning (default `50`), checkpoint locking, `previewRollbackToCheckpoint()`, and default protection for `.intent/*.yaml` & `.intent/waivers/*.yaml`.
- **Nested Monorepo Policy Inheritance (`f29332e`)**: Wired `src/detectors/monorepo.ts` (`findPackagePolicyCandidates()`) into `src/contract/loader.ts` so task contracts inside detected workspace packages monotonically inherit `<pkg>/.intent/policy.{yaml,yml}` on top of root org policy.
- **Phase 7 Regression Suites**: Added `test/core/phase7-core-snapshot.test.ts` (7 tests), `test/core/phase7-git-diff.test.ts` (6 tests), and `test/core/phase7-state-revert.test.ts` (5 tests).

### Changed
- **Engine Concurrency & Lifecycle (`8307ff9`)**: Added per-repo serialization mutex (`runSerialized()`), `AbortSignal` support, generation/epoch guard (`getEpoch()`/`bumpEpoch()`), and optional `reuseIfTreeMatches` short-circuit on `ContractEngine`. Preserved case-sensitive paths on Linux/POSIX in `SessionManager.normalizeKey()` and isolated failing listeners in `emit()`.
- **Native Zod v4 Migration (`f29332e`)**: Migrated `src/contract/schema.ts` from `zod/v3` to native `zod` v4 (`code: "custom"`); VSIX size moved from `2.39 MB` to `2.63 MB`.
- **State Persistence Hardening (`f29332e`)**: Added `.intent/.history.lock`, `5 MB` rotation (`history.jsonl.1`), and `64 KB` reverse-chunk tail reading in `src/state/history.ts`; added Windows rename retries, temp cleanup, `schemaVersion: 1`, and mismatch warnings in `src/state/session.ts`.
- **Config & Watcher Polish (`8307ff9`, `f29332e`)**: Extended ignored build/cache directories (`.venv`, `target`, `.next`, `vendor`, `__pycache__`, `bin`, `obj`, `coverage`) across `snapshot.ts`, `fileWatcher.ts` (`isExcludedNestedPath()`), and `helpers.ts:isIgnoredPath()` (also ignoring `.intent/.architecture-drift.mmd`, `.intent/reports/`, `.intent/history.jsonl`). Clamped `debounceMs >= 0`, deduplicated `warnOnIgnoredWorkspaceOverrides()`, and reacted live to `onDidChangeConfiguration` (`treeSitterWasmDir`, `files.watcherExclude`, `ignoredPaths`/`severityOverrides`).

### Fixed
- **Token-Safe Repo Locking (`8307ff9`)**: Upgraded `withRepoLock()` to lock inside `resolveGitDir(root)` with random 24-hex tokens, token-verified release, and `.reclaim`-guarded stale-lock cleanup (eliminating linked-worktree `ENOTDIR` failures and TOCTOU unlink races).
- **Snapshot `DIRC` v4 / SHA-256 Fallback & Windows Argv Safety (`8307ff9`)**: Automatically fell back from `fast` to `strict` (`clearIndexStatCache()`) when `parseGitIndex()` returns `undefined` or throws; keyed `indexPathCache` by realpath + `.git` entry signature; replaced `...ignoredFiles` argv spread with `git add -f --pathspec-from-file=- --pathspec-file-nul`; replaced substring `secret`/`token` matching in `shouldTrackIgnoredFile()` with segment/basename boundaries.
- **Side-Effect-Free Candidate Checks & Pre-Baseline Validation (`21f0fb8`)**: Skipped `.intent/.violations.md` writes on `--base`/`--index`/`--revision`; kept `detectDeniedLicenses()` pointed at repo `node_modules`; validated merged Tier 1/2/3 contracts via `loadEffectiveContractFromDisk()` before capturing baselines or writing `.state.json`.
- **Git IPC & Diff Hardening (`21f0fb8`)**: Added configurable timeout (`INTENT_CONTRACT_GIT_TIMEOUT_MS`), `AbortSignal`, `LC_ALL=C`, `-c core.quotepath=false`, and `O(1)`-append `ByteQueue` streaming in `readBlobsBatch()`; switched `parseUnifiedDiff()` to header-path matching, decoded UTF-16LE/UTF-16BE BOM blobs, passed configurable `-c diff.renameLimit=<N>`, skipped submodule (`160000`) blob fetches, and made `maxBlobBytes` configurable.
- **Surgical Revert & Symbol Lock Safety (`f29332e`)**: Fixed pure-deletion off-by-one (`currentCount === 0`) in `revertHunkToBaseline()`, rejected silent full-file reverts on non-`M` / empty-hunk changes without `{ allowFullFileRevert: true }`, preserved `100755` executable mode bits and directory / Windows junction symlink targets, and wrapped `revertIntentSymbol()` in `withRepoLock()` + `resolveRepoFile()` + `ensureSafeParentDirectories()`.

---

## [1.1.0] - 2026-12-26

Phase 6 release closing all verified P0 security, trust, policy-kernel, UI/QA, hook, and manifest gaps from the `v1.0.2` deep audit (`29/29` test files, `212/212` tests passing).

### Security
- **Fail-Closed Policy Kernel (`23c6e90`)**:
  - Added runtime-only `PolicyGuards` in `mergePolicyStack()` so task `ignore` and `high_risk.exclude` cannot bypass upstream `read_only`, `high_risk.include`, `high_risk.packs`, or `non_waivable_rules`, using path-segment prefix checks (`isPathPrefix`) without sibling-directory collisions.
  - Locked built-in `DEFAULT_ERROR_RULES` against runtime severity downgrades unless explicitly allowed upstream, and unconditionally rejected `allow_exceptions: false -> true`.
  - Made `readTierFromTree()` fail closed with `PolicyParseError` and aligned canonical tier discovery across `loader.ts` and `discoverContracts()`.
  - Tightened `src/contract/schema.ts` (trimmed globs, rejected negation-only `scope.modify`, required both `diagram` and `layers` for `hybrid`, and added ReDoS protection on `require_ticket_pattern`).
- **Waiver Trust & Signed Receipt v2 (`0836045`)**:
  - Replaced flat `CODEOWNERS` checks with path-aware last-match-wins matching (`readCodeownersEntries` / `matchCodeownersForFile`) that fails closed when `CODEOWNERS` is missing, empty, or unmatched, and threaded `codeowners` across CLI, runtime, reports, PR summaries, violations, dashboard, CodeLens, actions, status menu, tree view, `PulseTreeProvider`, and extension controllers.
  - Upgraded `signedReceipt.ts` to `schemaVersion: 2` binding `currentTreeHash`, `baselineTreeHash`, `contractSha256`, `headSha`, `activeTiers`, `keyId`, active-only `waiverCount`, and `activeFindingIdsSha256`. Required an external `--public-key` by default (`--allow-self-signed` opt-in), used `.receipt.json` for non-`.md` outputs, and required companion Markdown verification.
- **Hover & LM Tool Safety (`1c551bb`, `38bb040`)**:
  - Scoped `HoverProvider` `md.isTrusted` to `{ enabledCommands }`, escaped Markdown text, passed compact truncated finding payloads, and included `[document.uri]` on `addFileToScope`.
  - Gated `intent_revert_out_of_scope` behind default `dryRun: true` preview requiring **both** `dryRun: false` and `confirm: true` to mutate files.

### Added
- **Upstream `scope.max_modify` ceiling** (`outside_max_modify` error in `detectScope()`, synced in `schemas/intent-contract.schema.json`).
- **Waiver TTL Governance**: `exceptions.require_ttl` and `exceptions.max_waiver_ttl_hours` enforced across waiver creation and `extendWaiverTtl()`, backed by `.intent/.waivers.lock` and atomic temp-rename writes.
- **Modal Destructive-Action Confirmations**: Added `intentContract.confirmDestructiveActions` (default `true`) protecting `stopContract()`, file/hunk/symbol reverts, and overwrite prompts on architecture diagram / preset writes.
- **Auto-Update-Safe Hook Launcher**: Routed `preedit`, `precommit`, and `prepush` hooks through unversioned `dist/cli-launcher.js` using semver directory sorting (`compareSemverDirNames()`) and shared `buildStableLauncherScript()`.
- **Codex & OpenCode Hot-Sync + Manifest Declarations**: Added `AGENTS.md` (no auto-synthesis) and `.opencode/rules/intent-contract.md` targets with MCP-aware verification hints; declared `contributes.yamlValidation` (replacing no-op `jsonValidation`), `contributes.chatParticipants` (`anilkumar4.intent`), and `contributes.languageModelTools`.
- **Phase 6 Regression Suites**: Added `test/core/phase6-policy.test.ts` (6 tests), `test/core/phase6-trust.test.ts` (4 tests), `test/core/phase6-ui-qa.test.ts` (5 tests), and `test/core/phase6-hooks-manifest.test.ts` (6 tests).

### Fixed
- **Additive Multi-Tier Architecture Merging**: Merged `architecture.layers`, `forbid_edges`, `rules`, `node_mappings`, and `diagram` additively across tiers, auto-promoting `diagram` + `layers` to `hybrid` and rejecting `can_depend_on` widening or `debt_baseline` replacement.
- **Self-Inflicted `read_only` History Errors & Report Gaps**: Ignored/excluded `.intent/history.jsonl` in `template.ts` and `snapshot.ts`; added `High-Risk Files` row, `read_only_symbols`, policy-only `dependencies`, `R`/`C`/`T` labels, and active-only PR waiver count to `report.ts`.
- **Live UI/QA Bugs**: Fixed `snapshotsChanged` exponential doubling (`+= 1`) in `qaMetrics.ts`, ensured `#qaContainer` always renders in Mission Control Dashboard, matched `QuickFix` strictly by `diag.code === f.id` with `Revert` preferred on `read_only`/`outside_max_modify` (dropping unconditional `Open Dashboard`), honored validated hex `?tree=` and `onDidChange` in `BaselineContentProvider`, and refactored `scopeHelpers.ts` onto comment-preserving `yaml.parseDocument()`, `withRepoLock()`, glob-safe `patternCoversTarget()`, and immutable `originalBaselineTreeHash`/`originalBaselineRef`.
- **Claude Code `PreToolUse` Hook**: Parsed `tool_input.file_path` from stdin JSON with `ELECTRON_RUN_AS_NODE=1` fallback, exit `2` on block, and idempotent upsert.

---

## [1.0.2] - 2026-12-25

### Fixed
- **Layered & Rule-Only Architecture Parity**:
  - Updated `renderTaskPromptSection()` in `src/config/agentSync.ts` to emit `Architecture policy mode: \`<mode>\`` instead of ``Diagram policy: `undefined` `` when `contract.architecture` has no `diagram` path.
  - Updated `ArchitectureInspectorPanel.buildPayload()` in `src/ui/architectureInspector.ts` to recognize `forbid_edges` and `rules` without `diagram`/`layers` (matching `src/state/report.ts`).
  - Added regression test in `test/config/agentSync.test.ts` (bringing the suite to 25 files / 191 tests).

### Changed
- **Modular Extension Entrypoint**: Split `src/extension.ts` from `1,115` lines down to `109` lines via `src/extension/helpers.ts` (`207`), `src/extension/commands.ts` (`307`), and `src/extension/sessionController.ts` (`570`) with 100% command parity (`32/32` `package.json` commands + internal `intentContract.statusClick`).
- **Benchmark Hardening & Full-Scale Runs**: Updated `scripts/bench.mjs` for Windows `10,000`-file runs (batched 100-file writes, `64 MB` `maxBuffer`, piped git stderr, guarded cleanup) and recorded `3k`/`10k` synthetic benchmarks (`fast` mode `1960 ms` / `2008 ms`).
- **Docs & Diagram Sync**: Refreshed `docs/intent-contract-architecture.drawio`, `project_analysis.md`, `README.md`, `docs/intent-contract-architecture.md`, `docs/how-to-investigate-issues.md`, `docs/vibe-coding-guide.md`, `walkthrough/*.md`, and `.github/ISSUE_TEMPLATE/bug_report.yml`.

---

## [1.0.1] - 2026-12-25

### Fixed
- **Cross-Surface Waiver & Exception Policy Parity**:
  - Updated signed Ed25519 receipt calculation in `src/cli/index.ts` and `chooseCurrentFinding()` in `src/extension.ts` to use `filterActiveFindings(..., contract, codeowners)` instead of raw `waivers.has()`.
  - Passed `contract` (and cached `codeowners` where applicable) into `filterActiveFindings()` across `src/extension.ts`, `src/state/violations.ts`, `src/state/prSummary.ts`, `src/ui/dashboard.ts`, `src/ui/statusMenu.ts`, `src/ui/treeView.ts`, and `src/ui/actions.ts`.
  - Updated `src/state/report.ts` to use `filterActiveFindings()` (honoring `legacyId` and exception policy rules), recognize `layered`/`hybrid` architecture policies without a diagram file, and include `Public API Stability` and `Database Migration Safety` rows when enabled.
  - Updated `syncActiveWorkspaceFolder()` in `src/extension.ts` to refresh Explorer decorations, gutter bars, diagnostics `relatedInformation`, and all 4 sidebar views consistently on repo switch.
- **Test Coverage & Workspace Hygiene**:
  - Added dedicated `test/ui/scopeHelpers.test.ts` covering the `scope.modify` `min(1)` guard, symmetric `!negation` cleanup, `originalBaselineRef` sync, and disk rollback on baseline sync failure.
  - Removed 7 stale local `.vsix`/`.zip` build artifacts from the workspace root.

---

## [1.0.0] - 2026-12-25

Major milestone delivering Phases 0–5: P0 integrity/security fixes, unified multi-root engine, 3-tier monotonic policy governance, Developer Cockpit, multi-language QA Integrity Suite, and offline-safe enterprise audit receipts.

### Added
- **3-Tier Monotonic Policy Engine (Phase 2)**:
  - Support for `schema_version: 2`, `tier: policy | qa | task`, layered/hybrid architecture rules (`forbid_edges` with BFS transitive checks, Tarjan SCC `no_cycles`, `public_api_only`, `max_fan_out`), `dependencies` policies (allowlist, banned packages, protected scripts, offline license checks), named `high_risk.packs`, `scope.read_only_symbols`, and granular `exceptions`.
  - Monotonic merger (`src/contract/merger.ts`) rejecting downstream weakening attempts; full backwards compatibility with `v1` contracts.
  - Full-repo `intent-contract audit` with `.intent/arch-debt.json` brownfield debt ratchet, stale diagram edge detection, and Mermaid `subgraph` / C4 boundary parsing.
  - Deterministic reverse architecture diagram generator (`intent-contract arch init` & `intentContract.archInit`) emitting Mermaid/Draw.io with inline `[glob/**]` tags across JS/TS, Python, Go, Java, Kotlin, C#, and Rust.
  - Public API contract guard (`src/detectors/apiContract.ts`), destructive migration guard (`src/detectors/migrations.ts`), monorepo workspace detection (`src/detectors/monorepo.ts`), PR waiver YAML files (`.intent/waivers/*.yaml`), and SARIF 2.1.0 CLI output (`--format sarif`).
- **Developer Cockpit & Native VS Code Experience (Phase 3)**:
  - 4-view sidebar (`Active Session & Scope`, `Findings` with file/severity/detector/persona grouping & filtering, `Waivers & Debt` with revoke/extend `+24h`, and `Architecture & QA Pulse`).
  - Explorer `FileDecorationProvider` badges (`RO`, `RO!`, `MOD`, `OUT`, `HR`), inline gutter error/warning/modified-hunk bars (`src/ui/gutterDecorations.ts`), hover actions (`src/ui/hoverProvider.ts`), diagnostic `relatedInformation` links, surgical `Revert Hunk`, and AST-level `Restore Symbol` (`src/ast/tsSymbols.ts`).
  - Git baseline checkpoints (`src/git/checkpoints.ts`), SCM pre-commit check button, PR contract summary generator, and `intent-contract check-path <file>` CLI.
  - Incremental `postMessage` **Architecture Inspector v2** (Detail Drawer, DSM, Cycles, Stale Edges, Debt Burn-Down, light/dark theme switching), **Mission Control v2** (trend sparkline SVG, clickable jump rows, QA Integrity Panel), and **Visual Builder v2** (Preset Template Gallery, Auto-Scope Suggestions, Impact Preview, inline validation).
  - Runtime feature-detected `@intent` Chat Participant & VS Code LM tools (`src/ui/chatIntegration.ts`), plus Codex CLI, OpenCode, and idempotent Claude Code `PreToolUse` advisory hook targets.
- **Multi-Language QA Integrity Suite & AST Upgrade (Phase 4)**:
  - Pluggable AST adapter layer (`src/ast/adapter.ts`), TypeScript Compiler API adapter (`src/ast/tsAdapter.ts`), zero-dependency `MultiLangStructuralAdapter` (`src/ast/multiLangAdapter.ts`), and lazy local `TreeSitterWasmAdapter` (`src/ast/treeSitterAdapter.ts`, configured via `intentContract.treeSitterWasmDir`).
  - Full Python, Go, Java, Kotlin, C#, and Rust test-weakening parity (including `.cs` and inline Rust `#[test]`/`#[ignore]`/`assert_eq!` detection and 4-arg Go `assert.InDelta`).
  - Anti-"Faking Green" v2 detector (`src/detectors/testIntegrityV2.ts`), test impact analysis (`require_tests_for_changes`), multi-format report delta gate (`intent-contract verify-tests` for LCOV, Cobertura, JUnit, Vitest/Jest JSON), requirement traceability, and policy self-testing (`intent-contract test-policy`).
- **Enterprise Audit & Release Pipeline (Phase 5)**:
  - Built-in Ed25519 signed audit receipts (`intent-contract report --sign-key` / `--verify`) and opt-in JSONL drift history store (`.intent/history.jsonl`, `intent-contract history`).
  - Tag-triggered GitHub Release workflow (`.github/workflows/release.yml`) publishing offline-safe `.vsix` + `.sha256` checksums, plus `docs/remote-ssh-troubleshooting.md` and refreshed README/architecture docs.

### Changed & Fixed
- **Safe Remediation (Phase 0)**: Scoped `revertOutOfScopeFiles` / `self_heal_contract` strictly to scope violations (preserving in-scope files with non-scope findings and active waivers), with modal preview before reverting.
- **Policy Parity, Waivers & Webview Security (Phase 0)**: Unified `startContract`/`stopContract` through `startIntentContract`/`stopIntentContract`, fixed `syncActiveContractToAgents` ordering, moved `ignore`/`severity_overrides` into contract YAML, made invalid `expires_at` waivers fail closed, fixed `report.ts` forbid rule names and baseline reference label, hardened `scopeHelpers.ts`, and added strict CSP + nonces removing inline handlers and unsafe `innerHTML` across all 3 webviews.
- **Performance & Bundling (Phase 1)**: Added shared multi-root `ContractEngine` / `SessionManager`, batched Git IPC (`cat-file --batch`, `update-index -z --index-info`), `fast`/`strict` snapshot modes with binary `DIRC` v2/v3 selective racy invalidation, scoped OS watcher, bundled JSON Schema & YAML snippets, `scripts/bench.mjs`, and shared lazy-loaded `dist/typescript.js` chunk (VSIX ~`2.37 MB`, down from `4.24 MB`).
- **Scoped Expected-Value Check (Phase 4)**: Limited `expected_value_changed_with_implementation` to imported, same-stem, or same-directory production files.
- Removed external `img.shields.io` SVG badge from PR comment Markdown for strict offline safety.

---

## [0.4.8] - 2026-11-27

### Fixed
- **D21 (Architecture Inspector Mermaid Graph Rendering)**:
  - Bundled `mermaid.min.js` into `media/` during build and loaded it locally in `ArchitectureInspectorPanel` (`src/ui/architectureInspector.ts`) via `webview.asWebviewUri(...)`, eliminating the external CDN dependency.
  - Switched `mermaid.initialize` to `startOnLoad: false` and invoked `mermaid.run({ nodes })` after DOM ready (or immediately when already loaded), with error fallback notice handling.
- **Full-Line Diagnostic Range for Quick Fix**:
  - Updated `FindingDiagnostics.update` in `src/ui/diagnostics.ts` to mark the full line (`Range(lineIndex, 0, lineIndex, Number.MAX_SAFE_INTEGER)`) instead of columns `0–1`, so `Ctrl+.` offers Intent Contract Quick Fixes regardless of cursor column.
- **Regression Coverage**:
  - Added regression tests in `test/ui/defectsRegression.test.ts` for full-line diagnostic ranges and bundled Architecture Inspector Mermaid output.

---

## [0.4.7] - 2026-11-25

### Fixed
- **Working-Tree Snapshot Racy-Git Reliability**:
  - Updated `createWorkingTreeSnapshot` in `src/git/snapshot.ts` to reset the copied temporary index's stat cache via `git write-tree` + `git read-tree` before running `git add -A`.
  - Prevents Git's racy-git stat check from skipping same-timestamp, same-byte-length edits when `copyFile` advances the temporary index's `mtime`.
  - Added integration regression coverage in `test/git/snapshot.integration.test.ts`.

---

## [0.4.6] - 2026-11-25

### Fixed & Improved
- **Symbol Scope Quick Fix Resolution**:
  - Updated `IntentContractCodeActionProvider` in `src/ui/quickFix.ts` to extract the symbol name from `symbol_scope` finding messages (`Changed symbol "<name>"`, ignoring `<top_level>`) before falling back to the word under cursor, so Quick Fix offers `Add symbol "<name>" to scope.modify_symbols` from any line inside a modified function body.
- **CI & Packaging Compliance**:
  - Replaced SVG badge with local PNG for `vsce` packaging compliance and hardened `architectureDrift` test fixtures.
  - Updated documentation, license holder details, and added a regression test in `test/ui/defectsRegression.test.ts`.

---

## [0.4.5] - 2026-11-03

### Fixed & Hardened (Regression & Concurrency Release)
- **D18 (Theme-Aware Monochromatic Activity Bar Vector)**:
  - Replaced multi-color gradient fills in `media/activitybar.svg` with a clean, single-color `currentColor` outline vector.
  - Aligns with VS Code's activity bar alpha-mask rendering pipeline, eliminating grey blob artifacts while preserving the full brand shield, contract document, folded corner, and signature checkmark across light, dark, and high-contrast themes.
  - The rich multi-color transparent PNG (`icon.png`) remains active for VS Code Marketplace and Extension Details headers.
- **D19 (Visual Contract Builder Single Cancel Action)**:
  - Removed duplicate `Cancel` string argument from the modal warning dialog in `src/ui/visualBuilder.ts`.
  - VS Code's modal dialog (`{ modal: true }`) natively provides a Cancel action; the overwrite prompt now cleanly displays `Overwrite · Cancel` without repetitive duplicate options.
- **D12 (Automated Test Window Dialog Fallback)**:
  - Separated template existence check from interactive dialog presentation.
  - In headless CI runners or automated test windows where modal dialogs are suppressed or throw, contract saving safely aborts rather than accidentally overwriting existing contracts.
- **D20 (Concurrent Session Lock & Baseline Ref Self-Healing)**:
  - Hardened `withRepoLock` by doubling retry attempts (120 attempts / ~6 seconds) and catching transient Windows file locking errors (`EBUSY`, `EPERM`, `EACCES`) alongside `EEXIST`.
  - `stopIntentContract` removes session state before releasing references, and `pruneOrphanBaselineRefs` actively inspects current session state to ensure active baseline references are never pruned.
  - `ensurePolicyBaselineRef` automatically validates and re-pins missing baseline references in Git before any verification or hook check runs, preventing `git gc` from pruning unreferenced tree objects.
  - In the event that a baseline tree was already purged from Git, cleanly cleans up the dead session and provides actionable guidance rather than failing with exit code 2.
- **Lazy Extension Workspace Activation**:
  - Removed global `onStartupFinished` activation event in `package.json`, ensuring the extension activates lazily only in workspaces containing Intent Contract configurations (`.intent/*.yaml`, `.intent/*.yml`, `.intent/.state.json`) or when an Intent Contract command is invoked.

---

## [0.4.4] - 2026-10-29

### Fixed & Improved
- **Vibrant Brand Vector Activity Bar Icon**:
  - Restored the authentic Intent Contract brand visual identity in `media/activitybar.svg`.
  - Replaced the temporary monochrome shield with a rich vector SVG rendering the electric violet/purple outer shield (`#8B5CF6` to `#6D28D9`), deep translucent purple interior, contract document with folded dog-ear corner and clause lines (`#A78BFA`), and the signature glowing neon checkmark (`#9333EA` to `#C084FC`).
  - Background is 100% transparent with zero bounding rectangle, displaying sharp and vibrant in both light and dark IDE themes.
- **Transparent Root Extension Icon**:
  - Processed `icon.png` to remove opaque dark navy (`#191643`) background pixels, ensuring the extension icon renders cleanly on all marketplace and Extension Details surfaces without dark square artifacts.
- **Real Git Hook Enforcement Testing**:
  - Verified and integrated end-to-end integration tests for Git pre-commit and pre-push hook execution, confirming that attempts to commit or push active contract violations are strictly blocked.

---

## [0.4.3] - 2026-10-29

### Fixed & Hardened (Deep Black-Box Evaluation & Reliability Release)
- **D1 (Quick Fix Source Alignment)**:
  - Updated `IntentContractCodeActionProvider` to match diagnostics with source `Intent Contract` as well as `intent-contract`, restoring Quick Fix code actions (`Ctrl+.`) on all emitted contract diagnostics.
- **D2 & D9 (Live Policy Refresh & Dynamic Prompt Sync)**:
  - Centralized `reloadActiveContractAndSync` in `src/extension.ts` and `src/ui/scopeHelpers.ts`. Authorized scope edits now refresh the in-memory policy baseline immediately and re-sync AI agent prompt files so agents operate under identical current boundaries.
- **D3 (Verification Settings Implementation)**:
  - Wired `intentContract.ignoredPaths` and `intentContract.severityOverrides` directly into workspace check verification, ensuring manual and automated checks respect custom ignored patterns and rule severity overrides.
- **D4 (Accurate Audit Ledger Scope Column)**:
  - Refactored Section 3 modified files ledger in `src/state/report.ts` to compute actual scope status (`ðŸ›¡ï¸ In-Scope`, `âš ï¸ Out of Scope`, `ðŸ”’ Read-Only`) based on findings and contract policy rather than hardcoding `In-Scope`.
- **D5 (Truthful Scorecard Certification)**:
  - Optional and unconfigured detectors (e.g. architecture drift without a diagram, disabled test weakening or dependencies in `forbid`) are now certified as `âšª Not Configured` or `âšª Not Evaluated` instead of falsely claiming `âœ… PASS`.
- **D6 (Audit Waiver History & Expired TTL Separation)**:
  - Passed complete waiver history to compliance reports so historical/expired waivers appear in Section 5 audit tables while strictly suppressing findings only for active (non-expired) waivers.
- **D7 (MCP Self-Heal Warning Retention)**:
  - Corrected MCP `self_heal_contract` to return warning findings and accurate violation counts when a changeset passes without errors but retains out-of-scope warnings.
- **D8 (Wildcard Read-Only Exception Support)**:
  - Enhanced scope helpers (`addFileToScope`, `markFileReadOnly`, `addPathPatternToScope`) to add negative exclusion patterns (`!path`) when modifying paths covered by wildcard read-only rules (e.g., `src/shared/**`).
- **D10 (Strict CLI Report Option Parsing)**:
  - Added strict `parseReportOptions` in `src/cli/index.ts`, rejecting misspelled flags (e.g., `--outpt`) and missing values with actionable stderr errors and exit code 2.
- **D11 (CodeLens Active Waiver Filtering)**:
  - Passed waivers into `IntentContractCodeLensProvider`, filtering out waived findings so active warning counts reflect true suppressed state.
- **D12 (Visual Builder Overwrite Protection)**:
  - Added modal confirmation in Visual Contract Builder before overwriting existing `.intent/<contract>.yaml` template files, preventing accidental data loss.
- **D13 (Visual Builder Active Editor Symbol Pre-Capture)**:
  - Pre-captured active editor text and symbol tokens before focusing webview panels, eliminating race conditions in symbol suggestions.
- **D14 (MCP Launcher Execution Hardening)**:
  - Updated generated stable MCP launchers to execute exported `runMcpServer` runners directly or spawn Node processes with inherited stdio, ensuring tools and JSON-RPC initialize correctly across relocations and extension updates.
- **D15 (Visual Builder Name Sanitization & Safe Activation)**:
  - Sanitized contract identifiers passed to session starter callbacks and eliminated fallback to unrelated contracts when an explicit contract name is requested.
- **D16 (Atomic Session State & Concurrency Lock)**:
  - Replaced non-atomic `.state.json` writes with temp-file write and atomic rename, added `.git/intent-contract.lock` serializing concurrent `start`/`stop` calls, and pruned orphaned baseline refs on stop.
- **D17 (Windows Transient Lock Retries & Safe Cleanup)**:
  - Added retry logic with exponential backoff for transient Windows file locks (`EBUSY`, `EPERM`, `Permission denied`) during Git operations, and hardened temp directory cleanup in finally blocks to never alter check verdicts.

---

## [0.4.2] - 2026-10-28

### Fixed
- **Transparent Monochromatic Activity Bar Icon**:
  - Replaced solid `icon.png` in `viewsContainers.activitybar` and `views.intent-contract-sidebar` with a native 24x24 vector SVG icon (`media/activitybar.svg`).
  - Uses `fill="currentColor"` on a transparent background, eliminating the solid black square artifact in the left rail and rendering a crisp, theme-aware shield symbol.
- **Mermaid Flowchart Subgraph DOM Alignment**:
  - Refactored `Lifecycle & Architecture Flow` diagram in `docs/vibe-coding-guide.md`.
  - Moved cross-subgraph transitions outside cluster blocks to avoid duplicate cluster parent assignments in Mermaid's layout engine.
  - Replaced unescaped `&` characters with semantic words, resolving the `Cannot read properties of null (reading 'getAttribute')` rendering crash in VS Code / Antigravity IDE Markdown previewers.

---

## [0.4.1] - 2026-10-28

### Fixed & Improved
- **Agent Prompt Hot-Sync Baseline Ordering & Clean Cleanup**:
  - `syncActiveContractToAgents` is now awaited *before* `captureBaseline` during contract startup, ensuring injected prompt blocks are incorporated into the initial baseline and eliminating self-inflicted scope warnings or high-risk findings.
  - Guarded `.github/copilot-instructions.md` so it is only updated if the file already exists, avoiding false creation merely because a repository contains `.github/workflows/`.
  - Added clean file unlinking in `clearActiveContractFromAgents`: files created solely for Intent Contract with no other user content are deleted when stopping a session, leaving zero dormant untracked files behind.
- **Dynamic Test Fidelity Dashboard Hints**:
  - Replaced narrow static hint with dynamic `formatTestFidelityHint` in `MissionControlDashboardPanel`, accurately reflecting matcher downgrades (`toBe` â†’ `toBeTruthy`), deleted assertions, skipped tests, widened tolerances, and modified snapshots.
- **Context-Aware Waiver Justifications**:
  - Implemented `getContextualWaiverTemplates` in `src/ui/actions.ts` providing tailored justification suggestions per detector (`high_risk_files`, `dependencies`, `test_weakening`, `architecture_drift`, `symbol_scope`, `scope`).
  - CI/CD workflow edits now suggest pipeline and emergency build justifications rather than generic refactoring.
  - Added pre-filled confirmation input box allowing instant Enter confirmation or custom refinement with ticket IDs.

---

## [0.4.0] - 2026-10-28

### Added
- **Automated Waiver Expiry / Time-To-Live (TTL)**:
  - Added optional `expires_at` ISO date property to `Waiver` interface in `src/state/waivers.ts`.
  - Added `isWaiverActive` helper ensuring expired waivers automatically re-open active error findings across extension, CLI, and MCP checks.
  - Interactive duration picker in VS Code waiver workflow (`Permanent`, `1 Hour`, `24 Hours`, `7 Days`, `30 Days`).
  - Active and expired waiver status tracking in Session Compliance Reports.
- **AI Safety CI Badge & PR Comment Generator**:
  - Added `generateBadgeSvg(passed)` to generate vector SVG badges (`passing` in green vs `failing` in red).
  - Added `generatePrCommentMarkdown(ctx)` for automated Pull Request comment formatting in GitHub Actions and GitLab CI.
  - Added `--badge <path>` and `--pr-comment <path>` flags to `intent-contract report` CLI command.
- **Interactive Architecture Diagram Node Scoping**:
  - In Visual Contract Builder (`src/ui/visualBuilder.ts`), selecting an architecture diagram dynamically discovers all architecture nodes and provides 1-click `+ Modify` and `ðŸ”’ Read-Only` scoping shortcuts, auto-generating `node_mappings`.
  - In Visual Architecture Drift Inspector (`src/ui/architectureInspector.ts`), added an interactive Architecture Nodes table with direct `+ Add to Scope` and `ðŸ”’ Lock Read-Only` actions that dynamically update the active contract baseline in Git via `updateContractInBaseline`.

---

## [0.3.0] - 2026-10-28

### Added
- **Sub-Second Diagnostic Latency**:
  - Reduced default diagnostic debounce from 800 ms to 300 ms (`intentContract.debounce`).
  - Optimized file change detection to skip large un-tracked directories like `node_modules` and build outputs, cutting status scan times by over 80%.
  - Parallelized Git tree comparison engine with fast-exit optimizations for unchanged trees.
  - Overall end-to-end contract verification latency is now **~600â€“900 ms** (well below the 1.5-second target).
- **Resilient MCP Server Configuration**:
  - Generated Model Context Protocol (MCP) server configurations now survive extension updates without breaking or pointing to stale versioned folders.
  - Automatically maintains backward compatibility across extension upgrades.
- **Git Staging & Push Guardrails**:
  - Added `--index` flag to `intent-contract check` for verifying candidate changes staged in the Git index prior to commit.
  - Added `--revision <commit-sha>` flag to `intent-contract check` for verifying exact commits during Git push operations.
  - Enhanced `pre-commit` hook to automatically check staged index changes.
  - Enhanced `pre-push` hook to verify each commit SHA being pushed to remote branches, blocking unauthorized changes or weakened tests from leaving the local machine.
- **Enterprise Architecture Diagrams**:
  - Clean 5-column orthogonal layout design for system architecture diagrams with clear directional swimlanes and module boundaries.
- **Vibe Coding Best Practices Guide**:
  - Comprehensive guide and workflow documentation detailing how Intent Contract guards developers against silent scope creep, test weakening ("faking green"), supply-chain hallucinations, and architecture erosion when pairing with autonomous AI agents (Cursor, Claude Code, GitHub Copilot, and Google Antigravity).
- **Dedicated Activity Bar Container**:
  - Elevated Intent Contract to a dedicated, first-class view container on the primary Activity Bar (left sidebar) with quick session controls and findings management.
- **Interactive Visual Contract Builder**:
  - Built-in visual contract creator webview (`Intent Contract: Visual Contract Builder`) that allows developers to define task boundaries, allowed file globs, symbol constraints, and forbidden risks without manually editing YAML. Includes automated workspace directory detection, active-editor symbol extraction, and 1-click AI task prompt generation.
- **Native Getting Started Walkthrough**:
  - 5-step interactive onboarding walkthrough integrated natively into VS Code's Welcome experience to guide new developers through task boundary definition, agent connection, and safe pushing.
- **Live Mission Control Dashboard (Option A)**:
  - Interactive webview panel (`Intent Contract: Open Mission Control Dashboard`) providing real-time health scorecards across Scope Adherence, Test Fidelity, Dependency Security, and Architectural Boundaries.
  - Generates 1-click corrective agent prompts with complete finding context and precise remediation guidance.
  - Direct controls for 1-click out-of-scope reverts, re-checking, stopping sessions, and launching the Visual Contract Builder.
- **Interactive Visual Architecture Drift Inspector (Option B)**:
  - Visual diagram explorer (`Intent Contract: View Architecture Drift Inspector`) rendering the baseline architecture diagram overlaid with live compliance edges.
  - Highlights allowed module links in green and renders offending cross-module imports as highlighted red dashed arrows.
  - Provides a breach triage table with direct "Jump to Line" editor navigation and "Revert" actions for offending imports.
- **In-Editor Symbol & Scope Helpers (Option C)**:
  - Context menu actions in editor and file explorer: `Intent Contract: Add Symbol to Active Scope`, `Intent Contract: Add File to Active Scope (Modify)`, and `Intent Contract: Mark File as Read-Only`.
  - Automatically updates `.intent/*.yaml` and dynamically synchronizes the active Git baseline tree so contract boundaries expand or contract without restarting sessions or losing baseline snapshots.
- **MCP 2.0 Autonomous Agent Self-Healing Tools (Option D)**:
  - Added `get_remediation_instructions` tool to provide structured, actionable step-by-step guidance for autonomous agents (Cursor, Claude Code, GitHub Copilot, Google Antigravity).
  - Added `self_heal_contract` tool for autonomous remediation, safely reverting out-of-scope file modifications while preserving valid in-scope progress.
- **Ambient In-Editor Scope CodeLens**:
  - Non-intrusive status indicators at line 1 of files during active sessions (`ðŸ›¡ï¸ Intent: In-Scope`, `ðŸ”’ Intent: Read-Only`, `âš ï¸ Intent: Out of Scope`) with 1-click quick actions to add to scope or lock as read-only.
  - Added `intentContract.enableCodeLens` configuration setting (enabled by default).
- **Dynamic Agent Prompt Hot-Sync Engine**:
  - Automatically syncs active task intent, permitted file globs, symbols, and forbidden policies into active agent instruction files (Cursor `.cursor/rules/`, Google Antigravity `.agents/rules/`, Claude Code `CLAUDE.md`, and GitHub Copilot `.github/copilot-instructions.md`).
  - Preserves user custom instructions outside managed comment blocks and cleans up automatically when sessions stop.
- **Full Architectural & UX Documentation Overhaul**:
  - Updated `docs/intent-contract-architecture.md` and `README.md` with complete architectural diagrams, UI layers, CodeLens mechanics, and MCP 2.0 autonomous agent correction loops.
- **Interactive Quick-Fix Code Actions (`src/ui/quickFix.ts`)**:
  - Native VS Code QuickFix (`Ctrl+.` / ðŸ’¡) actions on active contract diagnostics to add files to scope, revert files to baseline, add symbols to modify scope, or inspect in the Architecture Inspector.
- **Interactive Status Bar HUD & Quick Switcher**:
  - Clicking the Status Bar shield opens a rich quick-action launcher with live session status, 1-click dashboard navigation, agent prompt copying, compliance report generation, manual recheck, and contract switching.
- **Session Audit & Compliance Report Generator (`src/state/report.ts`)**:
  - Added `Intent Contract: Export Session Compliance Report` (`intentContract.exportReport`).
  - Generates enterprise-ready compliance certificates in `.intent/reports/compliance-report-<timestamp>.md` with an AI Safety Scorecard across 5 dimensions, modified files ledger, and cryptographic Git audit seal.
- **Headless CLI Report Command & CI GitHub Step Summary (`src/cli/index.ts`)**:
  - Added `intent-contract report [--output <path>]` command to generate enterprise compliance certificates headlessly in terminal and CI environments.
  - Automatically appends the AI Safety Certificate to `$GITHUB_STEP_SUMMARY` in GitHub Actions CI, displaying the report directly in the Pull Request workflow run tab.
  - `intent-contract check` automatically renders a GitHub Actions run summary banner with error/warning counts and structured remediation instructions.
- **Smart Waiver Justification Templates (`src/ui/actions.ts`)**:
  - Replaced raw text input with smart quick-select justification templates (`Authorized refactoring`, `Approved scope extension`, `Approved dependency update`, `Architectural boundary exception`) with custom fallback for rapid 1-click approvals.
- **Mission Control Dashboard Enhancements (`src/ui/dashboard.ts`)**:
  - Added direct buttons for `ðŸ“‘ Export Compliance Report` and `ðŸ¤– Configure Agents & Hooks` directly in the Mission Control toolbar.

### Fixed
- **Symbol Scope Attribution for Local Variables**:
  - Fixed an issue where modifying local variables inside an allowed function or method was incorrectly reported as an unauthorized symbol modification.
- **Strict Exception Enforcement**:
  - Ensured persisted waivers are strictly ignored when the active contract sets `allow_exceptions: false`, preventing unauthorized waiver bypasses across CLI and MCP tools.
- **Session Re-baselining Protection**:
  - Guarded active contract sessions against accidental restarts or re-baselining unless explicit `--force` is provided, preserving baseline audit integrity.
- **Dependency Security Audit**:
  - Updated dependencies and resolved all reported vulnerabilities (0 vulnerabilities).

---

## [0.2.0] - 2026-10-28

### Added
- **Security & Anti-Laundering**:
  - Added `originalBaselineTreeHash` tracking so agents cannot launder violations mid-session by restarting the contract.
  - Tamper-evident waivers with SHA-256 evidence hashes, required non-empty reasons, and ISO timestamps.
  - Implicit read-only protection for `.intent/**` policy files and referenced architecture diagrams.
  - Force-tracking of `.gitignore` secrets (`.env*`, `secrets/**`, `*.tfvars`) to catch unauthorized environment changes.
- **Multi-Language Coverage**:
  - TS AST symbol scoping for typed arrow functions, class methods, getters, and top-level constants.
  - Dependency manifest detection for Maven (`pom.xml`), Gradle (`build.gradle.kts`), .NET (`*.csproj`), and Ruby (`Gemfile`).
  - Detection of npm lifecycle scripts (`preinstall`/`postinstall`) and dependency overrides/resolutions.
  - Detection of test weakening: Python `pytest.approx` tolerance inflation, Go `t.Skip()`, and JUnit `@Disabled`.
  - Architecture drift resolution for Python `src/` layout, single-line Go imports, and Java/C#/Kotlin namespaces.
- **Packaging & UX**:
  - Lazy extension activation (`workspaceContains:.intent/`).
  - Configurable settings (`debounce`, `autoCheck`, `ignoredPaths`, `severityOverrides`).
  - VS Code Codicon icons for inline Findings tree actions (Diff, Waive, Revert).
  - MCP version negotiation according to MCP specification `2024-11-05`.

---

## [0.1.0] - 2026-10-21

### Added
- Initial release of Intent Contract.
- Real-time VS Code extension with diagnostics, findings tree, and status bar badge.
- Headless CLI (`intent-contract`) with `start`, `check`, `revert`, and `stop`.
- Model Context Protocol (MCP) server with JSON-RPC stdio transport.
- Git temporary index snapshot engine using `GIT_INDEX_FILE`.
- Zero-dependency Mermaid and Draw.io architecture diagram parser.

