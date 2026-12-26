import * as vscode from "vscode";
import path from "node:path";
import type { Contract } from "../contract/schema";
import type { ContractSession } from "../state/session";
import type { ArchitectureAnalysis, ArchitectureViolation } from "../detectors/architectureDrift";
import { renderArchitectureDriftDiagram } from "../detectors/architectureDrift";
import { freezeDebtEntry } from "../architecture/graphAnalysis";
import { addPathPatternToScope } from "./scopeHelpers";
import { buildCspMeta, createNonce, escapeJsonForScript } from "./webviewSecurity";

export interface ArchitectureInspectorContext {
  root: string | undefined;
  session: ContractSession | undefined;
  contract: Contract | undefined;
  analysis: ArchitectureAnalysis | undefined;
  diagramPath: string | undefined;
}

interface InspectorNodePayload {
  id: string;
  label: string;
  globs: string[];
  group?: string;
  fanIn: number;
  fanOut: number;
  coupling: number;
  inCycle: boolean;
  inbound: string[];
  outbound: string[];
}

interface InspectorStatePayload {
  hasSession: boolean;
  hasArchConfig: boolean;
  hasForbid: boolean;
  contractName: string;
  contractIntent: string;
  diagramPath: string;
  mermaidSrc: string;
  theme: "dark" | "default";
  nodes: InspectorNodePayload[];
  allowedEdges: string[];
  observedEdges: string[];
  staleEdges: string[];
  cycles: string[][];
  violations: ArchitectureViolation[];
  frozenViolations: ArchitectureViolation[];
  resolvedDebtCount: number;
  debtBaselinePath: string;
}

export class ArchitectureInspectorPanel {
  public static currentPanel: ArchitectureInspectorPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private disposables: vscode.Disposable[] = [];
  private getContext: () => ArchitectureInspectorContext;
  private onRecheck: () => Promise<void>;
  private onRevertFile: (file: string) => Promise<void>;
  private initialized = false;

