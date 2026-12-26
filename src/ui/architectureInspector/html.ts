import { buildCspMeta, createNonce, escapeJsonForScript } from "../webviewSecurity";
import { INSPECTOR_CLIENT_SCRIPT } from "./clientScript";
import type { InspectorStatePayload } from "./payload";

export function renderInspectorShellHtml(
  cspSource: string,
  mermaidUri: string,
  initialState: InspectorStatePayload
): string {
  const nonce = createNonce();
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${buildCspMeta(cspSource, nonce)}
  <title>Intent Contract: Architecture Drift Inspector</title>
  <script nonce="${nonce}" src="${mermaidUri}"></script>
  <style>
    :root {
      --bg: var(--vscode-editor-background, #1e1e1e);
      --fg: var(--vscode-foreground, #cccccc);
      --card-bg: var(--vscode-editorWidget-background, #252526);
      --card-border: var(--vscode-widget-border, #3c3c3c);
      --accent: var(--vscode-button-background, #0e639c);
      --accent-hover: var(--vscode-button-hoverBackground, #1177bb);
      --accent-fg: var(--vscode-button-foreground, #ffffff);
      --danger: var(--vscode-errorForeground, #f48771);
      --danger-bg: rgba(244, 135, 113, 0.12);
      --warn: var(--vscode-editorWarning-foreground, #cca700);
      --success: var(--vscode-testing-iconPassed, #89d185);
      --success-bg: rgba(137, 209, 133, 0.12);
      --badge-bg: var(--vscode-badge-background, #4d4d4d);
      --badge-fg: var(--vscode-badge-foreground, #ffffff);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif); font-size: var(--vscode-font-size, 13px); color: var(--fg); background-color: var(--bg); padding: 20px; line-height: 1.5; }
    .header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 16px; padding-bottom: 14px; border-bottom: 1px solid var(--card-border); gap: 12px; flex-wrap: wrap; }
    .header-left h1 { font-size: 19px; font-weight: 600; }
    .header-left p { color: var(--vscode-descriptionForeground, #888); font-size: 12px; margin-top: 3px; }
    .header-actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .btn { background: var(--card-bg); color: var(--fg); border: 1px solid var(--card-border); padding: 5px 10px; border-radius: 4px; cursor: pointer; font-size: 12px; font-family: inherit; }
    .btn:hover { background: var(--vscode-toolbar-hoverBackground, rgba(90,93,94,0.31)); }
    .btn-primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-danger { color: var(--danger); border-color: var(--danger); }
    .btn-danger:hover { background: var(--danger-bg); }
    .scorecards { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; margin-bottom: 16px; }
    .card { background: var(--card-bg); border: 1px solid var(--card-border); border-radius: 6px; padding: 12px; }
    .card-title { font-size: 10px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--vscode-descriptionForeground, #888); margin-bottom: 4px; }
    .card-value { font-size: 20px; font-weight: 700; }
    .pass { color: var(--success); }
    .fail { color: var(--danger); }
    .warn { color: var(--warn); }
    .tabs { display: flex; gap: 6px; margin-bottom: 14px; border-bottom: 1px solid var(--card-border); padding-bottom: 8px; flex-wrap: wrap; }
    .tab { padding: 5px 12px; border-radius: 4px; border: 1px solid transparent; cursor: pointer; background: transparent; color: var(--fg); font-size: 12px; }
    .tab.active { background: var(--accent); color: var(--accent-fg); }
    .panel-section { background: var(--card-bg); border: 1px solid var(--card-border); border-radius: 6px; padding: 16px; margin-bottom: 16px; }
    .diagram-container { background: var(--bg); border: 1px solid var(--card-border); border-radius: 6px; padding: 16px; overflow: auto; max-height: 480px; min-height: 180px; display: flex; justify-content: flex-start; align-items: flex-start; }
    table { width: 100%; border-collapse: collapse; margin-top: 8px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--card-border); font-size: 12px; vertical-align: top; }
    th { color: var(--vscode-descriptionForeground, #888); font-size: 11px; text-transform: uppercase; }
    .dsm-cell { text-align: center; font-weight: 700; min-width: 34px; }
    .dsm-allowed { background: rgba(76, 175, 80, 0.25); }
    .dsm-violation { background: rgba(229, 57, 53, 0.35); }
    .dsm-self { opacity: 0.3; }
    .badge { display: inline-block; padding: 2px 7px; border-radius: 10px; background: var(--badge-bg); color: var(--badge-fg); font-size: 11px; margin-right: 4px; }
    .badge-cycle { background: #c62828; color: #fff; }
    .callout { padding: 12px 14px; border-radius: 6px; background: var(--card-bg); border-left: 4px solid var(--accent); margin-bottom: 14px; }
    .callout-warning { border-left-color: var(--danger); background: var(--danger-bg); }
    .callout-success { border-left-color: var(--success); background: var(--success-bg); }
    .drawer { background: var(--bg); border: 1px solid var(--accent); border-radius: 6px; padding: 14px; margin-top: 12px; }
    .hidden { display: none !important; }
    .row-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <h1>Architecture Drift Inspector v2</h1>
      <p id="headerSubtitle"></p>
    </div>
    <div class="header-actions">
      <button class="btn" data-cmd="openContract">Contract YAML</button>
      <button class="btn hidden" id="btnOpenDiagram" data-cmd="openDiagram">Baseline Diagram</button>
      <button class="btn" data-cmd="exportDiagram">Export .mmd</button>
      <button class="btn btn-primary" data-cmd="recheck">Re-check</button>
    </div>
  </div>
  <div id="statusBanner"></div>
  <div id="workspaceContent" class="hidden">
    <div class="scorecards" id="scorecards"></div>
    <div class="tabs" id="viewTabs">
      <button class="tab active" data-tab="drift">Live Drift Overlay</button>
      <button class="tab" data-tab="dsm">Dependency Matrix (DSM)</button>
      <button class="tab" data-tab="cycles">Cycles</button>
      <button class="tab" data-tab="stale">Stale Edges</button>
      <button class="tab" data-tab="debt">Debt Burn-Down</button>
    </div>
    <div id="tab-drift" class="panel-section">
      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <strong>Architectural Graph &amp; Drift Overlay</strong>
        <div class="row-actions">
          <button class="btn" data-zoom="in">Zoom +</button>
          <button class="btn" data-zoom="out">Zoom −</button>
          <button class="btn" data-zoom="reset">Fit</button>
        </div>
      </div>
      <div id="mermaid-offline-notice" class="callout callout-warning hidden">Could not render the bundled Mermaid diagram. Showing the raw diagram source below.</div>
      <div class="diagram-container">
        <div id="diagramCanvas" style="transform-origin: center top; transition: transform 0.15s ease;">
          <pre class="mermaid" id="mermaidGraph"></pre>
        </div>
      </div>
    </div>
    <div id="tab-dsm" class="panel-section hidden"><strong>Dependency Structure Matrix (Rows depend on Columns)</strong><div id="dsmContainer" style="overflow:auto; margin-top:8px;"></div></div>
    <div id="tab-cycles" class="panel-section hidden"><strong>Circular Dependency Cycles (Tarjan SCC)</strong><div id="cyclesContainer" style="margin-top:8px;"></div></div>
    <div id="tab-stale" class="panel-section hidden"><strong>Stale Diagram Edges (Declared but zero observed imports)</strong><div id="staleContainer" style="margin-top:8px;"></div></div>
    <div id="tab-debt" class="panel-section hidden"><strong>Legacy Architecture Debt Ratchet</strong><div id="debtContainer" style="margin-top:8px;"></div></div>
    <div class="panel-section"><strong id="violationsHeading">Detected Violations</strong><div id="violationsContainer"></div></div>
    <div class="panel-section"><strong id="nodesHeading">Nodes &amp; Coupling Metrics (Click a node for Detail Drawer)</strong><div id="nodesContainer"></div><div id="detailDrawer" class="drawer hidden"></div></div>
  </div>
  <script type="application/json" id="initialInspectorState">${escapeJsonForScript(initialState)}</script>
  <script nonce="${nonce}">${INSPECTOR_CLIENT_SCRIPT}</script>
</body>
</html>`;
}
