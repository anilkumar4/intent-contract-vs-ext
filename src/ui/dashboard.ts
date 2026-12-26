import * as vscode from "vscode";
import path from "node:path";
import type { Finding, FileChange } from "../detectors/types";
import type { Contract } from "../contract/schema";
import type { ContractSession } from "../state/session";
import { filterActiveFindings, type CodeownersInput, type Waiver } from "../state/waivers";
import { computeQaIntegritySummary, type QaIntegritySummary } from "../qa/qaMetrics";
import { buildContractCoverageMatrix, checkRequirementTraceability, type ContractCoverageRow } from "../qa/traceability";
import type { ArchitectureAnalysis } from "../detectors/architectureDrift";
import { buildCspMeta, createNonce, escapeJsonForScript } from "./webviewSecurity";

export interface DashboardContext {
  root: string | undefined;
  session: ContractSession | undefined;
  contract: Contract | undefined;
  findings: Finding[];
  changes: FileChange[];
  waivers: Map<string, Waiver>;
  codeowners?: CodeownersInput;
  architectureAnalysis?: ArchitectureAnalysis;
}

interface DashboardStatePayload {
  isActive: boolean;
  contractName: string;
  contractIntent: string;
  startedTime: string;
  errorCount: number;
  warningCount: number;
  scopeCount: number;
  testCount: number;
  testHint: string;
  depCount: number;
  archCount: number;
  archHint: string;
  changeCount: number;
  revertableCount: number;
  trend: number[];
  qaSummary: QaIntegritySummary;
  coverageMatrix: ContractCoverageRow[];
  activeFindings: Array<{
    id: string;
    severity: string;
    file: string;
    line?: number;
    detector: string;
    rule?: string;
    message: string;
    remediation: string;
  }>;
}