  public static async createOrShow(
    extensionUri: vscode.Uri,
    getContext: () => ArchitectureInspectorContext,
    onRecheck: () => Promise<void>,
    onRevertFile: (file: string) => Promise<void>
  ): Promise<ArchitectureInspectorPanel> {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (ArchitectureInspectorPanel.currentPanel) {
      ArchitectureInspectorPanel.currentPanel.panel.reveal(column);
      await ArchitectureInspectorPanel.currentPanel.refresh();
      return ArchitectureInspectorPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "intentContractArchitectureInspector",
      "Intent Contract: Architecture Drift Inspector",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    ArchitectureInspectorPanel.currentPanel = new ArchitectureInspectorPanel(
      panel,
      extensionUri,
      getContext,
      onRecheck,
      onRevertFile
    );
    await ArchitectureInspectorPanel.currentPanel.refresh();
    return ArchitectureInspectorPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    getContext: () => ArchitectureInspectorContext,
    onRecheck: () => Promise<void>,
    onRevertFile: (file: string) => Promise<void>
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.getContext = getContext;
    this.onRecheck = onRecheck;
    this.onRevertFile = onRevertFile;

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    if (typeof vscode.window.onDidChangeActiveColorTheme === "function") {
      this.disposables.push(
        vscode.window.onDidChangeActiveColorTheme((theme) => {
          const isDark = theme.kind === vscode.ColorThemeKind.Dark || theme.kind === vscode.ColorThemeKind.HighContrast;
          void this.panel.webview.postMessage?.({
            type: "setTheme",
            theme: isDark ? "dark" : "default"
          });
        })
      );
    }

    this.panel.webview.onDidReceiveMessage(
      async (message: {
        command: string;
        file?: string;
        line?: number;
        node?: string;
        mode?: "modify" | "read_only";
        violation?: ArchitectureViolation;
        from?: string;
        to?: string;
      }) => {
        switch (message.command) {
          case "recheck":
            await this.onRecheck();
            await this.refresh();
            break;
          case "jumpToLine":
            if (message.file) {
              await this.jumpToLine(message.file, message.line ?? 1);
            }
            break;
          case "revertFile":
            if (message.file) {
              await this.onRevertFile(message.file);
              await this.refresh();
            }
            break;
          case "openContract": {
            const ctx = this.getContext();
            if (ctx.root && ctx.session?.activeContract) {
              const uri = vscode.Uri.file(path.join(ctx.root, ctx.session.activeContract));
              await vscode.commands.executeCommand("vscode.open", uri);
            }
            break;
          }
          case "openDiagram": {
            const ctx = this.getContext();
            if (ctx.root && ctx.diagramPath) {
              const uri = vscode.Uri.file(path.join(ctx.root, ctx.diagramPath));
              await vscode.commands.executeCommand("vscode.open", uri);
            }
            break;
          }
          case "exportDiagram":
            void vscode.commands.executeCommand("intentContract.exportArchitectureDrift");
            break;
          case "scopeNode": {
            if (message.node) {
              const ctx = this.getContext();
              if (ctx.root && ctx.contract) {
                const paths = ctx.contract.architecture?.node_mappings?.[message.node] ?? [`src/${message.node.toLowerCase()}/**`];
                for (const p of paths) {
                  await addPathPatternToScope(ctx.root, ctx.session, this.onRecheck, p, message.mode ?? "modify");
                }
                await this.refresh();
                void vscode.window.showInformationMessage(
                  `Updated contract baseline: Node "${message.node}" mapped to ${message.mode === "modify" ? "modify scope" : "read-only"}.`
                );
              }
            }
            break;
          }
          case "freezeDebt": {
            const ctx = this.getContext();
            const v = message.violation;
            if (ctx.root && v) {
              const debtPath = ctx.contract?.architecture?.debt_baseline ?? ".intent/arch-debt.json";
              await freezeDebtEntry(ctx.root, debtPath, {
                rule: v.rule ?? "unlisted_edge",
                sourceNode: v.sourceNode,
                targetNode: v.targetNode,
                sourceFile: v.sourceFile,
                targetFile: v.targetFile
              });
              void vscode.window.showInformationMessage(
                `Frozen legacy debt entry (${v.sourceNode} → ${v.targetNode}) in ${debtPath}.`
              );
              await this.onRecheck();
              await this.refresh();
            }
            break;
          }
          case "copyAllowedEdge": {
            if (message.from && message.to) {
              const snippet = `${message.from} --> ${message.to}`;
              await vscode.env.clipboard.writeText(snippet);
              void vscode.window.showInformationMessage(`Copied Mermaid edge "${snippet}" to clipboard for your draft policy diagram.`);
            }
            break;
          }
        }
      },
      null,
      this.disposables
    );
  }

  public async refresh(): Promise<void> {
    const payload = this.buildPayload(this.getContext());
    if (!this.initialized || typeof this.panel.webview.postMessage !== "function") {
      this.initialized = true;
      this.panel.webview.html = this.renderShellHtml(payload);
      return;
    }
    await this.panel.webview.postMessage({ type: "updateState", payload });
  }

  public dispose(): void {
    ArchitectureInspectorPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const item = this.disposables.pop();
      if (item) item.dispose();
    }
  }

