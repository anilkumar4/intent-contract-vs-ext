import { CONTRACT_PRESETS } from "../presets";
import { buildCspMeta, createNonce, escapeHtml, escapeJsonForScript } from "../webviewSecurity";
import { VISUAL_BUILDER_CLIENT_SCRIPT } from "./clientScript";
import type { DiscoveredDiagram } from "./symbolExtractor";

export function renderVisualBuilderHtml(
  cspSource: string,
  context: { diagrams: DiscoveredDiagram[]; activeSymbols: string[]; detectedFolders: string[] }
): string {
  const symbolBadges = context.activeSymbols.map(
    (s) => `<button type="button" class="badge-btn" data-add-symbol="${escapeHtml(s)}">+ ${escapeHtml(s)}</button>`
  ).join(" ");

  const folderBadges = context.detectedFolders.map(
    (f) => `<button type="button" class="badge-btn" data-add-modify="${escapeHtml(f)}">+ ${escapeHtml(f)}</button>`
  ).join(" ");

  const diagramOptions = [
    `<option value="">None (skip architecture drift)</option>`,
    ...context.diagrams.map((d) => `<option value="${escapeHtml(d.path)}">${escapeHtml(d.path)} (${d.nodes.length} nodes)</option>`)
  ].join("");

  const nonce = createNonce();

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${buildCspMeta(cspSource, nonce)}
  <title>Intent Contract: Visual Builder</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, #3c3c3c);
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, #3a3d41);
      --btn-sec-fg: var(--vscode-button-secondaryForeground, #ffffff);
      --card-bg: var(--vscode-editorWidget-background, #252526);
      --border: var(--vscode-editorWidget-border, #454545);
      --accent: var(--vscode-textLink-foreground, #3794ff);
    }
    body { font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto); background-color: var(--bg); color: var(--fg); margin: 0; padding: 24px; line-height: 1.5; }
    .header { margin-bottom: 24px; border-bottom: 1px solid var(--border); padding-bottom: 16px; }
    .header h1 { margin: 0 0 8px 0; font-size: 20px; font-weight: 600; display: flex; align-items: center; gap: 8px; }
    .header p { margin: 0; color: var(--vscode-descriptionForeground); font-size: 13px; }
    .form-group { margin-bottom: 20px; }
    label { display: block; font-weight: 600; font-size: 13px; margin-bottom: 6px; }
    .hint { font-size: 11px; color: var(--vscode-descriptionForeground); margin-bottom: 6px; }
    input[type="text"], textarea, select { width: 100%; box-sizing: border-box; background: var(--input-bg); color: var(--input-fg); border: 1px solid var(--input-border); padding: 8px 10px; border-radius: 4px; font-family: inherit; font-size: 13px; }
    textarea { min-height: 64px; resize: vertical; }
    .badge-bar { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .badge-btn { background: var(--card-bg); border: 1px solid var(--border); color: var(--fg); padding: 3px 8px; border-radius: 12px; font-size: 11px; cursor: pointer; transition: background 0.15s; }
    .badge-btn:hover { background: var(--input-border); }
    .checkbox-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; background: var(--card-bg); padding: 14px; border-radius: 6px; border: 1px solid var(--border); }
    .checkbox-item { display: flex; align-items: flex-start; gap: 8px; }
    .checkbox-item input { margin-top: 3px; }
    .checkbox-label { font-size: 12px; }
    .checkbox-label strong { display: block; font-size: 12px; margin-bottom: 2px; }
    .checkbox-label span { color: var(--vscode-descriptionForeground); font-size: 11px; }
    .actions-bar { margin-top: 28px; display: flex; gap: 12px; flex-wrap: wrap; }
    .btn { padding: 9px 18px; font-size: 13px; font-weight: 500; border-radius: 4px; border: none; cursor: pointer; display: flex; align-items: center; gap: 6px; }
    .btn-primary { background: var(--btn-bg); color: var(--btn-fg); }
    .btn-primary:hover { background: var(--btn-hover); }
    .btn-secondary { background: var(--btn-sec-bg); color: var(--btn-sec-fg); }
    .btn-secondary:hover { opacity: 0.9; }
    .node-cards-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; margin-top: 8px; }
    .node-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
    .node-card-title { font-weight: 600; font-size: 12px; color: var(--accent); }
    .node-card-paths { font-size: 11px; color: var(--vscode-descriptionForeground); font-family: monospace; word-break: break-all; }
    .node-card-actions { display: flex; gap: 6px; margin-top: 4px; }
    .preset-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; margin-top: 8px; }
    .preset-card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 6px; padding: 10px 12px; cursor: pointer; text-align: left; color: var(--fg); font-family: inherit; }
    .preset-card:hover { border-color: var(--accent); }
    .preset-card strong { display: block; font-size: 12px; color: var(--accent); margin-bottom: 3px; }
    .preset-card span { display: block; font-size: 11px; color: var(--vscode-descriptionForeground); }
    .notice-box { display: none; padding: 10px 12px; border-radius: 6px; margin-bottom: 14px; font-size: 12px; background: var(--card-bg); border-left: 4px solid var(--accent); }
    .notice-error { border-left-color: #f44336; background: rgba(244, 67, 54, 0.12); }
    .impact-box { margin-top: 10px; padding: 10px 12px; border-radius: 6px; background: var(--card-bg); border: 1px solid var(--border); font-size: 12px; display: none; }
    .impact-ok { color: #89d185; }
    .impact-warn { color: #cca700; }
    .impact-err { color: #f48771; }
  </style>
</head>
<body>
  <div class="header">
    <h1>🛡️ Visual Contract Builder</h1>
    <p>Declare your AI task boundary visually. Pick a preset, auto-suggest scope, preview impact, and generate contracts without writing YAML.</p>
  </div>

  <div id="formNotice" class="notice-box"></div>

  <div class="form-group">
    <label>Preset Template Gallery</label>
    <div class="hint">Click a preset to pre-populate scope paths and recommended guardrails:</div>
    <div id="presetGallery" class="preset-grid"></div>
  </div>

  <form id="contractForm">
    <div class="form-group">
      <label for="name">Contract Name *</label>
      <div class="hint">Unique name identifying this feature or task (e.g. feature-proration, fix-auth-flow).</div>
      <input type="text" id="name" placeholder="feature-proration" required />
    </div>

    <div class="form-group">
      <label for="intent">Task Intent *</label>
      <div class="hint">Clear natural language goal describing what you are asking your AI agent to build.</div>
      <textarea id="intent" placeholder="Implement subscription proration calculations for billing upgrades" required></textarea>
    </div>

    <div class="form-group">
      <label for="modify">Allowed Modify Paths (scope.modify) *</label>
      <div class="hint">One glob pattern per line. Files outside these paths will produce errors if edited.</div>
      <textarea id="modify" placeholder="src/**&#10;test/**" required>src/**&#10;test/**</textarea>
      ${folderBadges ? `<div class="badge-bar"><span>Folders:</span> ${folderBadges}</div>` : ""}
      <div class="badge-bar" style="margin-top: 8px;">
        <button type="button" class="badge-btn" id="btnAutoScope">✨ Auto-Scope Suggestions (Diff + Open Tabs)</button>
        <button type="button" class="badge-btn" id="btnPreviewImpact">🔍 Preview Scope Impact</button>
      </div>
      <div id="impactPreviewBox" class="impact-box"></div>
    </div>

    <div class="form-group">
      <label for="readOnly">Protected Read-Only Paths (scope.read_only)</label>
      <div class="hint">One glob pattern per line. Explicitly protected files (e.g. database layers, secrets, configs).</div>
      <textarea id="readOnly" placeholder="secrets/**&#10;.env*&#10;src/shared/db.ts"></textarea>
    </div>

    <div class="form-group">
      <label for="symbols">Allowed Functions / Symbols (scope.modify_symbols)</label>
      <div class="hint">Comma-separated function or method names. Edits to local variables inside these functions are permitted; other symbol changes fail.</div>
      <input type="text" id="symbols" placeholder="prorate, calculateUpgradeDelta" />
      ${symbolBadges ? `<div class="badge-bar"><span>Active file symbols:</span> ${symbolBadges}</div>` : ""}
    </div>

    <div class="form-group">
      <label>Protection Guardrails (forbid)</label>
      <div class="hint">Select critical failure modes to guard against during AI vibe coding:</div>
      <div class="checkbox-grid">
        <div class="checkbox-item">
          <input type="checkbox" id="forbidTestWeakening" checked />
          <div class="checkbox-label"><strong>Forbid Test Weakening</strong><span>Catches net assertion loss, .toBe() downgrades, @Disabled, and tautological tests.</span></div>
        </div>
        <div class="checkbox-item">
          <input type="checkbox" id="forbidNewDeps" checked />
          <div class="checkbox-label"><strong>Forbid New Dependencies</strong><span>Stops hallucinated packages and unvetted additions to package.json / requirements.txt.</span></div>
        </div>
        <div class="checkbox-item">
          <input type="checkbox" id="forbidHighRisk" checked />
          <div class="checkbox-label"><strong>Forbid High-Risk Files</strong><span>Protects CI/CD workflows, Dockerfiles, Terraform configs, and environment variables.</span></div>
        </div>
        <div class="checkbox-item">
          <input type="checkbox" id="forbidArchDrift" />
          <div class="checkbox-label"><strong>Enforce Architecture Boundaries</strong><span>Evaluates code imports against Mermaid (.mmd) or Draw.io (.drawio) system diagrams.</span></div>
        </div>
        <div class="checkbox-item">
          <input type="checkbox" id="forbidApiBreaking" />
          <div class="checkbox-label"><strong>Forbid API Breaking Changes</strong><span>Guards exported TS/JS APIs, OpenAPI endpoints, GraphQL fields, and Protobuf tags.</span></div>
        </div>
        <div class="checkbox-item">
          <input type="checkbox" id="forbidMigrations" />
          <div class="checkbox-label"><strong>Forbid Destructive Migrations</strong><span>Blocks DROP TABLE/COLUMN, TRUNCATE, and SQL DDL missing rollback markers.</span></div>
        </div>
      </div>
    </div>

    <div class="form-group" id="diagramGroup" style="display: none;">
      <label for="diagram">Architecture Diagram</label>
      <div class="hint">Select a diagram from your repository to enforce:</div>
      <select id="diagram">${diagramOptions}</select>
      <div id="diagramNodesSection" style="margin-top: 12px; display: none;">
        <label>Diagram Nodes & Scoping Shortcuts</label>
        <div class="hint">Click to add node paths to modify scope or lock as read-only:</div>
        <div id="diagramNodesContainer" class="node-cards-grid"></div>
      </div>
    </div>

    <div class="form-group">
      <div class="checkbox-item">
        <input type="checkbox" id="allowExceptions" checked />
        <div class="checkbox-label"><strong>Allow Waivers (allow_exceptions)</strong><span>Permits developers to record documented, audit-trailed waivers for intentional exceptions.</span></div>
      </div>
    </div>

    <div class="actions-bar">
      <button type="button" class="btn btn-primary" data-submit-command="saveAndStart">▶ Save & Start Session</button>
      <button type="button" class="btn btn-secondary" data-submit-command="saveOnly">💾 Save Contract Template</button>
      <button type="button" class="btn btn-secondary" data-submit-command="copyPrompt">📋 Copy AI Agent Prompt</button>
    </div>
  </form>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const diagramsData = ${escapeJsonForScript(context.diagrams)};
    const presetsData = ${escapeJsonForScript(CONTRACT_PRESETS)};
    ${VISUAL_BUILDER_CLIENT_SCRIPT}
  </script>
</body>
</html>`;
}