export class MissionControlDashboardPanel {
  public static currentPanel: MissionControlDashboardPanel | undefined;
  private readonly panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];
  private getContext: () => DashboardContext;
  private onRecheck: () => Promise<void>;
  private onRevertOutOfScope: () => Promise<void>;
  private onStopContract: () => Promise<void>;
  private initialized = false;
  private trendHistory: number[] = [];

  public static async createOrShow(
    extensionUri: vscode.Uri,
    getContext: () => DashboardContext,
    onRecheck: () => Promise<void>,
    onRevertOutOfScope: () => Promise<void>,
    onStopContract: () => Promise<void>
  ): Promise<MissionControlDashboardPanel> {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (MissionControlDashboardPanel.currentPanel) {
      MissionControlDashboardPanel.currentPanel.panel.reveal(column);
      await MissionControlDashboardPanel.currentPanel.refresh();
      return MissionControlDashboardPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "intentContractDashboard",
      "Intent Contract: Mission Control",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );

    MissionControlDashboardPanel.currentPanel = new MissionControlDashboardPanel(
      panel,
      getContext,
      onRecheck,
      onRevertOutOfScope,
      onStopContract
    );
    await MissionControlDashboardPanel.currentPanel.refresh();
    return MissionControlDashboardPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    getContext: () => DashboardContext,
    onRecheck: () => Promise<void>,
    onRevertOutOfScope: () => Promise<void>,
    onStopContract: () => Promise<void>
  ) {
    this.panel = panel;
    this.getContext = getContext;
    this.onRecheck = onRecheck;
    this.onRevertOutOfScope = onRevertOutOfScope;
    this.onStopContract = onStopContract;

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      async (message: { command: string; file?: string; line?: number }) => {
        switch (message.command) {
          case "recheck":
            await this.onRecheck();
            await this.refresh();
            break;
          case "revertOutOfScope":
            await this.onRevertOutOfScope();
            await this.refresh();
            break;
          case "stopContract":
            await this.onStopContract();
            await this.refresh();
            break;
          case "copyAgentPrompt":
            await this.copyCorrectivePrompt();
            break;
          case "jumpToFile": {
            const ctx = this.getContext();
            if (ctx.root && message.file) {
              const uri = vscode.Uri.file(path.join(ctx.root, ...message.file.split("/")));
              try {
                const doc = await vscode.workspace.openTextDocument(uri);
                const line = Math.max(0, (message.line ?? 1) - 1);
                const pos = new vscode.Position(line, 0);
                await vscode.window.showTextDocument(doc, {
                  selection: new vscode.Range(pos, pos),
                  viewColumn: vscode.ViewColumn.One
                });
              } catch (error) {
                void vscode.window.showErrorMessage(`Could not open ${message.file}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
            break;
          }
          case "openVisualBuilder":
            void vscode.commands.executeCommand("intentContract.visualBuilder");
            break;
          case "openGuide":
            void vscode.commands.executeCommand("intentContract.openGuide");
            break;
          case "waiveFinding": {
            const target = this.getContext().findings.find((f) => f.file === message.file && (message.line === undefined || (f.line ?? 1) === message.line));
            void vscode.commands.executeCommand("intentContract.waiveFinding", target ?? { file: message.file, line: message.line });
            break;
          }
          case "openFindingDiff": {
            const target = this.getContext().findings.find((f) => f.file === message.file && (message.line === undefined || (f.line ?? 1) === message.line));
            void vscode.commands.executeCommand("intentContract.openDiff", target ?? { file: message.file, line: message.line });
            break;
          }
          case "revertFindingFile": {
            const target = this.getContext().findings.find((f) => f.file === message.file);
            void vscode.commands.executeCommand("intentContract.revertFile", target ?? { file: message.file });
            break;
          }
          case "openWalkthrough":
            void vscode.commands.executeCommand("intentContract.openWalkthrough");
            break;
          case "exportReport":
            void vscode.commands.executeCommand("intentContract.exportReport");
            break;
          case "configureAgents":
            void vscode.commands.executeCommand("intentContract.configureAgents");
            break;
          case "copyPrSummary":
            void vscode.commands.executeCommand("intentContract.copyPrSummary");
            break;
          case "reportIssue":
            void vscode.commands.executeCommand("intentContract.reportIssue");
            break;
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
    MissionControlDashboardPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const item = this.disposables.pop();
      if (item) item.dispose();
    }
  }

  private buildPayload(ctx: DashboardContext): DashboardStatePayload {
    const isActive = Boolean(ctx.session && ctx.contract);
    const activeFindings = filterActiveFindings(ctx.findings, ctx.waivers, Date.now(), ctx.contract, ctx.codeowners);
    const errorCount = activeFindings.filter((f) => f.severity === "error").length;
    const warningCount = activeFindings.filter((f) => f.severity === "warning").length;

    if (isActive) {
      this.trendHistory.push(activeFindings.length);
      if (this.trendHistory.length > 20) this.trendHistory = this.trendHistory.slice(-20);
    }

    const scopeFindings = activeFindings.filter((f) => f.detector === "scope" || f.detector === "symbol_scope");
    const revertableScopeFiles = new Set(
      activeFindings
        .filter((f) => f.detector === "scope" && (f.rule === "outside_modify" || f.rule === "read_only"))
        .map((f) => f.file)
    );
    const testFindings = activeFindings.filter((f) => f.detector === "test_weakening" || f.detector === "tautological_tests" || f.detector === "test_impact");
    const depFindings = activeFindings.filter((f) => f.detector === "dependencies");
    const archFindings = activeFindings.filter((f) => f.detector === "architecture_drift");
    const testSources = ctx.changes
      .filter((c) => c.status !== "D" && c.afterContent)
      .map((c) => ({ file: (c.newFile ?? c.file).replace(/\\/g, "/"), content: c.afterContent! }));
    const traceDetails = ctx.contract?.requirements?.length
      ? checkRequirementTraceability(ctx.contract.requirements, testSources).details
      : [];
    const coverageMatrix = buildContractCoverageMatrix({
      changes: ctx.changes,
      findings: ctx.findings,
      waivers: ctx.waivers,
      requirements: ctx.contract?.requirements,
      traceDetails,
      architectureAnalysis: ctx.architectureAnalysis
    });

    return {
      isActive,
      contractName: ctx.contract?.name ?? "",
      contractIntent: ctx.contract?.intent ?? "",
      startedTime: ctx.session?.startedAt ? new Date(ctx.session.startedAt).toLocaleTimeString() : "N/A",
      errorCount,
      warningCount,
      scopeCount: scopeFindings.length,
      testCount: testFindings.length,
      testHint: formatTestFidelityHint(testFindings),
      depCount: depFindings.length,
      archCount: archFindings.length,
      archHint: ctx.contract?.architecture ? (ctx.contract.architecture.diagram ?? "Layered policy") : "Diagram policy disabled",
      changeCount: ctx.changes.length,
      revertableCount: revertableScopeFiles.size,
      trend: [...this.trendHistory],
      qaSummary: computeQaIntegritySummary(ctx.changes, activeFindings),
      coverageMatrix,
      activeFindings: activeFindings.map((f) => ({
        id: f.id,
        severity: f.severity,
        file: f.file,
        ...(f.line ? { line: f.line } : {}),
        detector: f.detector,
        ...(f.rule ? { rule: f.rule } : {}),
        message: f.message,
        remediation: f.remediation ?? "Review contract scope rules"
      }))
    };
  }

  private async copyCorrectivePrompt(): Promise<void> {
    const ctx = this.getContext();
    if (!ctx.session || !ctx.contract) {
      void vscode.window.showWarningMessage("No active contract session.");
      return;
    }
    const activeFindings = filterActiveFindings(ctx.findings, ctx.waivers, Date.now(), ctx.contract, ctx.codeowners);
    if (activeFindings.length === 0) {
      void vscode.window.showInformationMessage("Workspace is 100% compliant! No corrective prompt needed.");
      return;
    }

    const lines = [
      `CORRECTIVE INSTRUCTIONS FOR AI AGENT:`,
      `The task "${ctx.contract.intent}" produced ${activeFindings.length} Intent Contract violation(s) that must be fixed:`,
      ""
    ];

    for (const finding of activeFindings) {
      lines.push(`- [${finding.severity.toUpperCase()}] ${finding.file}${finding.line ? `:${finding.line}` : ""}`);
      lines.push(`  Rule: [${finding.detector}/${finding.rule ?? "violation"}] ${finding.message}`);
      if (finding.remediation) {
        lines.push(`  Remediation: ${finding.remediation}`);
      }
    }

    lines.push(
      "",
      "Contract Constraints:",
      `- Allowed modify paths: ${ctx.contract.scope.modify.join(", ")}`,
      `- Read-only protected paths: ${ctx.contract.scope.read_only.join(", ") || "none"}`,
      `- Allowed symbols: ${ctx.contract.scope.modify_symbols?.join(", ") || "all within modify paths"}`,
      "",
      "Please adjust your changes to resolve these violations immediately."
    );

    await vscode.env.clipboard.writeText(lines.join("\n"));
    void vscode.window.showInformationMessage("Corrective prompt copied to clipboard! Paste it into your AI assistant.");
  }

  private renderShellHtml(initialState: DashboardStatePayload): string {
    const nonce = createNonce();
    const cspSource = this.panel.webview.cspSource ?? "";

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  ${buildCspMeta(cspSource, nonce)}
  <title>Intent Contract: Mission Control</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-editor-foreground);
      --card-bg: var(--vscode-editorWidget-background, #252526);
      --border: var(--vscode-editorWidget-border, #3c3c3c);
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, #3a3d41);
      --btn-sec-fg: var(--vscode-button-secondaryForeground, #ffffff);
      --success: #4caf50;
      --danger: #f44336;
    }
    body { font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto); background: var(--bg); color: var(--fg); margin: 0; padding: 24px; line-height: 1.5; }
    .header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 1px solid var(--border); padding-bottom: 16px; margin-bottom: 20px; gap: 12px; flex-wrap: wrap; }
    .title-area h1 { margin: 0 0 6px 0; font-size: 21px; }
    .title-area p { margin: 0; color: var(--vscode-descriptionForeground); font-size: 13px; }
    .badge { display: inline-block; padding: 4px 10px; border-radius: 12px; font-size: 12px; font-weight: 600; }
    .badge-success { background: rgba(76, 175, 80, 0.2); color: var(--success); border: 1px solid var(--success); }
    .badge-danger { background: rgba(244, 67, 54, 0.2); color: var(--danger); border: 1px solid var(--danger); }
    .badge-muted { background: var(--card-bg); color: var(--vscode-descriptionForeground); border: 1px solid var(--border); }
    .toolbar { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
    .btn { padding: 7px 14px; font-size: 12px; font-weight: 500; border-radius: 4px; border: none; cursor: pointer; }
    .btn-primary { background: var(--btn-bg); color: var(--btn-fg); }
    .btn-primary:hover { background: var(--btn-hover); }
    .btn-secondary { background: var(--btn-sec-bg); color: var(--btn-sec-fg); }
    .btn-danger { background: rgba(244, 67, 54, 0.25); color: #ff6b6b; border: 1px solid var(--danger); }
    .grid-scorecards { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .card { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 14px; }
    .card-title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; color: var(--vscode-descriptionForeground); margin-bottom: 6px; }
    .card-value { font-size: 19px; font-weight: 700; }
    .card-hint { font-size: 11px; margin-top: 4px; color: var(--vscode-descriptionForeground); }
    .section-title { font-size: 15px; font-weight: 600; margin: 18px 0 10px 0; }
    .findings-table { width: 100%; border-collapse: collapse; font-size: 12px; }
    .findings-table th, .findings-table td { padding: 8px 10px; text-align: left; border-bottom: 1px solid var(--border); }
    .findings-table tbody tr { cursor: pointer; }
    .findings-table tbody tr:hover { background: rgba(255,255,255,0.04); }
    .empty-state { padding: 28px; text-align: center; color: var(--vscode-descriptionForeground); background: var(--card-bg); border: 1px dashed var(--border); border-radius: 8px; }
    .hidden { display: none !important; }
    .sparkline-box { background: var(--card-bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px 16px; margin-bottom: 18px; display: flex; justify-content: space-between; align-items: center; gap: 12px; }
  </style>
</head>
<body>
  <div class="header">
    <div class="title-area">
      <h1>Intent Contract Mission Control</h1>
      <p id="headerSubtitle"></p>
    </div>
    <div id="statusBadge"></div>
  </div>

  <div class="toolbar" id="toolbar"></div>
  <div class="sparkline-box" id="sparklineBox">
    <div>
      <div class="card-title">Session Findings Trend</div>
      <div class="card-hint" id="trendLabel"></div>
    </div>
    <div id="sparklineSvgHost"></div>
  </div>
  <div class="grid-scorecards" id="scorecards"></div>
  <div class="section-title" id="findingsHeading">Active Violations</div>
  <div id="findingsContainer"></div>
  <div class="section-title" id="qaHeading">QA Integrity Panel</div>
  <div id="qaContainer"></div>
  <div class="section-title" id="matrixHeading">Contract Coverage Matrix</div>
  <div id="matrixContainer"></div>

  <script type="application/json" id="initialDashboardState">${escapeJsonForScript(initialState)}</script>
  <script nonce="${nonce}">
    (function () {
      const vscode = acquireVsCodeApi();
      let state = JSON.parse(document.getElementById('initialDashboardState').textContent || '{}');
      const el = (tag, text, cls) => {
        const node = document.createElement(tag);
        if (text !== undefined && text !== null) node.textContent = String(text);
        if (cls) node.className = cls;
        return node;
      };

      const renderSparkline = (values) => {
        const host = document.getElementById('sparklineSvgHost');
        const label = document.getElementById('trendLabel');
        if (!values || values.length === 0) {
          label.textContent = 'Run checks during an active session to track finding delta.';
          host.replaceChildren();
          return;
        }
        label.textContent = 'Last ' + values.length + ' check(s) · Latest: ' + values[values.length - 1] + ' finding(s)';
        const w = 180, h = 36, pad = 3;
        const max = Math.max(1, ...values);
        const step = values.length > 1 ? (w - pad * 2) / (values.length - 1) : 0;
        const pts = values.map((v, i) => (pad + i * step).toFixed(1) + ',' + (h - pad - (v / max) * (h - pad * 2)).toFixed(1)).join(' ');
        const svgNS = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(svgNS, 'svg');
        svg.setAttribute('width', String(w));
        svg.setAttribute('height', String(h));
        const poly = document.createElementNS(svgNS, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', values[values.length - 1] === 0 ? '#4caf50' : '#f44336');
        poly.setAttribute('stroke-width', '2');
        poly.setAttribute('points', pts);
        svg.appendChild(poly);
        host.replaceChildren(svg);
      };

      const renderAll = () => {
        document.getElementById('headerSubtitle').textContent = state.isActive
          ? ('Active: ' + state.contractName + ' — "' + state.contractIntent + '" · Started at ' + state.startedTime)
          : 'No contract active. Start or build a contract to begin.';

        const badgeHost = document.getElementById('statusBadge');
        const badge = state.isActive
          ? ((state.errorCount === 0 && state.warningCount === 0)
            ? el('span', '● Compliant (0 violations)', 'badge badge-success')
            : el('span', '● ' + state.errorCount + ' error(s), ' + state.warningCount + ' warning(s)', 'badge badge-danger'))
          : el('span', '● No Active Contract', 'badge badge-muted');
        badgeHost.replaceChildren(badge);

        const buttons = [];
        const addBtn = (text, cmd, cls) => {
          const b = el('button', text, 'btn ' + cls);
          b.setAttribute('data-command', cmd);
          buttons.push(b);
        };
        addBtn('Re-check Now', 'recheck', 'btn-primary');
        if (state.isActive) {
          addBtn('Copy Prompt for Agent', 'copyAgentPrompt', 'btn-secondary');
          addBtn('Copy PR Summary', 'copyPrSummary', 'btn-secondary');
          addBtn('Export Compliance Report', 'exportReport', 'btn-secondary');
          if (state.revertableCount > 0) addBtn('Revert Out-of-Scope Files (' + state.revertableCount + ')', 'revertOutOfScope', 'btn-secondary');
          addBtn('Stop Session', 'stopContract', 'btn-danger');
        } else {
          addBtn('Open Visual Contract Builder', 'openVisualBuilder', 'btn-primary');
        }
        addBtn('Configure Agents & Hooks', 'configureAgents', 'btn-secondary');
        addBtn('Walkthrough', 'openWalkthrough', 'btn-secondary');
        addBtn('Guide', 'openGuide', 'btn-secondary');
        addBtn('Report Issue', 'reportIssue', 'btn-secondary');
        document.getElementById('toolbar').replaceChildren(...buttons);

        renderSparkline(state.trend || []);

        const cards = [
          ['Scope Adherence', state.scopeCount === 0 ? '100%' : (state.scopeCount + ' Drift'), state.scopeCount === 0 ? 'var(--success)' : 'var(--danger)', state.isActive ? (state.changeCount + ' modified file(s) evaluated') : 'Session inactive'],
          ['Test Fidelity', state.testCount === 0 ? 'Solid' : (state.testCount + ' Weakened'), state.testCount === 0 ? 'var(--success)' : 'var(--danger)', state.testHint],
          ['Dependencies', state.depCount === 0 ? 'Clean' : (state.depCount + ' Unapproved'), state.depCount === 0 ? 'var(--success)' : 'var(--danger)', state.depCount === 0 ? 'Lockfiles & manifests intact' : 'Policy findings detected'],
          ['Architecture', state.archCount === 0 ? '0 Drift' : (state.archCount + ' Violations'), state.archCount === 0 ? 'var(--success)' : 'var(--danger)', state.archHint]
        ];
        document.getElementById('scorecards').replaceChildren(...cards.map(([t, v, color, hint]) => {
          const c = el('div', undefined, 'card');
          const val = el('div', v, 'card-value');
          val.style.color = color;
          c.append(el('div', t, 'card-title'), val, el('div', hint, 'card-hint'));
          return c;
        }));

        const list = state.activeFindings || [];
        document.getElementById('findingsHeading').textContent = 'Active Violations (' + list.length + ')';
        const container = document.getElementById('findingsContainer');
        if (!list.length) {
          container.replaceChildren(el('div', state.isActive ? 'All changes are fully compliant with the active Intent Contract!' : 'Start an Intent Contract session to monitor your workspace in real-time.', 'empty-state'));
        } else {
          const table = el('table', undefined, 'findings-table');
          const thead = el('thead');
          const hr = el('tr');
          ['Severity', 'File', 'Detector', 'Message', 'Actions'].forEach((h) => hr.appendChild(el('th', h)));
          thead.appendChild(hr);
          const tbody = el('tbody');
          list.forEach((f) => {
            const tr = el('tr');
            tr.setAttribute('data-jump-file', f.file);
            tr.setAttribute('data-jump-line', String(f.line || 1));
            const sev = el('td');
            sev.appendChild(el('span', f.severity.toUpperCase(), 'badge ' + (f.severity === 'error' ? 'badge-danger' : 'badge-muted')));
            const fileCell = el('td', f.file + (f.line ? ':' + f.line : ''));
            const actionsCell = el('td');
            const makeAction = (label, cmd) => {
              const b = el('button', label, 'btn btn-secondary');
              b.type = 'button';
              b.style.padding = '2px 6px';
              b.style.marginRight = '4px';
              b.style.fontSize = '11px';
              b.addEventListener('click', (ev) => {
                ev.stopPropagation();
                vscode.postMessage({ command: cmd, file: f.file, line: f.line || 1 });
              });
              return b;
            };
            const isSnapshot = f.rule === 'snapshot_modified' || f.rule === 'snapshot_deleted' || f.rule === 'inline_snapshot_changed';
            if (isSnapshot) {
              actionsCell.append(makeAction('Review Diff', 'openFindingDiff'), makeAction('Approve', 'waiveFinding'), makeAction('Revert', 'revertFindingFile'));
            } else {
              actionsCell.append(makeAction('Diff', 'openFindingDiff'), makeAction('Waive', 'waiveFinding'), makeAction('Revert', 'revertFindingFile'));
            }
            tr.append(sev, fileCell, el('td', f.detector), el('td', f.message), actionsCell);
            tbody.appendChild(tr);
          });
          table.append(thead, tbody);
          container.replaceChildren(table);
          vscode.setState({ trend: state.trend || [], savedAt: Date.now() });
        }

        const qa = state.qaSummary || { files: [], untestedProductionFiles: [] };
        const qaContainer = document.getElementById('qaContainer');
        const qaNodes = [];
        if ((qa.files || []).length > 0) {
          const qt = el('table', undefined, 'findings-table');
          const qth = el('thead');
          const qhr = el('tr');
          ['Test File', 'Assertion Δ', 'Matchers', 'Snapshots', 'Mocks +', 'Skips +'].forEach((h) => qhr.appendChild(el('th', h)));
          qth.appendChild(qhr);
          const qtb = el('tbody');
          qa.files.forEach((row) => {
            const tr = el('tr');
            const deltaText = (row.assertionDelta > 0 ? '+' : '') + String(row.assertionDelta);
            tr.append(el('td', row.file), el('td', deltaText), el('td', row.matchersChanged), el('td', row.snapshotsChanged), el('td', row.mocksAdded), el('td', row.skipsAdded));
            qtb.appendChild(tr);
          });
          qt.append(qth, qtb);
          qaNodes.push(qt);
        }
        if ((qa.untestedProductionFiles || []).length > 0) {
          qaNodes.push(el('div', 'Impacted untested production file(s): ' + qa.untestedProductionFiles.join(', '), 'card-hint'));
        }
        if (qaNodes.length === 0) {
          qaNodes.push(el('div', 'No test file changes or untested production deltas detected.', 'empty-state'));
        }
        qaContainer.replaceChildren(...qaNodes);

        const matrix = state.coverageMatrix || [];
        const matrixContainer = document.getElementById('matrixContainer');
        if (!matrix.length) {
          matrixContainer.replaceChildren(el('div', 'No modified files in the current session to map yet.', 'empty-state'));
        } else {
          const mt = el('table', undefined, 'findings-table');
          const mth = el('thead');
          const mhr = el('tr');
          ['File', 'Requirements', 'Tests', 'Waived', 'Arch Node'].forEach((h) => mhr.appendChild(el('th', h)));
          mth.appendChild(mhr);
          const mtb = el('tbody');
          matrix.forEach((row) => {
            const tr = el('tr');
            tr.append(
              el('td', row.file),
              el('td', (row.requirements || []).join(', ') || '—'),
              el('td', (row.tests || []).join(', ') || '—'),
              el('td', row.waived ? 'Yes' : 'No'),
              el('td', row.archNode || '—')
            );
            mtb.appendChild(tr);
          });
          mt.append(mth, mtb);
          matrixContainer.replaceChildren(mt);
        }
      };

      document.addEventListener('click', (event) => {
        const btn = event.target instanceof Element ? event.target.closest('button[data-command]') : null;
        if (btn) {
          vscode.postMessage({ command: btn.getAttribute('data-command') });
          return;
        }
        const row = event.target instanceof Element ? event.target.closest('tr[data-jump-file]') : null;
        if (row) {
          vscode.postMessage({
            command: 'jumpToFile',
            file: row.getAttribute('data-jump-file'),
            line: Number(row.getAttribute('data-jump-line') || '1')
          });
        }
      });

      window.addEventListener('message', (event) => {
        const msg = event.data;
        if (msg && msg.type === 'updateState' && msg.payload) {
          state = msg.payload;
          renderAll();
        }
      });

      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', renderAll);
      else renderAll();
    })();
  </script>
</body>
</html>`;
  }
}

export function formatTestFidelityHint(findings: Finding[]): string {
  if (findings.length === 0) {
    return "No assertion losses or downgrades";
  }
  const rules = new Set(findings.map((f) => f.rule));
  const categories: string[] = [];

  if (rules.has("matcher_downgrade") || rules.has("assertion_negation_flip")) categories.push("weakened matchers");
  if (rules.has("net_assertion_loss")) categories.push("deleted assertions");
  if (rules.has("test_skipped") || rules.has("disabled_test") || rules.has("test_runner_exclusion")) categories.push("skipped tests");
  if (rules.has("net_test_block_loss") || rules.has("deleted_test_file")) categories.push("deleted test blocks");
  if (rules.has("numeric_tolerance_widened")) categories.push("widened tolerances");
  if (rules.has("trivial_assertion") || rules.has("empty_test_block")) categories.push("trivial/empty tests");
  if (rules.has("snapshot_deleted") || rules.has("snapshot_modified") || rules.has("inline_snapshot_changed")) categories.push("modified snapshots");

  if (categories.length > 0) {
    const primary = categories.slice(0, 2).join(", ");
    return `Detected ${primary}${categories.length > 2 ? ", etc." : ""}`;
  }
  return "Weakened assertions or skipped tests";
}
