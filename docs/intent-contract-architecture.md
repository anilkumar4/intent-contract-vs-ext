# Intent Contract: Architecture & Deep-Dive Guide

This guide provides an end-to-end architectural reference for **Intent Contract** (`anilkumar4.intent-contract`), detailing how it works, its integration with Git, the detector algorithms, the security model, and the outcomes it delivers.

---

## 1. Executive Summary: What Problem Does Intent Contract Solve?

Autonomous AI coding agents (Claude Code, Cursor, Copilot Workspace, Google Antigravity, Devin, etc.) can write and modify code faster than ever. However, without strict guardrails, agents frequently:
1. **Creep outside their assigned task scope**: Editing unapproved files, touching shared libraries, or modifying configuration.
2. **Silently weaken or bypass test suites**: Relaxing numeric tolerances (`pytest.approx`), deleting assertions, adding `.skip()`, or replacing strict matchers (`toBe` → `toBeTruthy`) to make tests pass.
3. **Introduce supply-chain vulnerabilities**: Adding unvetted runtime dependencies, modifying npm lifecycle scripts (`postinstall`), or adding module replacement directives (`go.mod replace`).
4. **Cause architectural drift**: Introducing unauthorized cross-module imports that violate system design boundaries.
5. **Tamper with guardrails**: Editing the contract itself, loosening read-only rules, or fabricating approval waivers.

**Intent Contract** solves this by establishing an immutable, tamper-resistant **task boundary** backed by Git tree cryptography. It observes file changes, verifies them against a strict policy contract (`.intent/*.yaml`), and reports findings with actionable remediation instructions for humans and AI agents.

---

## 2. Key Benefits & Real-World Outcomes

