export const INSPECTOR_CLIENT_SCRIPT = `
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
          const isActive = btn.getAttribute('data-tab') === activeTab;
          btn.classList.toggle('active', isActive);
          btn.setAttribute('aria-selected', String(isActive));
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
        const actions = el('div', undefined, 'row-actions mt-8');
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
        hr.appendChild(el('th', 'From \\\\ To'));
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
        document.getElementById('headerSubtitle').textContent = state.hasSession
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

        document.getElementById('debtContainer').replaceChildren(
          el('p', 'Baseline file: ' + state.debtBaselinePath + ' | Frozen violations: ' + (state.frozenViolations || []).length + ' | Resolved baseline entries: ' + (state.resolvedDebtCount || 0))
        );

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

      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', renderAll);
      else renderAll();
    })();
`;