  private buildPayload(ctx: ArchitectureInspectorContext): InspectorStatePayload {
    const hasSession = Boolean(ctx.session && ctx.contract);
    const hasArchConfig = Boolean(
      ctx.contract?.architecture?.diagram ||
      ctx.contract?.architecture?.layers?.length ||
      ctx.contract?.architecture?.forbid_edges?.length ||
      ctx.contract?.architecture?.rules
    );
    const hasForbid = Boolean(ctx.contract?.forbid.includes("architecture_drift"));
    const analysis = ctx.analysis;
    const violations = analysis?.violations ?? [];
    const allowedEdges = [...(analysis?.graph.allowedEdges ?? [])].sort();
    const observedEdges = analysis?.observedEdges ?? [];
    const staleEdges = analysis?.staleEdges ?? [];
    const cycles = analysis?.cycles ?? [];
    const metricsMap = analysis?.metrics;
    const diagramPath = ctx.diagramPath ?? ctx.contract?.architecture?.diagram ?? "";

    const inboundMap = new Map<string, string[]>();
    const outboundMap = new Map<string, string[]>();
    const allEdges = new Set([...allowedEdges, ...observedEdges]);
    for (const edge of allEdges) {
      const split = edge.indexOf("->");
      if (split < 0) continue;
      const from = edge.slice(0, split);
      const to = edge.slice(split + 2);
      const out = outboundMap.get(from) ?? [];
      if (!out.includes(to)) out.push(to);
      outboundMap.set(from, out);
      const inc = inboundMap.get(to) ?? [];
      if (!inc.includes(from)) inc.push(from);
      inboundMap.set(to, inc);
    }

    const cycleNodes = new Set(cycles.flat());
    const nodes: InspectorNodePayload[] = analysis
      ? [...analysis.graph.nodes.values()].map((node) => {
        const mapped = ctx.contract?.architecture?.node_mappings?.[node.id] ?? node.globs;
        const m = metricsMap?.get(node.id);
        return {
          id: node.id,
          label: node.label || node.id,
          globs: mapped.length > 0 ? mapped : [`src/${node.id.toLowerCase()}/**`],
          ...(node.group ? { group: node.group } : {}),
          fanIn: m?.fanIn ?? (inboundMap.get(node.id)?.length ?? 0),
          fanOut: m?.fanOut ?? (outboundMap.get(node.id)?.length ?? 0),
          coupling: m?.coupling ?? 0,
          inCycle: m?.inCycle ?? cycleNodes.has(node.id),
          inbound: (inboundMap.get(node.id) ?? []).sort(),
          outbound: (outboundMap.get(node.id) ?? []).sort()
        };
      })
      : [];

    const mermaidSrc = analysis && diagramPath && nodes.length > 0
      ? renderArchitectureDriftDiagram(analysis.graph, violations, diagramPath)
      : "";

    const colorTheme = vscode.window.activeColorTheme;
    const isDark = !colorTheme || colorTheme.kind === vscode.ColorThemeKind.Dark || colorTheme.kind === vscode.ColorThemeKind.HighContrast;

    return {
      hasSession,
      hasArchConfig,
      hasForbid,
      contractName: ctx.contract?.name ?? "",
      contractIntent: ctx.contract?.intent ?? "",
      diagramPath,
      mermaidSrc,
      theme: isDark ? "dark" : "default",
      nodes,
      allowedEdges,
      observedEdges,
      staleEdges,
      cycles,
      violations,
      frozenViolations: analysis?.frozenViolations ?? [],
      resolvedDebtCount: analysis?.resolvedDebt?.length ?? 0,
      debtBaselinePath: ctx.contract?.architecture?.debt_baseline ?? ".intent/arch-debt.json"
    };
  }

