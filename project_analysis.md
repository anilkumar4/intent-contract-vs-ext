# Intent Contract — Project Analysis (`v1.0.1`, commit `f5e13ac`)

## Executive Summary

**Intent Contract** is a VS Code extension, headless CLI, MCP stdio server, and Git hook guard for **AI-assisted coding**. It captures a Git working tree into an isolated baseline tree, merges 3-tier policies (`.intent/policy.yaml` → `.intent/qa.yaml` → task YAML) monotonically, detects violations asynchronously after writes (non-blocking), and provides surgical file/hunk/AST-symbol reverts, tamper-evident waivers, SARIF 2.1.0 output, and Ed25519 signed audit receipts.

> [!IMPORTANT]
> Core invariant: **a code change cannot approve itself**. Contracts and architecture diagrams are always read from the pinned policy baseline tree, not the dirty working tree.

---

## Architecture Overview

```mermaid
flowchart LR
  subgraph Surfaces["Delivery Surfaces"]
    EXT["VS Code Extension<br/>src/extension.ts (109 lines)<br/>+ src/extension/*"]
    CLI["Headless CLI<br/>src/cli/{index,sarif}.ts"]
    MCP["MCP Server (JSON-RPC 2.0)<br/>src/mcp/server.ts"]
    HOOKS["Git Hooks<br/>pre-commit / pre-push"]
  end

  subgraph Core["Shared Core & Policies"]
    ENGINE["ContractEngine & SessionManager<br/>src/core/"]
    RUNTIME["Runtime<br/>src/runtime/contracts.ts"]
    CONTRACT["3-Tier Contract Layer<br/>src/contract/ (schema, merger, loader, template)"]
    GIT["Git Engine<br/>src/git/ (cli, snapshot, diff, indexReader, revert, checkpoints)"]
    STATE["State & Receipts<br/>src/state/ (session, waivers, report, prSummary, signedReceipt, history)"]
  end

  subgraph Analysis["AST, Architecture, Detectors & QA"]
    AST["AST Adapters<br/>src/ast/ (TS API, multiLang, treeSitter optional)"]
    ARCH["Architecture Engine<br/>src/architecture/ (diagramParser, graphAnalysis, generator)"]
    DET["Detectors (16 files)<br/>src/detectors/"]
    QA["QA Suite<br/>src/qa/ (testImpact, reportDelta, traceability, qaMetrics, policyTest)"]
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

Measured directly on `src/` (`83` TypeScript files, `18,068` lines):

| Directory | Files | Lines | Key Responsibilities |
| --- | ---: | ---: | --- |
| `src/` | 1 | 109 | Thin `extension.ts` composition root (`activate()` / `deactivate()`) |
| `src/extension/` | 3 | 1,084 | `helpers.ts` (207), `commands.ts` (307 — **32/32** `package.json` commands + `statusClick`), `sessionController.ts` (570) |
| `src/core/` | 2 | 217 | `engine.ts` (`ContractEngine`), `sessionManager.ts` (multi-root cache & listeners) |
| `src/contract/` | 4 | 778 | `schema.ts` (Zod v4), `merger.ts` (3-tier monotonic merge), `loader.ts`, `template.ts` |
| `src/runtime/` | 1 | 738 | `contracts.ts` (lifecycle, verification, `15s` lock w/ dead-PID recovery, revert helpers) |
| `src/git/` | 6 | 894 | `cli.ts` (`git cat-file --batch`), `snapshot.ts`, `diff.ts`, `indexReader.ts` (`DIRC` v2/v3), `revert.ts`, `checkpoints.ts` |
| `src/architecture/` | 3 | 976 | `diagramParser.ts` (Mermaid/C4/Draw.io), `graphAnalysis.ts` (Tarjan SCC, BFS, debt ratchet), `generator.ts` (`arch init`) |
| `src/ast/` | 5 | 1,194 | `adapter.ts`, `tsAdapter.ts`, `tsSymbols.ts` (Restore Symbol), `multiLangAdapter.ts`, `treeSitterAdapter.ts` |
| `src/detectors/` + `architecture/` | 17 | 4,478 | Scope, symbol scope (JS/TS + Python), 8-ecosystem deps + licenses/scripts, high-risk packs, monorepo, API breaking changes, DB migrations, test weakening (JS/TS/Py/Go/Java/Kt/C#/Rust), tautological tests, `testIntegrityV2.ts`, arch drift (incl. Rust), stable-anchor `finding.ts` |
| `src/qa/` | 5 | 445 | `testImpact.ts`, `reportDelta.ts` (LCOV/Cobertura/JUnit/Vitest/Jest JSON), `traceability.ts`, `qaMetrics.ts`, `policyTest.ts` |
| `src/state/` | 8 | 980 | `session.ts`, `waivers.ts` (`.json` + `.intent/waivers/*.yaml`, TTL, `CODEOWNERS`), `violations.ts`, `formatViolations.ts`, `prSummary.ts`, `report.ts`, `signedReceipt.ts` (Ed25519), `history.ts` (JSONL) |
| `src/cli/` | 2 | 640 | `index.ts` (14 commands), `sarif.ts` (SARIF 2.1.0) |
| `src/mcp/` | 1 | 248 | `server.ts` (JSON-RPC 2.0 stdio, 6 tools) |
| `src/config/` | 2 | 594 | `agentConfig.ts` (Cursor, Antigravity, Claude, Copilot, Codex, OpenCode, `PreToolUse`, Git hooks), `agentSync.ts` |
| `src/ui/` | 20 | 4,657 | 4-view sidebar, Dashboard v2, Inspector v2 (bundled Mermaid), Visual Builder v2, CodeLens, QuickFix, gutter bars, Explorer badges, hover provider, `@intent` chat/LM integration, presets, file watcher, status HUD |
| `src/types/` & `src/util/` | 3 | 36 | Shared type declarations and utilities |
| **Total** | **83** | **18,068** | — |

---

## Build, Dependencies & Verification

| Aspect | Verified Detail |
| --- | --- |
| **Runtime dependencies** | 3 packages: `picomatch` (`^4.0.2`), `yaml` (`^2.5.1`), `zod` (`^4.6.7`) |
| **Bundler (`esbuild.mjs`)** | 4 CJS outputs: `dist/extension.js` (`556.87 KB`), `dist/cli.js` (`412.06 KB`), `dist/mcp-server.js` (`381.62 KB`), shared lazy `dist/typescript.js` (`3.4 MB`), plus bundled `media/mermaid.min.js` (`3.18 MB`) |
| **VSIX Package** | `21` files, **`2.37 MB`** (offline-safe, zero external CDN dependencies) |
| **Automated Tests** | **25 test files, 190 tests passing** (`vitest run`) |
| **Node.js Requirement** | `>= 22.12` |
| **JSON Schema & Snippets** | `schemas/intent-contract.schema.json` + `snippets/intent-contract.code-snippets` |

---

## Key Interfaces

- **VS Code Commands:** `32` declared in `package.json` + internal `intentContract.statusClick` (`33` registered in `src/extension/commands.ts`), `4/4` sidebar views (`intentContractSession`, `intentContractFindings`, `intentContractWaivers`, `intentContractPulse`).
- **CLI Commands (`src/cli/index.ts`):** `start`, `check` (`text|json|github|sarif`), `audit`, `arch init`, `report` (`--badge`, `--pr-comment`, `--sign-key`, `--verify`), `history`, `verify-tests`, `test-policy`, `check-path`, `checkpoint`, `revert`, `hook install`, `guide`, `stop`, plus `--workspace`.
- **MCP Tools (`src/mcp/server.ts`):** `get_active_contract`, `verify_intent_contract`, `get_remediation_instructions`, `revert_out_of_scope_files`, `self_heal_contract`, `start_intent_contract`.
- **Agent Integrations:** Cursor, Google Antigravity, Claude Code (+ `PreToolUse` advisory hook), GitHub Copilot, OpenAI Codex CLI, OpenCode, plus Git `pre-commit` and `pre-push` hooks.

---

## Synthetic Performance Benchmarks (`scripts/bench.mjs`)

| Repo Size | `start` (strict) | `check` (strict) | `check` (fast) | `stop` | Fast Speedup |
| --- | ---: | ---: | ---: | ---: | ---: |
| **1,000 files** | `4958 ms` | `5116 ms` | `2177 ms` | `855 ms` | **2.35×** |
| **3,000 files** | `5382 ms` | `7024 ms` | `1960 ms` | `693 ms` | **3.58×** |
| **10,000 files** | `3340 ms` | `4565 ms` | `2008 ms` | `620 ms` | **2.27×** |

---

## Cross-Surface Integrity & Waivers

All surfaces (CLI Ed25519 receipts, reports, PR summaries, `.violations.md`, status menu, dashboard, tree view, actions, hover provider, and multi-root folder switches) evaluate active findings through `filterActiveFindings(..., contract, codeowners)`, honoring stable anchors, `legacyId` compatibility, TTLs, approvers, and `CODEOWNERS`.
