# Intent Contract — Project Analysis (`v2.0.1`)

## Executive Summary

**Intent Contract** is a VS Code extension, headless CLI, MCP stdio server, and Git hook guard for **AI-assisted coding**. It captures a Git working tree into an isolated baseline tree, merges 3-tier policies (`.intent/policy.yaml` → `.intent/qa.yaml` → task YAML) monotonically, detects violations asynchronously after writes (non-blocking), and provides surgical file/hunk/AST-symbol reverts, tamper-evident waivers, SARIF 2.1.0 output, Ed25519 signed audit receipts, native VS Code Test Explorer + coverage badges, simultaneous multi-root monitoring, and real binary SQLite 3 / Apache Parquet drift history exports — all in a zero-native-addon, offline-safe `3.2 MB` VSIX.

> [!IMPORTANT]
> Core invariant: **a code change cannot approve itself**. Contracts and architecture diagrams are always read from the pinned policy baseline tree, not the dirty working tree.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph Surfaces["Delivery Surfaces"]
    EXT["VS Code Extension<br/>src/extension.ts (188 lines)<br/>+ src/extension/*"]
    CLI["Headless CLI<br/>src/cli/ (23 commands)"]
    MCP["MCP Server (JSON-RPC 2.0)<br/>src/mcp/ (11 tools)"]
    HOOKS["Git Hooks<br/>pre-commit / pre-push"]
  end

  subgraph Core["Shared Core & Policies"]
    ENGINE["ContractEngine & SessionManager<br/>src/core/"]
    RUNTIME["Runtime<br/>src/runtime/contracts/"]
    CONTRACT["3-Tier Contract Layer<br/>src/contract/ (schema, merger/, loader, federation)"]
    GIT["Git Engine<br/>src/git/ (cli, snapshot, diff, virtualTree, revert, checkpoints)"]
    STATE["State & Receipts<br/>src/state/ (session, waivers/, report, signedReceipt, history, historyExport)"]
  end

  subgraph Analysis["AST, Architecture, Detectors & QA"]
    AST["AST Adapters<br/>src/ast/ (TS API, multiLang/, treeSitter/ WASM)"]
    ARCH["Architecture Engine<br/>src/architecture/ (diagramParser/, graphIndex, graphAnalysis, generator, simulate)"]
    DET["Detectors (45 files)<br/>src/detectors/"]
    QA["QA Suite<br/>src/qa/ (testImpact, reportDelta/, traceability, repoTestScanner, mutationScore, quarantine, policyTest)"]
  end

  EXT --> ENGINE
  CLI --> ENGINE
  MCP --> ENGINE
  HOOKS --> CLI
  ENGINE --> RUNTIME
  RUNTIME --> CONTRACT & GIT & STATE & DET
  DET --> AST & ARCH
  CLI --> QA
