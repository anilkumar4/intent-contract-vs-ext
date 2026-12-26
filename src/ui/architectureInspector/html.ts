import { buildStrictExternalCsp } from "../webview/shared";
import { createNonce, escapeJsonForScript } from "../webviewSecurity";
import { INSPECTOR_CLIENT_SCRIPT } from "./clientScript";
import type { InspectorStatePayload } from "./payload";

export function renderInspectorShellHtml(
  cspSource: string,
  cssUri: string,
  mermaidUri: string,
  initialState: InspectorStatePayload
): string {
  const nonce = createNonce();
  const cspMeta = buildStrictExternalCsp({ cspSource } as import("vscode").Webview, nonce);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${cspMeta}
  <link rel="stylesheet" href="${cssUri}" />
  <title>Intent Contract: Architecture Drift Inspector</title>
  <script nonce="${nonce}" src="${mermaidUri}"></script>
</head>
<body class="ic-shell">
  <main role="main" aria-label="Architecture Drift Inspector">
    <header class="ic-header">
      <div>
        <h1>Architecture Drift Inspector</h1>
        <p id="headerSubtitle"></p>
      </div>
      <div class="ic-actions">
        <button type="button" class="btn btn-ghost" data-cmd="openContract">Contract YAML</button>
        <button type="button" class="btn btn-ghost hidden" id="btnOpenDiagram" data-cmd="openDiagram">Baseline Diagram</button>
        <button type="button" class="btn btn-ghost" data-cmd="exportDiagram">Export .mmd</button>
        <button type="button" class="btn btn-primary" data-cmd="recheck">Re-check</button>
      </div>
    </header>

    <div id="statusBanner" role="status" aria-live="polite"></div>

    <div id="workspaceContent" class="hidden">
      <div class="scorecards" id="scorecards" role="region" aria-label="Architecture health metrics"></div>

      <div class="tabs" id="viewTabs" role="tablist" aria-label="Inspector views">
        <button type="button" role="tab" aria-selected="true" aria-controls="tab-drift" class="tab active" data-tab="drift">Live Drift Overlay</button>
        <button type="button" role="tab" aria-selected="false" aria-controls="tab-dsm" class="tab" data-tab="dsm">Dependency Matrix (DSM)</button>
        <button type="button" role="tab" aria-selected="false" aria-controls="tab-cycles" class="tab" data-tab="cycles">Cycles</button>
        <button type="button" role="tab" aria-selected="false" aria-controls="tab-stale" class="tab" data-tab="stale">Stale Edges</button>
        <button type="button" role="tab" aria-selected="false" aria-controls="tab-debt" class="tab" data-tab="debt">Debt Burn-Down</button>
      </div>

      <section id="tab-drift" role="tabpanel" class="panel-section">
        <div class="flex-between">
          <strong>Architectural Graph &amp; Drift Overlay</strong>
          <div class="row-actions">
            <button type="button" class="btn btn-ghost" data-zoom="in" aria-label="Zoom in">Zoom +</button>
            <button type="button" class="btn btn-ghost" data-zoom="out" aria-label="Zoom out">Zoom −</button>
            <button type="button" class="btn btn-ghost" data-zoom="reset" aria-label="Reset zoom">Fit</button>
          </div>
        </div>
        <div id="mermaid-offline-notice" class="callout callout-warning hidden" role="alert">Could not render the bundled Mermaid diagram. Showing the raw diagram source below.</div>
        <div class="diagram-container">
          <div id="diagramCanvas" class="diagram-canvas">
            <pre class="mermaid" id="mermaidGraph"></pre>
          </div>
        </div>
      </section>

      <section id="tab-dsm" role="tabpanel" class="panel-section hidden"><strong>Dependency Structure Matrix (Rows depend on Columns)</strong><div id="dsmContainer" class="scroll-x"></div></section>
      <section id="tab-cycles" role="tabpanel" class="panel-section hidden"><strong>Circular Dependency Cycles (Tarjan SCC)</strong><div id="cyclesContainer" class="mt-8"></div></section>
      <section id="tab-stale" role="tabpanel" class="panel-section hidden"><strong>Stale Diagram Edges (Declared but zero observed imports)</strong><div id="staleContainer" class="mt-8"></div></section>
      <section id="tab-debt" role="tabpanel" class="panel-section hidden"><strong>Legacy Architecture Debt Ratchet</strong><div id="debtContainer" class="mt-8"></div></section>

      <section class="panel-section" aria-labelledby="violationsHeading"><strong id="violationsHeading">Detected Violations</strong><div id="violationsContainer"></div></section>
      <section class="panel-section" aria-labelledby="nodesHeading"><strong id="nodesHeading">Nodes &amp; Coupling Metrics (Click a node for Detail Drawer)</strong><div id="nodesContainer"></div><div id="detailDrawer" class="drawer hidden" role="region" aria-label="Node detail drawer"></div></section>
    </div>
  </main>
  <script type="application/json" id="initialInspectorState">${escapeJsonForScript(initialState)}</script>
  <script nonce="${nonce}">${INSPECTOR_CLIENT_SCRIPT}</script>
</body>
</html>`;
}
