import { CONTRACT_PRESETS } from "../presets";
import { buildStrictExternalCsp } from "../webview/shared";
import { createNonce, escapeHtml, escapeJsonForScript } from "../webviewSecurity";
import { VISUAL_BUILDER_CLIENT_SCRIPT } from "./clientScript";
import type { DiscoveredDiagram } from "./symbolExtractor";

export function renderVisualBuilderHtml(
  cspSource: string,
  cssUri: string,
  context: { diagrams: DiscoveredDiagram[]; activeSymbols: string[]; detectedFolders: string[] }
): string {
  const symbolBadges = context.activeSymbols.map(
    (s) => `<button type="button" class="badge-btn" data-add-symbol="${escapeHtml(s)}" aria-label="Add symbol ${escapeHtml(s)}">+ ${escapeHtml(s)}</button>`
  ).join(" ");

  const folderBadges = context.detectedFolders.map(
    (f) => `<button type="button" class="badge-btn" data-add-modify="${escapeHtml(f)}" aria-label="Add folder ${escapeHtml(f)}">+ ${escapeHtml(f)}</button>`
  ).join(" ");

  const diagramOptions = [
    `<option value="">None (skip architecture drift)</option>`,
    ...context.diagrams.map((d) => `<option value="${escapeHtml(d.path)}">${escapeHtml(d.path)} (${d.nodes.length} nodes)</option>`)
  ].join("");

  const nonce = createNonce();
  const cspMeta = buildStrictExternalCsp({ cspSource } as import("vscode").Webview, nonce);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${cspMeta}
  <link rel="stylesheet" href="${cssUri}" />
  <title>Intent Contract: Visual Builder</title>
</head>
<body class="ic-shell">
  <main role="main" aria-label="Visual Contract Builder">
    <header class="ic-header">
      <div>
        <h1>Visual Contract Builder</h1>
        <p>Declare your AI task boundary visually. Pick a preset, auto-suggest scope, preview impact, and generate contracts without writing YAML.</p>
      </div>
    </header>

    <div id="formNotice" class="notice-box hidden" role="status" aria-live="polite"></div>

    <section class="form-group" aria-label="Preset template gallery">
      <label>Preset Template Gallery</label>
      <div class="hint">Click a preset to pre-populate scope paths and recommended guardrails:</div>
      <div id="presetGallery" class="preset-grid"></div>
    </section>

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
        <div class="badge-bar mt-8">
          <button type="button" class="badge-btn" id="btnAutoScope">Auto-Scope Suggestions (Diff + Open Tabs)</button>
          <button type="button" class="badge-btn" id="btnPreviewImpact">Preview Scope Impact</button>
        </div>
        <div id="impactPreviewBox" class="impact-box hidden" role="status" aria-live="polite"></div>
      </div>

      <div class="form-group">
        <label for="readOnly">Protected Read-Only Paths (scope.read_only)</label>
        <div class="hint">One glob pattern per line. Explicitly protected files (e.g. database layers, secrets, configs).</div>
        <textarea id="readOnly" placeholder="secrets/**&#10;.env*&#10;src/shared/db.ts"></textarea>
      </div>

      <div class="form-group">
        <label for="symbols">Allowed Functions / Symbols (scope.modify_symbols)</label>
        <div class="hint">Comma-separated function or method names. Edits outside these symbols fail.</div>
        <input type="text" id="symbols" placeholder="prorate, calculateUpgradeDelta" />
        ${symbolBadges ? `<div class="badge-bar"><span>Active file symbols:</span> ${symbolBadges}</div>` : ""}
      </div>

      <fieldset class="form-group">
        <legend class="fw-600">Protection Guardrails (forbid)</legend>
        <div class="hint">Select critical failure modes to guard against during AI coding:</div>
        <div class="checkbox-grid">
          <label class="checkbox-item"><input type="checkbox" id="forbidTestWeakening" checked /><span class="checkbox-label"><strong>Forbid Test Weakening</strong><span>Catches assertion loss, matcher downgrades, skips, and tautological tests.</span></span></label>
          <label class="checkbox-item"><input type="checkbox" id="forbidNewDeps" checked /><span class="checkbox-label"><strong>Forbid New Dependencies</strong><span>Stops hallucinated packages and unvetted manifest changes.</span></span></label>
          <label class="checkbox-item"><input type="checkbox" id="forbidHighRisk" checked /><span class="checkbox-label"><strong>Forbid High-Risk Files</strong><span>Protects CI/CD workflows, Dockerfiles, Terraform, and env files.</span></span></label>
          <label class="checkbox-item"><input type="checkbox" id="forbidArchDrift" /><span class="checkbox-label"><strong>Enforce Architecture Boundaries</strong><span>Evaluates code imports against Mermaid or Draw.io diagrams.</span></span></label>
          <label class="checkbox-item"><input type="checkbox" id="forbidApiBreaking" /><span class="checkbox-label"><strong>Forbid API Breaking Changes</strong><span>Guards exported TS/JS APIs, OpenAPI, GraphQL, and Protobuf.</span></span></label>
          <label class="checkbox-item"><input type="checkbox" id="forbidMigrations" /><span class="checkbox-label"><strong>Forbid Destructive Migrations</strong><span>Blocks DROP TABLE/COLUMN, TRUNCATE, and unsafe schema diffs.</span></span></label>
        </div>
      </fieldset>

      <div class="form-group hidden" id="diagramGroup">
        <label for="diagram">Architecture Diagram</label>
        <div class="hint">Select a diagram from your repository to enforce:</div>
        <select id="diagram">${diagramOptions}</select>
        <div id="diagramNodesSection" class="mt-12 hidden">
          <label>Diagram Nodes &amp; Scoping Shortcuts</label>
          <div class="hint">Click to add node paths to modify scope or lock as read-only:</div>
          <div id="diagramNodesContainer" class="node-cards-grid"></div>
        </div>
      </div>

      <div class="form-group">
        <label class="checkbox-item"><input type="checkbox" id="allowExceptions" checked /><span class="checkbox-label"><strong>Allow Waivers (allow_exceptions)</strong><span>Permits documented, audit-trailed waivers for intentional exceptions.</span></span></label>
      </div>

      <div class="ic-actions">
        <button type="button" class="btn btn-primary" data-submit-command="saveAndStart">Save &amp; Start Session</button>
        <button type="button" class="btn btn-secondary" data-submit-command="saveOnly">Save Contract Template</button>
        <button type="button" class="btn btn-secondary" data-submit-command="copyPrompt">Copy AI Agent Prompt</button>
      </div>
    </form>
  </main>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const diagramsData = ${escapeJsonForScript(context.diagrams)};
    const presetsData = ${escapeJsonForScript(CONTRACT_PRESETS)};
    ${VISUAL_BUILDER_CLIENT_SCRIPT}
  </script>
</body>
</html>`;
}