### Benefits
- **Agent Containment Without Frustration**: Intent Contract does not intercept or block file writes while editing or building. It runs asynchronously, computing findings within milliseconds and surfacing diagnostics instantly.
- **Policy Baseline**: The contract and referenced architecture diagram are loaded from the effective policy baseline, not the dirty working tree. Waivers are read from the separate `.intent/waivers.json` state file and applied only when the baseline contract sets `allow_exceptions: true`.
- **Non-Invasive Git Hygiene**: Baseline snapshots are captured via an isolated temporary Git index. The developer's real Git staging index and untracked files are never touched or modified.
- **Supply Chain & Test Defense**: Detects subtle test weakening and tautological tests across **8 languages** (JS/TS, Python, Go, Java, Kotlin, C#, Rust via built-in AST/structural adapters plus optional local `web-tree-sitter` `.wasm` grammars), plus supply-chain risks across 8 package ecosystems (npm, pip, Go, Cargo, Maven, Gradle, .NET, and Ruby).
- **Unified Across VS Code, CLI, and MCP**: The exact same detector pipeline powers the VS Code extension, the headless CLI for CI/CD, and the Model Context Protocol (MCP) server for agents.

### Outcomes
| Outcome | Metric / Impact |
| --- | --- |
| **0 Silent Test Weakening** | Catches assertion deletions, matcher downgrades, and tolerance inflation before code is committed. |
| **Zero Scope Creep** | Unapproved file edits and symbol-level mutations are detected with line numbers and remediation instructions. |
| **Gated Delivery (Git Push & Commit Block)** | Git `pre-commit` and `pre-push` hooks prevent broken or out-of-scope code from being committed or pushed. |
| **Deterministic CI Gating** | Returns exit code `1` for active error findings, with GitHub Actions annotations that pinpoint exact lines. |
| **Auditable Exception Trail** | Authorized exceptions require a recorded reason and timestamp bound to the diff hash; future edits to waived code automatically re-open findings. |

---

## 3. High-Level System Architecture

The following diagram illustrates how the VS Code extension, the CLI, and the MCP server interface with the shared Intent Contract runtime, detectors, and the underlying Git repository:

```mermaid
flowchart TD
    subgraph Clients["Clients and Interfaces"]
        IDE["VS Code and Cursor UI<br/>(src/extension.ts + src/extension/*, 4-view sidebar, @intent)"]
        CLI["Headless CLI (`intent-contract`)<br/>(start, check, audit, arch init, verify-tests, report, sarif)"]
        MCP["Model Context Protocol (JSON-RPC 2.0) Server<br/>(Cursor, Claude Code, Antigravity, Copilot)"]
        HOOKS["Git Hooks (`pre-commit`, `pre-push`)<br/>(Blocks commit/push on active contract errors)"]
    end

    subgraph UILayer["UI and Developer Experience (src/ui/)"]
        Dashboard["Mission Control Dashboard<br/>(Live scorecards, Change stats, 1-click Agent prompt)"]
        ArchInspector["Visual Architecture Drift Inspector<br/>(Interactive graph overlay, Jump-to-line, Revert)"]
        VisualBuilder["Visual Contract Builder<br/>(Interactive form wizard, Workspace scan)"]
        CodeLens["Ambient In-Editor CodeLens<br/>(In-Scope, Read-Only, Out-of-Scope actions)"]
        QuickFix["In-Editor Quick-Fix Actions<br/>(Ctrl+. add to scope, revert, add symbol)"]
        StatusHUD["Status Bar HUD Launcher<br/>(1-click command menu, session switcher)"]
        ScopeHelpers["In-Editor Scope Helpers<br/>(Add Symbol, Add File, Lock Read-Only)"]
        AgentSync["Dynamic Agent Prompt Hot-Sync<br/>(Cursor, Claude, Copilot, Antigravity)"]
        ReportGen["Compliance Report Generator<br/>(Cryptographic audit seals in .intent/reports/)"]
    end

    subgraph Runtime["Shared Core Engine & Runtime (src/core/ + src/runtime/)"]
        CoreEngine["ContractEngine & SessionManager<br/>(Multi-root state, unified CLI/MCP/IDE API)"]
        Lifecycle["Session Lifecycle and State<br/>(.intent/.state.json, originalBaselineTreeHash)"]
        ContractLoader["3-Tier Contract Schema & Merger<br/>(policy / qa / task, Zod, Strict YAML)"]
        VerificationEngine["Verification Engine<br/>(verifyIntentContract)"]
        Waivers["Waiver & Exception Policy<br/>(.intent/waivers.json & .intent/waivers/*.yaml)"]
        Violations["Violations Formatter<br/>(.intent/.violations.md)"]
    end

    subgraph GitEngine["Git Snapshot and Diff Engine (src/git/)"]
        Snapshot["Snapshot Engine & DIRC Reader<br/>(Temp GIT_INDEX_FILE, indexReader.ts fast mode)"]
        DiffEngine["Diff Engine<br/>(git diff-tree, git cat-file --batch)"]
        RevertEngine["Revert & Checkpoints<br/>(Byte-exact restore, checkpoints.ts)"]
        BaselineSync["Baseline Tree Updater<br/>(updateContractInBaseline via applyCandidatePaths)"]
    end

    subgraph Detectors["Detector Pipeline (src/detectors/)"]
        D_Scope["Scope Detector<br/>(modify, read_only, !exclusions, implicit .intent)"]
        D_Symbol["Symbol Scope Detector<br/>(JS/TS AST, Python, Qualified Symbols)"]
        D_Dep["Dependencies and Supply Chain<br/>(npm, pip, go, cargo, maven, gradle, dotnet, ruby)"]
        D_Risk["High-Risk, API & Migrations<br/>(CI, IaC, Agent Rules, api_breaking, migrations)"]
        D_Test["Test Weakening & Integrity v2<br/>(JS/TS, Py, Go, Java, Kt, C#, Rust, WASM hook)"]
        D_Arch["Architecture Drift & Debt<br/>(Mermaid, C4, Draw.io, JS/TS/Py/Go/JVM/C#/Rust)"]
    end

    IDE --> UILayer
    UILayer --> Runtime
    UILayer --> BaselineSync
    IDE --> CoreEngine
    CoreEngine --> Lifecycle
    CoreEngine --> VerificationEngine
    CLI --> CoreEngine
    HOOKS --> CLI
    MCP --> CoreEngine
    MCP --> RevertEngine

    VerificationEngine --> ContractLoader
    VerificationEngine --> GitEngine
    VerificationEngine --> Detectors
    VerificationEngine --> Waivers
    VerificationEngine --> Violations
```

---

## 4. How Intent Contract Works with Git

A core design principle of Intent Contract is **clean, non-invasive Git mechanics**. It acts as a transparent observer without disrupting the user's Git workflow.

### 4.1. Baseline Capture via Temporary Git Index
When a contract is started (`intentContract.start` or `intent-contract start <name>`):
1. **Isolated Index**: The snapshot engine creates an isolated temporary index file via `GIT_INDEX_FILE`. The repository's actual `.git/index` is never read or written.
2. **Working Tree Snapshot**: The temporary index stages the working directory, including untracked and unstaged files (`git add -A`).
3. **Ignored Secret Inclusion**: Canonical secrets such as `.env` and `secrets/**` (which are typically in `.gitignore`) are force-added (`git add -f`) into the temporary index so that changes to existing environment configs are tracked.
4. **Baseline Tree Hash**: `git write-tree` writes a Git tree object representing the baseline, and a reference is saved under `refs/intent-contract/baselines/<id>` so Git's garbage collection does not purge it. Ignored paths matched by `scope.read_only`, plus selected secret and high-risk paths, are force-added to the temporary snapshot so their edits and deletions remain detectable.
5. **Session State**: The state is recorded in `.intent/.state.json` (which is automatically added to `.gitignore`).

### 4.2. Baseline Immutability & Re-baselining Protection
- **Baseline Policy Reading**: When running checks, the active contract (`.intent/<name>.yaml`) and referenced architecture diagrams are read from the effective policy tree using `git cat-file blob`. Newly created sessions use the captured baseline as that policy tree; legacy sessions pin a distinct original policy tree with `originalBaselineRef` so Git garbage collection cannot remove it.
- **Explicit Re-baselining**: A second `start` is rejected while a session is active. The user must stop the current session or pass `--force` to intentionally capture a replacement baseline; old baseline references are released only after the new session has been saved.

### 4.3. Batched Diffing & Selective Racy-Git Fast Mode
When code changes occur:
1. `createWorkingTreeSnapshot(root, scope.read_only, { mode })` captures the current working tree into a lightweight temporary tree, including ignored files matched by read-only policy. `strict` mode (default for CLI, MCP, hooks, and manual checks) guarantees a fresh full check; `fast` mode (used by the VS Code watch loop and `INTENT_CONTRACT_SNAPSHOT_MODE=fast`) reuses the stat cache via binary `DIRC` v2/v3 selective racy-entry invalidation (`src/git/indexReader.ts`) with automatic `strict` fallback for `DIRC` v4 / SHA-256 indexes, completing in **`984 ms`** on `10,000`-file synthetic repos (`v2.0.0` measured).
2. `diffTrees(root, baselineTreeHash, currentTreeHash)` runs `git diff-tree -r -M -z --name-status` and `git diff -M -U3`.
3. Before and after file contents are fetched in a single batched `git cat-file --batch` subprocess via `readBlobsBatch()` (`src/git/cli.ts`), capping individual blobs at `2 MB` to avoid memory spikes and per-file process spawns.

### 4.4. Byte-Exact Baseline Reversion
When a file is reverted via the VS Code UI, CLI (`intent-contract revert <file>`), or MCP (`revert_out_of_scope_files`):
- The file is restored **byte-for-byte** to its exact baseline state (including dirty uncommitted work that was present when the contract began).
- If the file was newly added after the baseline was established, it is cleanly removed from disk.
- Path traversal outside the repository is strictly rejected.
- The real Git staging index is untouched.

### 4.5. Git Hooks: Blocking `git commit` and `git push`
Intent Contract can install Git hooks (`intent-contract hook install` or via VS Code **Configure AI Agents & MCP**):
- **`pre-commit`**: Executes `intent-contract check --index`, applying paths staged since the session's starting HEAD to the policy baseline before checking. If any unwaived error-level finding exists, the commit is aborted.
- **`pre-push`**: Verifies each pushed local commit SHA with `intent-contract check --revision <sha>`. If the pushed revision has active contract violations, it prints a prominent error banner to `stderr` and aborts the push:

```
======================================================================
 [Intent Contract] Git push BLOCKED!
 Active contract violations were detected in the pushed revision.
 Resolve error findings or obtain an authorized waiver before pushing.
 Run 'intent-contract check' or inspect VS Code diagnostics for details.
======================================================================
```

---

## 5. Session Lifecycle & Workflow Sequence

```mermaid
sequenceDiagram
    autonumber
    actor User as Developer / Agent
    participant Ext as Intent Contract (IDE / CLI / MCP)
    participant Git as Git Engine
    participant Runtime as Shared Runtime
    participant Detectors as Detector Pipeline

    User->>Ext: Start Contract ("feature-billing")
    Ext->>Runtime: startIntentContract(root, "feature-billing")
    Runtime->>Git: Capture working tree baseline (temp index)
    Git-->>Runtime: Baseline tree hash (e.g. 7f2a1b)
    Runtime->>Git: Store ref refs/intent-contract/baselines/...
    Runtime->>Runtime: Write .intent/.state.json
    Runtime-->>User: Contract active (Baseline locked)

    Note over User,Ext: Agent or Developer modifies source files

    User->>Ext: File saved / CLI check / git push
    Ext->>Git: Snapshot current working tree (temp index)
    Git-->>Ext: Current tree hash (e.g. 9c4d3e)
    Ext->>Git: diffTrees(baseline, current)
    Git-->>Ext: ParsedDiff (added, deleted, modified, hunks)
    Ext->>Detectors: detectFindingsForWorkspace(...)
    Detectors-->>Ext: List of Findings [Scope, Tests, Deps, etc.]
    Ext->>Runtime: Apply waivers (if allow_exceptions: true)
    Ext->>Runtime: Write .intent/.violations.md

    alt Active Errors Exist
        Ext-->>User: Status: FAIL (Red Status Bar, Diagnostics, Exit 1, Push Blocked)
    else Clean or Only Warnings
        Ext-->>User: Status: PASS (Green Status Bar, Exit 0, Push Allowed)
    end

    opt Revert Violations
        User->>Ext: Revert File (UI or MCP)
        Ext->>Git: Restore baseline blob to disk
    end

    opt Waive Finding (if authorized)
        User->>Ext: Waive Finding (Reason + Timestamp)
        Ext->>Runtime: Append to .intent/waivers.json
    end

    User->>Ext: Stop Contract
    Ext->>Git: Release baseline ref
    Ext->>Runtime: Remove .state.json & .violations.md
```

---

## 6. Detailed Detector Modules

### 6.1. Path & Symbol Scope (`src/detectors/scope.ts` & `symbolScope.ts`)
- **Path Rules**:
  - `scope.modify`: List of glob patterns permitted to be edited.
  - `scope.read_only`: High-priority read-only paths. Modifying, adding, or deleting a read-only file produces an immediate **error**.
  - **Exclusion Syntax**: `modify: ["src/billing/**", "!src/billing/invoice.ts"]` evaluates exclusions without widening scope to other files.
  - **Implicit Protection**: `.intent/**` (contracts, waivers, state) and diagram files referenced by the contract are implicitly protected as read-only.
- **Symbol-Level Scope**:
  - Restricts changes to specific functions or classes (e.g., `scope.modify_symbols: ["total", "InvoiceBuilder.total"]`).
  - `src/detectors/symbolScope/` routes JS/TS and Python (with comment/string/triple-quote masking) alongside Go, Java, Kotlin, C#, and Rust through `MultiLangStructuralAdapter` (supporting qualified symbols such as `billing.ts::total`).
  - Separately, `src/ast/tsSymbols.ts` uses the **TypeScript Compiler API** for AST-level **Restore Symbol** quick fixes.

### 6.2. Dependency & Supply-Chain Detector (`src/detectors/dependencies.ts`)
- Triggered when `new_dependencies` is in `forbid`.
- Compares `beforeContent` and `afterContent` of manifests to avoid false positives on existing dependencies.
- **Supported Ecosystems**:
  - **npm / yarn / pnpm**: `package.json` (`dependencies`, `devDependencies`, `peerDependencies`, `optionalDependencies`).
  - **Python**: `requirements.txt`, `pyproject.toml` (PEP 621 arrays).
  - **Go**: `go.mod` `require` directives and paired `go.sum` lockfiles.
  - **Rust**: `Cargo.toml`.
  - **Java / Kotlin**: Maven (`pom.xml`) and Gradle (`build.gradle.kts`, `build.gradle`).
  - **.NET**: `*.csproj` (`<PackageReference>`).
  - **Ruby**: `Gemfile`.
- **Supply-Chain Guardrails**:
  - Flags npm lifecycle scripts (`scripts.preinstall`, `scripts.postinstall`).
  - Flags dependency overrides (`overrides` in npm, `resolutions` in yarn).
  - Flags Go module forks (`replace` in `go.mod`).

### 6.3. High-Risk File Detector (`src/detectors/highRisk.ts`)
- Triggered when `high_risk_files` is in `forbid`.
- Checks for modifications or additions to critical infrastructure and control files:
  - **CI/CD**: GitHub Actions (`.github/workflows/**`, `.github/actions/**`, `CODEOWNERS`, `dependabot.yml`), GitLab CI, CircleCI, Azure Pipelines, Jenkinsfile.
  - **Infrastructure as Code**: Terraform (`*.tf`, `*.tfvars`), Bicep (`*.bicep`), Kubernetes manifests (`k8s/**`, `kubernetes/**`), Dockerfiles, Docker Compose.
  - **Agent Rules & Prompts**: `.mcp.json`, `.cursor/**`, `CLAUDE.md`, `AGENTS.md`, `.github/copilot-instructions.md`.
  - **Secrets & Tooling**: `.env*`, `.npmrc`, `.husky/**`, `.vscode/tasks.json`.
- **Contract Customization**: Contracts can extend or relax rules using:
  ```yaml
  high_risk:
    include: ["helm/**", "db/migrations/**"]
    exclude: ["infra/dev.tfvars"]
  ```

### 6.4. Test Weakening & Tautological Tests (`src/detectors/testWeakening.ts`)
- Triggered when `test_weakening` is in `forbid`.
- **Assertion and Test Loss**:
  - Flags net deletion of `expect(...)`, `assert`, or test cases.
  - Flags deleted test files (`*.test.*`, `*.spec.*`, `*_test.go`, `test_*.py`).
- **Matcher Downgrades**:
  - Flags downgrades from strict assertions to truthy assertions (e.g. `.toBe(x)` → `.toBeTruthy()`).
  - Flags assertion negation flips (e.g. `.toBe(x)` → `.not.toBe(x)`).
- **Tolerance Widening**:
  - Flags loosening numeric tolerances in `toBeCloseTo(val, precision)` and `pytest.approx(val, rel=..., abs=...)` (including scientific notation like `1e-6` → `0.5`).
- **Disabled Tests**:
  - Flags `it.skip`, `xit`, `it.todo`, `it.only`, Python `@pytest.mark.skip`, Go `t.Skip()`, and JUnit/Kotest `@Disabled`.
  - Flags test runner config exclusions (`vitest exclude`, `jest testPathIgnorePatterns`).
- **Multi-Language Test Integrity**: Supports JS/TS (TypeScript Compiler API), Python, Go, Java, Kotlin, C#, and Rust (plus optional local `web-tree-sitter` `.wasm` grammars via `intentContract.treeSitterWasmDir`), and pairs with `src/detectors/testIntegrityV2.ts` for Anti-Faking-Green v2 checks.
- **Tautological & Self-Mocking Tests**:
  - Flags tests that assert trivially true conditions (`expect(true).toBe(true)`).
  - Flags tests asserting against their own mock return values.
  - Flags assertion-free tests across supported languages.

### 6.5. Architecture Drift (`src/detectors/architectureDrift.ts`)
- Triggered when `architecture_drift` is in `forbid`.
- **Supported Architecture Diagrams**:
  - Mermaid Flowcharts (`.mmd`, fenced markdown, `#anchor` headings).
  - Mermaid C4 diagrams (`Person`, `Container`, `Component`, `Rel`).
  - Draw.io XML and compressed SVG (`.drawio`, `.dio`).
- **Import Resolution**:
  - **TypeScript / JavaScript**: Resolves static, dynamic, require, and `tsconfig` path aliases (`@app/*`).
  - **Python**: Resolves relative imports and *src-layout* package roots.
  - **Go**: Resolves package imports under the module root, including aliased and blank imports (`import _ "..."`).
  - **JVM / .NET / Rust**: Resolves Java, Kotlin, C#, and Rust module/crate imports.
- Cross-node imports that do not have a corresponding directed arrow in the diagram produce an immediate error with exact source line and permitted outgoing connections.

---

## 7. UI & Developer Experience Suite

To maximize productivity for developers, vibe coders, and AI engineers, Intent Contract provides a complete interactive visual toolset directly inside VS Code and Cursor.

### 7.1. Live Mission Control Dashboard (`src/ui/dashboard.ts`)
The Mission Control Dashboard (`Intent Contract: Open Mission Control Dashboard` / `intentContract.openDashboard`) provides a high-level command center during vibe coding:
- **Health Scorecards**: Real-time evaluation across **Scope Adherence**, **Test Fidelity**, **Dependency Security**, and **Architecture Boundaries**.
- **1-Click Agent Prompt Generator**: Compiles all active violations, diff hunks, and exact remediation instructions formatted as a high-priority prompt for immediate injection into Cursor, Claude Code, GitHub Copilot, or Google Antigravity.
- **One-Click Reverts & Session Controls**: Instant action buttons to revert all out-of-scope files, re-verify the workspace, or stop the contract session.

### 7.2. Visual Architecture Drift Inspector (`src/ui/architectureInspector.ts`)
The Architecture Drift Inspector (`Intent Contract: View Architecture Drift Inspector` / `intentContract.visualizeArchitecture`) renders live system architecture diagrams overlaid with compliance telemetry:
- **Interactive Mermaid Overlay**: Allowed architectural boundaries are drawn in solid green; unauthorized cross-module imports appear as highlighted, pulsing red dashed arrows with source/target labels.
- **Breach Triage Table**: Details each detected breach (`Source Module` ➔ `Target Module`, offending file, line number, and target import).
- **Interactive Action Buttons**: Includes **📍 Jump to Line** (opens the offending file at the exact import statement) and **⏪ Revert** (rolls back the offending file to the baseline).

### 7.3. Visual Contract Builder & Native Walkthrough
- **Visual Contract Builder (`src/ui/visualBuilder.ts`)**: An interactive form Webview that lets developers visually select workspace folders, configure allowed file globs, pick active symbols, declare forbidden risks, and assign architecture node mappings without manually authoring YAML.
- **Native VS Code Walkthrough (`walkthrough/*.md`)**: Integrated into VS Code's Welcome experience to guide new developers through task boundary definition, agent connection, and safe pushing within their first 60 seconds.

### 7.4. Ambient In-Editor CodeLens & Scope Helpers
- **Ambient CodeLens (`src/ui/codeLens.ts`)**: Displays non-intrusive status indicators at line 1 of every file during active sessions:
  - `🛡️ Intent: In-Scope (Modify)` | `[Lock Read-Only]`
  - `🔒 Intent: Read-Only` | `[Allow Editing]`
  - `⚠️ Intent: Out of Scope` | `[➕ Add File to Scope]` | `[🔒 Mark Read-Only]`
- **Scope Context Helpers (`src/ui/scopeHelpers.ts`)**: Right-click actions in the editor and file explorer (`Add Symbol to Active Scope`, `Add File to Active Scope`, `Mark File as Read-Only`).
- **Dynamic Baseline Tree Synchronization (`src/git/snapshot.ts`)**: Automatically writes updated contracts directly to the Git policy tree using `updateContractInBaseline()` without resetting the session or losing baseline diff history.

### 7.5. Dynamic Agent Prompt Hot-Sync (`src/config/agentSync.ts`)
- Automatically propagates the active contract's intent, permitted file globs, permitted symbols, and forbidden rules into active agent instruction files:
  - Cursor: `.cursor/rules/intent-contract.mdc`
  - Google Antigravity: `.agents/rules/intent-contract.md`
  - Claude Code: `CLAUDE.md`
  - GitHub Copilot: `.github/copilot-instructions.md`
- Preserves user custom instructions outside managed `<!-- INTENT_CONTRACT_ACTIVE_TASK -->` comment blocks and automatically cleans up when the contract session stops.

---

## 8. Model Context Protocol (MCP, JSON-RPC 2.0) Architecture & Autonomous Self-Healing

The Intent Contract MCP server runs as a standard stdio JSON-RPC server (`intent-contract-mcp`), allowing autonomous agents to verify their own code and self-heal hallucinations.

### 8.1. Supported MCP Tools (11 Tools, JSON-RPC 2.0 `2024-11-05` / `2025-03-26`)
| Tool Name | Parameters | Purpose |
|---|---|---|
| `get_active_contract` | `workspace?: string` | Returns the active contract definition, intent, allowed modify globs, read-only paths, symbols, and architecture rules. |
| `verify_intent_contract` | `workspace?: string` | Runs verification against current working tree, returning pass/fail status, violation counts, and structured remediation instructions. |
| `get_remediation_instructions` | `workspace?: string` | Returns step-by-step guidance for each active finding to help agents correct code without trial-and-error. |
| `revert_out_of_scope_files` | `files?: string[]`, `dryRun?: boolean`, `workspace?: string` | Previews (`dryRun: true`) or restores out-of-scope files to baseline without changing the Git staging index. |
| `self_heal_contract` | `workspace?: string` | **Autonomous remediation tool**: Reverts out-of-scope files automatically and re-checks the contract, reporting healed status. |
| `start_intent_contract` | `name: string`, `workspace?: string` | Starts a named contract from `.intent/` when explicitly requested by the user. |
| `check_path` | `path: string`, `workspace?: string` | Checks whether a path is allowed, read-only, high-risk, ignored, or outside `scope.modify`. |
| `audit_architecture` | `policyPath?: string`, `workspace?: string` | Runs a full-repository architecture audit against `.intent/policy.yaml`. |
| `restore_symbol` | `file: string`, `selector: string \| number`, `workspace?: string` | Restores a single JS/TS AST symbol back to the active contract baseline. |
| `get_qa_impact` | `workspace?: string` | Lists modified production files lacking impacted test updates. |
| `checkpoint` | `action: "list" \| "save" \| "rollback"`, `name?: string`, `workspace?: string` | Lists, saves, or rolls back commit-backed checkpoints. |

Also exposes `roots/list`, `resources` (`intent://active-contract`, `intent://violations`), and `prompts` (`safe_refactor`, `self_heal`).

### 8.2. Autonomous Agent Self-Correction Loop
```mermaid
sequenceDiagram
    autonumber
    actor Dev as Developer / Prompt
    participant Agent as Autonomous AI Agent
    participant MCP as Intent Contract MCP Server
    participant Git as Git Baseline Engine

    Dev->>Agent: "Implement billing invoice refund"
    Agent->>MCP: get_active_contract()
    MCP-->>Agent: Active contract scope (modify: [src/billing/**])

    Note over Agent: Agent edits billing & accidentally touches auth config

    Agent->>MCP: verify_intent_contract()
    MCP-->>Agent: Failed: 1 scope violation (src/auth/config.ts)

    Agent->>MCP: self_heal_contract()
    MCP->>Git: Revert src/auth/config.ts to baseline
    MCP->>MCP: Re-verify workspace
    MCP-->>Agent: Healed! All remaining edits are 100% compliant

    Agent-->>Dev: Task complete with 0 contract violations
```

---

## 9. Tamper-Evident Waivers & Policy Integrity

### 9.1. Waiver Integrity
- Waivers live in `.intent/waivers.json` (or team-reviewed PR waiver files in `.intent/waivers/*.yaml`).
- Each waiver record binds to the deterministic stable finding ID (hash of `[detector, normalizedFile, rule, anchor]`, with `evidenceHash` tracked separately and `legacyId` kept for backward compatibility):
  ```json
  {
    "id": "5d75480e6ec686340f9a3cff",
    "reason": "Authorized refactoring of legacy billing interface",
    "timestamp": "2026-10-28T10:00:00.000Z"
  }
  ```
- **TTL, Approver & `CODEOWNERS` Policy**: Optional `exceptions` policy rules enforce maximum TTL, required approvers, and `CODEOWNERS` checks consistently across CLI receipts, reports, PR summaries, violations, status menu, dashboard, tree view, actions, and multi-root switches via `filterActiveFindings(..., contract, codeowners)`.
- **Strict Validation**: Waivers with empty reasons, whitespace, expired TTLs, or invalid timestamps are rejected.
- **Schema Gating**: If the contract specifies `allow_exceptions: false`, the runtime ignores all waivers, preventing unauthorized approvals.

---

## 10. CLI Reference & CI/CD Integration

### CLI Commands (23 Subcommands + `--version`/`-v` & `--workspace`)
```bash
# Scaffold starter contract or inspect active session status
intent-contract init [<name>]
intent-contract status [--format text|json]

# Start a contract session
intent-contract start <contract-name> [--force]

# Check active contract or verify against a Git ref without a session
intent-contract check [--base <ref>] [--contract <path>] [--index | --revision <sha>] [--format text|json|github|sarif] [--explain]

# Replay historical commits against a candidate policy
intent-contract simulate [--policy <path>] [--since <timespec>] [--limit <n>] [--format text|json]

# Pre-edit advisory path check (used by Claude Code PreToolUse hook)
intent-contract check-path <file> [--strict] [--format json]

# Manage waivers & launch stdio MCP server
intent-contract waive <finding-id> --reason <text> [--ticket <id>] [--approver <owner>] [--ttl <hours>] [--emergency]
intent-contract revoke-waiver <finding-id>
intent-contract mcp

# Full-repo architecture audit & debt ratchet
intent-contract audit [--policy .intent/policy.yaml] [--save-baseline .intent/arch-debt.json] [--format text|json|sarif]

# Reverse architecture diagram generator (Mermaid or Draw.io)
intent-contract arch init [--format mermaid|drawio] [--depth 2] [--output docs/architecture.mmd]

# QA suite: report delta, policy self-tests, quarantine ledger, mutation score, local WASM grammars
intent-contract verify-tests --baseline <report> --current <report> [--min-coverage <pct>] [--format text|json]
intent-contract test-policy [.intent/policy.test.yaml] [--format text|json]
intent-contract quarantine [--file .intent/quarantine.yaml] [--format text|json]
intent-contract mutation --report <path> [--min-kill-rate <pct>] [--format text|json]
intent-contract grammars <status|install --from <dir>> [--format text|json]

# Baseline checkpoints
intent-contract checkpoint <save|list|rollback> [name]

# Generate AI safety compliance certificate (optional badge, PR comment, and Ed25519 v2 signed receipt)
intent-contract report [--output <path>] [--badge <path>] [--pr-comment <path>] [--sign-key <ed25519.pem>]
intent-contract report --verify <receipt.json> [--public-key <pub.pem>] [--allow-self-signed]

# Inspect & export drift history (real binary SQLite 3 & Apache Parquet via pure-WASM/JS)
intent-contract history [--limit <n>] [--format text|json] [--export json|csv|sql|sqlite|parquet [--output <path>]]

# Revert a file, install auto-update-safe Git hooks, show guide, or stop session
intent-contract revert <file-path>
intent-contract hook install
intent-contract guide
intent-contract stop
intent-contract --workspace <repo-path> <command>
```

### GitHub Actions CI Workflow Example
```yaml
name: Intent Contract Policy Check

on:
  pull_request:
    branches: [main, master]

jobs:
  verify-contract:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - uses: actions/setup-node@v4
        with:
          node-version: 22

      - name: Install Intent Contract
        run: npm install -g anilkumar4/intent-contract-vs-ext

      - name: Verify Contract Against Base Branch
        run: |
          intent-contract check \
            --base origin/${{ github.base_ref }} \
            --contract .intent/default.yaml \
            --format github

      - name: Generate Session Compliance Report
        if: always()
        run: |
          intent-contract report
```

> [!NOTE]
> When running in GitHub Actions CI, setting `GITHUB_STEP_SUMMARY` causes `intent-contract check` and `intent-contract report` to append rich Markdown compliance summaries and violation tables directly to the Actions run summary page.

---

## 11. Summary: Why Intent Contract is Built for Modern AI Engineering

| Feature | Without Intent Contract | With Intent Contract |
| --- | --- | --- |
| **Agent Guardrails** | Rely on system prompts and hope the LLM complies. | Strict Git-level cryptographic enforcement. |
| **Test Quality** | Agents silently delete assertions or skip flaky tests. | Test weakening and assertion loss are flagged instantly. |
| **Architecture** | Codebases drift into spaghetti dependencies over time. | Validated in real-time against visual architecture diagrams. |
| **Git Safety** | Unfinished or out-of-scope work is pushed to remote. | `pre-commit` and `pre-push` hooks block violations at the source. |
| **Remediation** | Manual human review and debugging of diffs. | Structured Markdown remediation ready for one-click prompt injection. |

---

## 12. `v2.0.x` Modular Architecture (Phases 0–10 Complete)

| Area | Key Modules | Capabilities |
| --- | --- | --- |
| **Extension & Multi-Root** | `src/extension.ts` (`188` lines), `src/extension/helpers.ts`, `src/extension/commands.ts`, `src/extension/session/*` | `32/32` `package.json` commands (+ internal `statusClick`), simultaneous multi-root `repos` map with live background checks (`checkSingleRepoState` / `refreshBackgroundRepos`), Workspace Trust gating, and `vscode.workspace.fs` file watching. |
| **Core Engine & Git** | `src/core/{engine,sessionManager}.ts`, `src/runtime/contracts/*`, `src/git/{cli,snapshot,diff,indexReader,virtualTree,revert,checkpoints}.ts` | Per-repo mutex, `AbortSignal`, epoch guard, worktree-safe locking, zero-checkout `VirtualTreeFs`, `DIRC` v2/v3 fast mode with v4 fallback (`984 ms` on `10,000` files), commit-backed checkpoints. |
| **3-Tier Policy & Federation** | `src/contract/{schema,loader,template,federation}.ts`, `src/contract/merger/*` | Native Zod v4, monotonic 3-tier merge (`.intent/policy.yaml` → `.intent/qa.yaml` → task YAML), local `extends:` with SHA-256 lockfile, fail-closed `CODEOWNERS`/TTL/break-glass waivers. |
| **Architecture & Debt** | `src/architecture/{graphIndex,graphAnalysis,generator,simulate}.ts`, `src/architecture/diagramParser/*` | Blob-SHA incremental full-graph index (`20,000`-entry cap), Tarjan SCC cycles, BFS transitive `forbid_edges`, `public_api_only`, `max_fan_out`, stale edges, debt ratchet, `arch init`, and historical `simulate`. |
| **AST, QA & Enterprise** | `src/ast/{adapter,ts/*,multiLang/*,treeSitter/*}`, `src/detectors/*`, `src/qa/*`, `src/state/{signedReceipt,history,historyExport}.ts` | 8-language AST fabric, bundled pure-WASM `web-tree-sitter` runtime (`dist/web-tree-sitter.wasm`), Anti-Faking-Green v2, diff coverage, reverse-import `test_impact`, `mutationScore`, `quarantine.yaml`, AST-verified `@req` traceability, Dashboard Coverage Matrix (`repoTestScanner.ts`), Ed25519 v2 signed receipts, and real binary SQLite 3 (`sql.js`) / Apache Parquet (`hyparquet-writer`) exports. |
| **IDE-Native Cockpit** | `src/ui/{dashboard/*,architectureInspector/*,visualBuilder/*,contractCustomEditor,yamlIntelligence,waiverComments,testingController,fileDecorations,gutterDecorations,hoverProvider,chatIntegration}.ts`, `media/webview.css` | Shared ThemeColor stylesheet with strict CSP (zero `'unsafe-inline'`), ARIA landmarks/tabs/live regions, panel serializers & `getState`/`setState`, bidirectional visual YAML designer, `Comments API` threads, native `TestController` with `TestRun.addCoverage()` badges, `l10n` / `package.nls.json`, and `@intent` chat/LM tools. |
| **Decomposition & Release** | All `191` `src/**/*.ts` files (`24,890` lines), `.github/workflows/release.yml`, `esbuild.mjs` | **0 files > 350 lines** (max: `349`), zero native C++ addons, `26 files / 3.2 MB` offline-safe cross-platform VSIX (Windows, macOS, Remote Linux), `scripts/attest-receipt.mjs`, and SHA-256 checksummed GitHub Releases. |