```

---

## Module Breakdown & Exact Source Statistics

Measured directly on `src/` (**`191` TypeScript files, `24,900` lines** — **0 files > 350 lines**; largest file: `src/extension/session/controller.ts` at `349` lines):

| Directory | Files | Lines | Key Responsibilities |
| --- | ---: | ---: | --- |
| `src/` | 1 | 188 | Thin `extension.ts` composition root (`activate()` / `deactivate()`) |
| `src/extension/` | 8 | 1,335 | `helpers.ts`, `commands.ts` (`32/32` `package.json` commands + `statusClick`), `session/{types,multiRoot,uiSync,activation,controller}.ts` + facade |
| `src/core/` | 2 | 309 | `engine.ts` (`ContractEngine` w/ mutex, `AbortSignal`, epoch), `sessionManager.ts` (multi-root cache & listeners) |
| `src/contract/` | 8 | 1,240 | `schema.ts` (Zod v4), `merger/{index,types,sections}.ts` + facade, `federation.ts` (SHA-256 lockfile), `loader.ts`, `template.ts` |
| `src/runtime/` | 9 | 864 | `contracts/{index,types,lock,lifecycle,verify,revert,audit,checkPath}.ts` + facade |
| `src/git/` | 7 | 1,545 | `cli.ts`, `snapshot.ts`, `diff.ts`, `indexReader.ts` (`DIRC` v2/v3 + v4 fallback), `virtualTree.ts`, `revert.ts`, `checkpoints.ts` |
| `src/architecture/` | 9 | 1,417 | `diagramParser/{index,mermaid,drawio,utils}.ts` + facade, `graphIndex.ts`, `graphAnalysis.ts`, `generator.ts`, `simulate.ts` |
| `src/ast/` | 17 | 1,999 | `adapter.ts`, `ts/{adapter,tests,assertions}.ts` + facade, `tsSymbols.ts`, `multiLang/{index,masker,symbols,tests}.ts` + facade, `treeSitter/{index,types,symbols,adapter,loader}.ts` + facade |
| `src/detectors/` | 45 | 5,558 | Scope, `symbolScope/`, `dependencies/{index,licenses,manifests,jvm}.ts`, `highRisk.ts` (incl. `secrets`), `monorepo.ts`, `apiContract/{index,tsExports,schemas}.ts`, `migrations.ts`, `testWeakening/`, `tautological/{index,tokenizer,python}.ts`, `testIntegrityV2/{index,patterns,multiLang}.ts`, `architectureDrift/`, `finding.ts` |
| `src/qa/` | 11 | 1,529 | `testImpact.ts`, `reportDelta/{index,types,parsers}.ts` + facade, `traceability.ts`, `repoTestScanner.ts`, `qaMetrics.ts`, `mutationScore.ts`, `quarantine.ts`, `policyTest.ts` |
| `src/state/` | 14 | 1,668 | `session.ts`, `waivers/{index,types,codeowners,policy,store}.ts` + facade, `violations.ts`, `formatViolations.ts`, `prSummary.ts`, `report.ts`, `signedReceipt.ts` (Ed25519 v2), `history.ts`, `historyExport.ts` |
| `src/cli/` | 6 | 831 | `index.ts`, `sarif.ts` (SARIF 2.1.0), `runner/{io,commandsCore,commandsGovernance,commandsQa}.ts` (**23 subcommands**) |
| `src/mcp/` | 3 | 419 | `server.ts`, `definitions.ts`, `tools.ts` (JSON-RPC 2.0 stdio, `2024-11-05`/`2025-03-26`, **11 tools**) |
| `src/config/` | 6 | 736 | `agentConfig.ts` facade + `agent/{index,fsHelpers,hooks,launchers}.ts`, `agentSync.ts` |
| `src/ui/` | 41 | 5,207 | 4-view sidebar, `dashboard/`, `architectureInspector/`, `visualBuilder/`, `contractCustomEditor.ts`, `yamlIntelligence.ts`, `waiverComments.ts`, `testingController.ts` (`addCoverage()`), `fileWatcher.ts` (`vscode.workspace.fs`), `webview/shared.ts` (strict CSP, zero `'unsafe-inline'`), `scopeHelpers/`, CodeLens, QuickFix, gutter bars, Explorer badges, hover, `l10n` wiring, `@intent` chat/LM |
| `src/types/` & `src/util/` | 4 | 55 | Shared type declarations (`sql-js.d.ts`, etc.) and utilities |
| **Total** | **191** | **24,900** | **0 files > 350 lines** (max: `349`) |

---

## Build, Dependencies & Verification

| Aspect | Verified Detail |
| --- | --- |
| **Runtime dependencies** | 3 packages: `picomatch` (`^4.0.2`), `yaml` (`^2.5.1`), `zod` (`^4.6.7`) — zero native C++ addons |
| **Pure-WASM / Pure-JS Dev Bundled Assets** | `web-tree-sitter` `0.27.3` (`dist/web-tree-sitter.wasm`, `207.77 KB`), `sql.js` `1.17.0` (`dist/sql-wasm.wasm`, `672.15 KB`), `hyparquet-writer` `0.18.12`, offline `media/mermaid.min.js` (`3.18 MB`), shared `media/webview.css` (`9.23 KB`) |
| **Bundler (`esbuild.mjs`)** | 4 CJS outputs: `dist/extension.js` (`1.1 MB`), `dist/cli.js` (`1.08 MB`), `dist/mcp-server.js` (`921.77 KB`), lazy `dist/typescript.js` (`3.4 MB`) |
| **VSIX Package** | **`26` files, `3.2 MB`** (`3,358,975` bytes; offline-safe, cross-platform incl. Remote Linux) |
| **Automated Tests** | **`39` test files, `265` tests passing** (`vitest run --testTimeout=30000 --hookTimeout=30000`) |
| **Node.js Requirement** | `>= 22.12` |
| **JSON Schema & Snippets** | `schemas/intent-contract.schema.json` + `snippets/intent-contract.code-snippets` + `l10n/bundle.l10n.json` |

---

## Key Interfaces

- **VS Code Commands:** `32` declared in `package.json` + internal `intentContract.statusClick` (`33` registered in `src/extension/commands.ts`), `4/4` sidebar views, `CustomTextEditorProvider` (`intentContract.yamlDesigner`), `Comments API` threads, and native `TestController` (`intent-contract` w/ `TestRun.addCoverage()`).
- **CLI Commands (`src/cli/`):** `23` subcommands (`init`, `status`, `start`, `check`, `simulate`, `audit`, `arch init`, `report`, `history`, `grammars`, `quarantine`, `mutation`, `verify-tests`, `test-policy`, `check-path`, `waive`, `revoke-waiver`, `mcp`, `checkpoint`, `revert`, `hook install`, `guide`, `stop`) + `--version`/`-v` and `--workspace`.
- **MCP Tools (`src/mcp/`):** `11` tools (`get_active_contract`, `verify_intent_contract`, `revert_out_of_scope_files`, `start_intent_contract`, `get_remediation_instructions`, `self_heal_contract`, `check_path`, `audit_architecture`, `restore_symbol`, `get_qa_impact`, `checkpoint`) + `roots/list`, `resources`, and `prompts`.
- **Agent Integrations:** Cursor, Google Antigravity, Claude Code (+ `PreToolUse` advisory hook), GitHub Copilot, OpenAI Codex CLI, OpenCode, plus auto-update-safe Git `pre-commit` and `pre-push` hooks via unversioned `dist/cli-launcher.js`.

---

## Synthetic Performance Benchmarks (`scripts/bench.mjs`)

| Repo Size | `start` (strict) | `check` (strict) | `check` (fast) | `stop` | Fast Speedup |
| --- | ---: | ---: | ---: | ---: | ---: |
| **1,000 files** (`v1.0.2` baseline) | `4958 ms` | `5116 ms` | `2177 ms` | `855 ms` | **2.35×** |
| **3,000 files** (`v1.0.2` baseline) | `5382 ms` | `7024 ms` | `1960 ms` | `693 ms` | **3.58×** |
| **10,000 files** (`v1.0.2` baseline) | `3340 ms` | `4565 ms` | `2008 ms` | `620 ms` | **2.27×** |
| **10,000 files** (`v2.0.0` measured) | **`1927 ms`** | **`1811 ms`** | **`984 ms`** | **`311 ms`** | **1.84×** (< 1 s!) |

---

## Cross-Surface Integrity & Waivers

All surfaces (CLI Ed25519 v2 receipts, reports, PR summaries, `.violations.md`, status menu, dashboard, tree view, actions, hover provider, comments API, and multi-root background checks) evaluate active findings through `filterActiveFindings(..., contract, codeowners)`, honoring stable anchors, `legacyId` compatibility, TTLs, break-glass emergency overrides, approvers, and path-aware fail-closed `CODEOWNERS`.
