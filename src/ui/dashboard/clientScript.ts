export const DASHBOARD_CLIENT_SCRIPT = `
    (function () {
      const vscode = acquireVsCodeApi();
      const persisted = (typeof vscode.getState === 'function' ? vscode.getState() : null) || {};
      let state = JSON.parse(document.getElementById('initialDashboardState').textContent || '{}');
      if ((!state.trend || state.trend.length === 0) && Array.isArray(persisted.trend) && persisted.trend.length > 0) {
        state.trend = persisted.trend;
      }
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
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', 'Findings trend sparkline');
        const poly = document.createElementNS(svgNS, 'polyline');
        poly.setAttribute('class', 'sparkline-line ' + (values[values.length - 1] === 0 ? 'sparkline-ok' : 'sparkline-fail'));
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
            ? el('span', 'Compliant (0 violations)', 'badge badge-success')
            : el('span', state.errorCount + ' error(s), ' + state.warningCount + ' warning(s)', 'badge badge-danger'))
          : el('span', 'No Active Contract', 'badge badge-muted');
        badgeHost.replaceChildren(badge);

        const buttons = [];
        const addBtn = (text, cmd, cls) => {
          const b = el('button', text, 'btn ' + cls);
          b.type = 'button';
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
          ['Scope Adherence', state.scopeCount === 0 ? '100%' : (state.scopeCount + ' Drift'), state.scopeCount === 0 ? 'pass' : 'fail', state.isActive ? (state.changeCount + ' modified file(s) evaluated') : 'Session inactive'],
          ['Test Fidelity', state.testCount === 0 ? 'Solid' : (state.testCount + ' Weakened'), state.testCount === 0 ? 'pass' : 'fail', state.testHint],
          ['Dependencies', state.depCount === 0 ? 'Clean' : (state.depCount + ' Unapproved'), state.depCount === 0 ? 'pass' : 'fail', state.depCount === 0 ? 'Lockfiles & manifests intact' : 'Policy findings detected'],
          ['Architecture', state.archCount === 0 ? '0 Drift' : (state.archCount + ' Violations'), state.archCount === 0 ? 'pass' : 'fail', state.archHint]
        ];
        document.getElementById('scorecards').replaceChildren(...cards.map(([t, v, cls, hint]) => {
          const c = el('div', undefined, 'card');
          c.append(el('div', t, 'card-title'), el('div', v, 'card-value ' + cls), el('div', hint, 'card-hint'));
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
            const actionsCell = el('td');
            const actionsWrap = el('div', undefined, 'row-actions');
            const makeAction = (label, cmd) => {
              const b = el('button', label, 'btn btn-secondary btn-sm');
              b.type = 'button';
              b.setAttribute('aria-label', label + ' ' + f.file);
              b.addEventListener('click', (ev) => {
                ev.stopPropagation();
                vscode.postMessage({ command: cmd, file: f.file, line: f.line || 1 });
              });
              return b;
            };
            const isSnapshot = f.rule === 'snapshot_modified' || f.rule === 'snapshot_deleted' || f.rule === 'inline_snapshot_changed';
            if (isSnapshot) actionsWrap.append(makeAction('Review Diff', 'openFindingDiff'), makeAction('Approve', 'waiveFinding'), makeAction('Revert', 'revertFindingFile'));
            else actionsWrap.append(makeAction('Diff', 'openFindingDiff'), makeAction('Waive', 'waiveFinding'), makeAction('Revert', 'revertFindingFile'));
            actionsCell.appendChild(actionsWrap);
            tr.append(sev, el('td', f.file + (f.line ? ':' + f.line : '')), el('td', f.detector), el('td', f.message), actionsCell);
            tbody.appendChild(tr);
          });
          table.append(thead, tbody);
          container.replaceChildren(table);
        }
        if (typeof vscode.setState === 'function') {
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
          qaNodes.push(el('div', 'Impacted untested production file(s): ' + qa.untestedProductionFiles.join(', '), 'card-hint mt-8'));
        }
        if (qaNodes.length === 0) qaNodes.push(el('div', 'No test file changes or untested production deltas detected.', 'empty-state'));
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
        if (btn) { vscode.postMessage({ command: btn.getAttribute('data-command') }); return; }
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
`;