  private async jumpToLine(repoFile: string, line: number): Promise<void> {
    const ctx = this.getContext();
    if (!ctx.root) return;
    const absPath = path.join(ctx.root, repoFile);
    try {
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(absPath));
      const targetLine = Math.max(0, line - 1);
      const pos = new vscode.Position(targetLine, 0);
      await vscode.window.showTextDocument(doc, {
        selection: new vscode.Range(pos, pos),
        viewColumn: vscode.ViewColumn.One
      });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not open ${repoFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private renderShellHtml(initialState: InspectorStatePayload): string {
    const mermaidUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "media", "mermaid.min.js")
    );
    const nonce = createNonce();
    const cspSource = this.panel.webview.cspSource ?? "";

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
    body {
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      color: var(--fg);
      background-color: var(--bg);
      padding: 20px;
      line-height: 1.5;
    }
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
      <div id="mermaid-offline-notice" class="callout callout-warning hidden">
        Could not render the bundled Mermaid diagram. Showing the raw diagram source below.
      </div>
      <div class="diagram-container">
        <div id="diagramCanvas" style="transform-origin: center top; transition: transform 0.15s ease;">
          <pre class="mermaid" id="mermaidGraph"></pre>
        </div>
      </div>
    </div>

    <div id="tab-dsm" class="panel-section hidden">
      <strong>Dependency Structure Matrix (Rows depend on Columns)</strong>
      <div id="dsmContainer" style="overflow:auto; margin-top:8px;"></div>
    </div>

    <div id="tab-cycles" class="panel-section hidden">
      <strong>Circular Dependency Cycles (Tarjan SCC)</strong>
      <div id="cyclesContainer" style="margin-top:8px;"></div>
    </div>

    <div id="tab-stale" class="panel-section hidden">
      <strong>Stale Diagram Edges (Declared but zero observed imports)</strong>
      <div id="staleContainer" style="margin-top:8px;"></div>
    </div>

    <div id="tab-debt" class="panel-section hidden">
      <strong>Legacy Architecture Debt Ratchet</strong>
      <div id="debtContainer" style="margin-top:8px;"></div>
    </div>

    <div class="panel-section">
      <strong id="violationsHeading">Detected Violations</strong>
      <div id="violationsContainer"></div>
    </div>

    <div class="panel-section">
      <strong id="nodesHeading">Nodes &amp; Coupling Metrics (Click a node for Detail Drawer)</strong>
      <div id="nodesContainer"></div>
      <div id="detailDrawer" class="drawer hidden"></div>
    </div>
  </div>

  <script type="application/json" id="initialInspectorState">${escapeJsonForScript(initialState)}</script>
  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      const persisted = vscode.getState() || {};
      let state = JSON.parse(document.getElementById('initialInspectorState').textContent || '{}');
      let activeTab = persisted.activeTab || 'drift';
      let selectedNodeId = persisted.selectedNodeId || null;
      let currentZoom = typeof persisted.zoom === 'number' ? persisted.zoom : 1.0;

      const saveUi = () => vscode.setState({ activeTab, selectedNodeId, zoom: currentZoom });
      const el = (tag, text, cls) => {
        const node = document.createElement(tag);
        if (text !== undefined && text !== null) node.textContent = String(text);
        if (cls) node.className = cls;
        return node;
      };

      const renderMermaid = async () => {
        const notice = document.getElementById('mermaid-offline-notice');
        const graphEl = document.getElementById('mermaidGraph');
        if (!graphEl || !state.mermaidSrc || !state.mermaidSrc.trim()) return;
        try {
          if (typeof mermaid === 'undefined') {
            notice.classList.remove('hidden');
            graphEl.textContent = state.mermaidSrc;
            return;
          }
          notice.classList.add('hidden');
          graphEl.removeAttribute('data-processed');
          graphEl.textContent = state.mermaidSrc;
          mermaid.initialize({
            startOnLoad: false,
            theme: state.theme || 'dark',
            flowchart: { curve: 'basis', htmlLabels: false }
          });
          await mermaid.run({ nodes: [graphEl] });
        } catch {
          notice.classList.remove('hidden');
          graphEl.textContent = state.mermaidSrc;
        }
      };

      const applyTab = () => {
        document.querySelectorAll('#viewTabs .tab').forEach((btn) => {
          btn.classList.toggle('active', btn.getAttribute('data-tab') === activeTab);
        });
        ['drift', 'dsm', 'cycles', 'stale', 'debt'].forEach((name) => {
          document.getElementById('tab-' + name).classList.toggle('hidden', name !== activeTab);
        });
      };

      const applyZoom = () => {
        const canvas = document.getElementById('diagramCanvas');
        if (canvas) canvas.style.transform = 'scale(' + currentZoom + ')';
      };

      const renderDrawer = () => {
        const drawer = document.getElementById('detailDrawer');
        const node = (state.nodes || []).find((n) => n.id === selectedNodeId);
        if (!node) { drawer.classList.add('hidden'); drawer.replaceChildren(); return; }
        drawer.classList.remove('hidden');
        const title = el('h3', node.label + ' (' + node.id + ')');
        if (node.inCycle) title.appendChild(el('span', 'CYCLE', 'badge badge-cycle'));
        const meta = el('p', 'Fan-In: ' + node.fanIn + ' | Fan-Out: ' + node.fanOut + ' | Coupling: ' + node.coupling + ' | Globs: ' + node.globs.join(', '));
        const inLine = el('p', 'Inbound: ' + (node.inbound.join(', ') || 'none'));
        const outLine = el('p', 'Outbound: ' + (node.outbound.join(', ') || 'none'));
        const actions = el('div', undefined, 'row-actions');
        actions.style.marginTop = '8px';
        const modBtn = el('button', '+ Add to Scope', 'btn btn-primary');
        modBtn.setAttribute('data-scope-node', node.id);
        modBtn.setAttribute('data-scope-mode', 'modify');
        const roBtn = el('button', 'Lock Read-Only', 'btn');
        roBtn.setAttribute('data-scope-node', node.id);
        roBtn.setAttribute('data-scope-mode', 'read_only');
        const closeBtn = el('button', 'Close', 'btn');
        closeBtn.setAttribute('data-close-drawer', '1');
        actions.append(modBtn, roBtn, closeBtn);
        drawer.replaceChildren(title, meta, inLine, outLine, actions);
      };

      const renderDsm = () => {
        const container = document.getElementById('dsmContainer');
        const nodes = state.nodes || [];
        if (!nodes.length) { container.replaceChildren(el('p', 'No nodes available.')); return; }
        const allowed = new Set(state.allowedEdges || []);
        const violated = new Set((state.violations || []).map((v) => v.sourceNode + '->' + v.targetNode));
        const table = el('table');
        const thead = el('thead');
        const hr = el('tr');
        hr.appendChild(el('th', 'From \\ To'));
        nodes.forEach((n) => hr.appendChild(el('th', n.id)));
        thead.appendChild(hr);
        const tbody = el('tbody');
        nodes.forEach((rowNode) => {
          const tr = el('tr');
          tr.appendChild(el('th', rowNode.id));
          nodes.forEach((colNode) => {
            const key = rowNode.id + '->' + colNode.id;
            const td = el('td', '', 'dsm-cell');
            if (rowNode.id === colNode.id) { td.textContent = '·'; td.classList.add('dsm-self'); }
            else if (violated.has(key)) { td.textContent = '✕'; td.classList.add('dsm-violation'); }
            else if (allowed.has(key)) { td.textContent = '✓'; td.classList.add('dsm-allowed'); }
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        container.replaceChildren(table);
      };

      const renderAll = () => {
        const subtitle = document.getElementById('headerSubtitle');
        subtitle.textContent = state.hasSession
          ? ('Contract: ' + state.contractName + ' · Intent: "' + state.contractIntent + '"' + (state.diagramPath ? ' · Policy: ' + state.diagramPath : ''))
          : 'No active contract session.';
        document.getElementById('btnOpenDiagram').classList.toggle('hidden', !state.diagramPath);

        const banner = document.getElementById('statusBanner');
        const content = document.getElementById('workspaceContent');
        if (!state.hasSession) {
          banner.replaceChildren(el('div', 'Start an Intent Contract first to monitor architectural drift.', 'callout callout-warning'));
          content.classList.add('hidden');
          return;
        }
        if (!state.hasArchConfig) {
          banner.replaceChildren(el('div', 'The active contract does not declare architecture.diagram or architecture.layers.', 'callout callout-warning'));
          content.classList.add('hidden');
          return;
        }
        if (!state.hasForbid) {
          banner.replaceChildren(el('div', 'Add "architecture_drift" to forbid in your contract/policy YAML to enforce drift checks.', 'callout callout-warning'));
          content.classList.add('hidden');
          return;
        }
        banner.replaceChildren();
        content.classList.remove('hidden');

        const cards = [
          ['Health', (state.violations || []).length === 0 ? 'Compliant' : ((state.violations || []).length + ' Drift(s)'), (state.violations || []).length === 0 ? 'pass' : 'fail'],
          ['Nodes', String((state.nodes || []).length), ''],
          ['Allowed Edges', String((state.allowedEdges || []).length), ''],
          ['Cycles', String((state.cycles || []).length), (state.cycles || []).length > 0 ? 'fail' : 'pass'],
          ['Stale Edges', String((state.staleEdges || []).length), (state.staleEdges || []).length > 0 ? 'warn' : ''],
          ['Frozen Debt', String((state.frozenViolations || []).length), '']
        ];
        document.getElementById('scorecards').replaceChildren(...cards.map(([t, v, cls]) => {
          const c = el('div', undefined, 'card');
          c.append(el('div', t, 'card-title'), el('div', v, 'card-value ' + cls));
          return c;
        }));

        renderDsm();

        const cyclesEl = document.getElementById('cyclesContainer');
        if (!(state.cycles || []).length) cyclesEl.replaceChildren(el('div', 'No dependency cycles detected.', 'callout callout-success'));
        else cyclesEl.replaceChildren(...state.cycles.map((c) => el('div', c.join(' → ') + ' → ' + c[0], 'callout callout-warning')));

        const staleEl = document.getElementById('staleContainer');
        if (!(state.staleEdges || []).length) staleEl.replaceChildren(el('div', 'No stale diagram edges found.', 'callout callout-success'));
        else staleEl.replaceChildren(...state.staleEdges.map((e) => el('div', e.replace('->', ' → '), 'callout')));

        const debtEl = document.getElementById('debtContainer');
        debtEl.replaceChildren(el('p', 'Baseline file: ' + state.debtBaselinePath + ' | Frozen violations: ' + (state.frozenViolations || []).length + ' | Resolved baseline entries: ' + (state.resolvedDebtCount || 0)));

        const vContainer = document.getElementById('violationsContainer');
        document.getElementById('violationsHeading').textContent = 'Detected Violations (' + (state.violations || []).length + ')';
        if (!(state.violations || []).length) {
          vContainer.replaceChildren(el('div', 'Workspace clean: no active architectural violations.', 'callout callout-success'));
        } else {
          const table = el('table');
          const thead = el('thead');
          const hr = el('tr');
          ['Boundary Breach', 'Source', 'Target', 'Actions'].forEach((h) => hr.appendChild(el('th', h)));
          thead.appendChild(hr);
          const tbody = el('tbody');
          state.violations.forEach((v, idx) => {
            const tr = el('tr');
            const breach = el('td');
            breach.append(el('span', v.sourceNode, 'badge'), document.createTextNode(' → '), el('span', v.targetNode, 'badge'));
            const src = el('td'); src.appendChild(el('code', v.sourceFile + ':' + v.line));
            const tgt = el('td'); tgt.appendChild(el('code', v.targetFile));
            const act = el('td');
            const row = el('div', undefined, 'row-actions');
            const jump = el('button', 'Jump', 'btn');
            jump.setAttribute('data-jump-file', v.sourceFile);
            jump.setAttribute('data-jump-line', String(v.line));
            const freeze = el('button', 'Freeze Debt', 'btn');
            freeze.setAttribute('data-freeze-idx', String(idx));
            const copy = el('button', 'Copy Edge', 'btn');
            copy.setAttribute('data-copy-from', v.sourceNode);
            copy.setAttribute('data-copy-to', v.targetNode);
            const rev = el('button', 'Revert', 'btn btn-danger');
            rev.setAttribute('data-revert-file', v.sourceFile);
            row.append(jump, freeze, copy, rev);
            act.appendChild(row);
            tr.append(breach, src, tgt, act);
            tbody.appendChild(tr);
          });
          table.append(thead, tbody);
          vContainer.replaceChildren(table);
        }

        const nContainer = document.getElementById('nodesContainer');
        const table = el('table');
        const thead = el('thead');
        const hr = el('tr');
        ['Node', 'Globs', 'Fan-In', 'Fan-Out', 'Coupling', 'Actions'].forEach((h) => hr.appendChild(el('th', h)));
        thead.appendChild(hr);
        const tbody = el('tbody');
        (state.nodes || []).forEach((n) => {
          const tr = el('tr');
          const nameCell = el('td');
          const btn = el('button', n.label, 'btn');
          btn.setAttribute('data-select-node', n.id);
          nameCell.appendChild(btn);
          if (n.inCycle) nameCell.appendChild(el('span', 'CYCLE', 'badge badge-cycle'));
          const globCell = el('td'); globCell.appendChild(el('code', n.globs.join(', ')));
          const actions = el('td');
          const row = el('div', undefined, 'row-actions');
          const addBtn = el('button', '+ Scope', 'btn btn-primary');
          addBtn.setAttribute('data-scope-node', n.id);
          addBtn.setAttribute('data-scope-mode', 'modify');
          const roBtn = el('button', 'Read-Only', 'btn');
          roBtn.setAttribute('data-scope-node', n.id);
          roBtn.setAttribute('data-scope-mode', 'read_only');
          row.append(addBtn, roBtn);
          actions.appendChild(row);
          tr.append(nameCell, globCell, el('td', n.fanIn), el('td', n.fanOut), el('td', n.coupling), actions);
          tbody.appendChild(tr);
        });
        table.append(thead, tbody);
        nContainer.replaceChildren(table);

        applyTab();
        applyZoom();
        renderDrawer();
        void renderMermaid();
      };

      document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('button') : null;
        if (!target) return;
        const tab = target.getAttribute('data-tab');
        if (tab) { activeTab = tab; saveUi(); applyTab(); return; }
        const cmd = target.getAttribute('data-cmd');
        if (cmd) { vscode.postMessage({ command: cmd }); return; }
        const sel = target.getAttribute('data-select-node');
        if (sel !== null) { selectedNodeId = sel; saveUi(); renderDrawer(); return; }
        if (target.getAttribute('data-close-drawer')) { selectedNodeId = null; saveUi(); renderDrawer(); return; }
        const jumpFile = target.getAttribute('data-jump-file');
        if (jumpFile !== null) {
          vscode.postMessage({ command: 'jumpToLine', file: jumpFile, line: Number(target.getAttribute('data-jump-line') || '1') });
          return;
        }
        const freezeIdx = target.getAttribute('data-freeze-idx');
        if (freezeIdx !== null) {
          const v = (state.violations || [])[Number(freezeIdx)];
          if (v) vscode.postMessage({ command: 'freezeDebt', violation: v });
          return;
        }
        const copyFrom = target.getAttribute('data-copy-from');
        if (copyFrom !== null) {
          vscode.postMessage({ command: 'copyAllowedEdge', from: copyFrom, to: target.getAttribute('data-copy-to') || '' });
          return;
        }
        const revertFile = target.getAttribute('data-revert-file');
        if (revertFile !== null) { vscode.postMessage({ command: 'revertFile', file: revertFile }); return; }
        const nodeId = target.getAttribute('data-scope-node');
        if (nodeId !== null) {
          vscode.postMessage({ command: 'scopeNode', node: nodeId, mode: target.getAttribute('data-scope-mode') || 'modify' });
          return;
        }
        const zoom = target.getAttribute('data-zoom');
        if (zoom === 'in') { currentZoom = Math.min(2.5, currentZoom + 0.2); saveUi(); applyZoom(); }
        else if (zoom === 'out') { currentZoom = Math.max(0.4, currentZoom - 0.2); saveUi(); applyZoom(); }
        else if (zoom === 'reset') { currentZoom = 1.0; saveUi(); applyZoom(); }
      });

      window.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg) return;
        if (msg.type === 'updateState' && msg.payload) {
          state = msg.payload;
          renderAll();
        } else if (msg.type === 'setTheme' && msg.theme) {
          state.theme = msg.theme;
          void renderMermaid();
        }
      });

      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', renderAll);
      } else {
        renderAll();
      }
    })();
  </script>
</body>
</html>`;
  }
}
