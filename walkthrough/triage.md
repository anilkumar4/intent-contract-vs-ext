# Monitor, Revert & Push

### Real-Time Triage & Observability in Your Workspace

As your AI agent writes code:

- **Mission Control Dashboard**: Live radar scorecards across scope, tests, dependencies, and architecture, with 1-click corrective agent prompts.
- **Architecture Drift Inspector**: Interactive Mermaid diagram with green allowed edges, red dashed cross-import violation arrows, and 1-click "Jump to Line" navigation.
- **Problems Panel & In-Editor Squiggles**: Violations appear with exact line attribution and remediation advice (e.g. `[test_weakening/assertion_loss] Net assertion count dropped by 2`).
- **Interactive Quick-Fixes (`Ctrl+.`)**: Add files to scope or revert with native VS Code quick actions.
- **Ambient CodeLens**: Non-intrusive status pills at line 1 (`In-Scope`, `Read-Only`, `Out of Scope`).
- **Activity Bar Sidebar (4 Views)**: Track **Active Session & Scope**, **Findings** (grouped by file, severity, detector, or persona, with filtering), **Waivers & Debt**, and **Architecture & QA Pulse** alongside Explorer badges (`RO`, `RO!`, `MOD`, `OUT`, `HR`) and inline gutter bars.
- **Diff with Baseline**: Right-click any file to see side-by-side changes against the pristine baseline snapshot.
- **Revert File, Hunk, or Symbol**: Instantly roll back a file, a single diff hunk, or an AST symbol to baseline without touching git history (plus baseline **Checkpoints**).
- **Add Waiver**: For intentional exceptions, record a tamper-evident audit waiver with smart justification templates (or PR waiver YAML files in `.intent/waivers/*.yaml`).
- **Session Compliance Report**: Generate an audit certificate with optional Ed25519 signed receipt (`--sign-key` / `--verify`).
- **Guarded Push**: `git push` is verified by the `pre-push` hook, ensuring broken or unapproved changes never reach remote branches.

[Open Mission Control Dashboard](command:intentContract.openDashboard)

[Open Intent Contract Sidebar](command:workbench.view.extension.intent-contract-sidebar)

