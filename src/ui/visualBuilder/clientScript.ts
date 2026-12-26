export const VISUAL_BUILDER_CLIENT_SCRIPT = `
    const archDriftCheckbox = document.getElementById('forbidArchDrift');
    const diagramGroup = document.getElementById('diagramGroup');
    const diagramSelect = document.getElementById('diagram');
    const formNotice = document.getElementById('formNotice');

    function showNotice(msg, isError) {
      formNotice.textContent = msg;
      formNotice.style.display = 'block';
      formNotice.className = isError ? 'notice-box notice-error' : 'notice-box';
    }

    function renderPresetGallery() {
      const gallery = document.getElementById('presetGallery');
      gallery.replaceChildren();
      for (const preset of presetsData) {
        const card = document.createElement('button');
        card.type = 'button';
        card.className = 'preset-card';
        const title = document.createElement('strong');
        title.textContent = preset.title;
        const desc = document.createElement('span');
        desc.textContent = preset.description;
        card.append(title, desc);
        card.addEventListener('click', () => applyPreset(preset));
        gallery.appendChild(card);
      }
    }

    function applyPreset(preset) {
      document.getElementById('name').value = preset.id;
      document.getElementById('intent').value = preset.title;
      document.getElementById('modify').value = preset.scope.modify.join('\\n');
      document.getElementById('readOnly').value = preset.scope.read_only.join('\\n');
      document.getElementById('symbols').value = (preset.scope.modify_symbols || []).join(', ');
      const forbid = new Set(preset.forbid || []);
      document.getElementById('forbidTestWeakening').checked = forbid.has('test_weakening');
      document.getElementById('forbidNewDeps').checked = forbid.has('new_dependencies');
      document.getElementById('forbidHighRisk').checked = forbid.has('high_risk_files');
      archDriftCheckbox.checked = forbid.has('architecture_drift');
      document.getElementById('forbidApiBreaking').checked = forbid.has('api_breaking_changes');
      document.getElementById('forbidMigrations').checked = forbid.has('destructive_migrations');
      diagramGroup.style.display = archDriftCheckbox.checked ? 'block' : 'none';
      showNotice('Applied preset "' + preset.title + '". Adjust paths as needed.', false);
    }

    renderPresetGallery();

    document.getElementById('btnAutoScope').addEventListener('click', () => {
      vscode.postMessage({ command: 'autoScope' });
    });

    document.getElementById('btnPreviewImpact').addEventListener('click', () => {
      const modifyLines = document.getElementById('modify').value.split('\\n').map(l => l.trim()).filter(Boolean);
      const readOnlyLines = document.getElementById('readOnly').value.split('\\n').map(l => l.trim()).filter(Boolean);
      vscode.postMessage({ command: 'previewImpact', proposedScope: { modify: modifyLines, read_only: readOnlyLines } });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'autoScopeResult') {
        const paths = msg.paths || [];
        if (paths.length === 0) {
          showNotice('No modified files or open workspace tabs detected for auto-scope.', false);
          return;
        }
        const textarea = document.getElementById('modify');
        const current = textarea.value.split('\\n').map(l => l.trim()).filter(Boolean);
        textarea.value = [...new Set([...current, ...paths])].join('\\n');
        showNotice('Added ' + paths.length + ' suggested path(s) from Git diff & open tabs.', false);
      } else if (msg.type === 'impactResult') {
        const box = document.getElementById('impactPreviewBox');
        const p = msg.preview || { flippedToError: [], flippedToWarning: [], flippedToCompliant: [] };
        box.style.display = 'block';
        box.replaceChildren();
        const header = document.createElement('div');
        header.style.fontWeight = '600';
        header.textContent = 'Impact Preview (' + (msg.modifiedCount || 0) + ' modified file(s) evaluated):';
        box.appendChild(header);
        const addList = (label, items, cls) => {
          const row = document.createElement('div');
          row.className = cls;
          row.textContent = label + ': ' + (items.length ? items.join(', ') : 'none');
          box.appendChild(row);
        };
        addList('→ Compliant', p.flippedToCompliant, 'impact-ok');
        addList('→ Warning (outside modify)', p.flippedToWarning, 'impact-warn');
        addList('→ Error (read-only)', p.flippedToError, 'impact-err');
      }
    });

    if (diagramSelect) {
      diagramSelect.addEventListener('change', () => renderSelectedDiagramNodes());
    }
    document.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target.closest('button') : null;
      if (!target) return;
      const sym = target.getAttribute('data-add-symbol');
      if (sym !== null) { addSymbol(sym); return; }
      const mod = target.getAttribute('data-add-modify');
      if (mod !== null) { addModifyPath(mod); return; }
      const submitCmd = target.getAttribute('data-submit-command');
      if (submitCmd) { submitContract(submitCmd); }
    });

    archDriftCheckbox.addEventListener('change', () => {
      diagramGroup.style.display = archDriftCheckbox.checked ? 'block' : 'none';
      if (archDriftCheckbox.checked) renderSelectedDiagramNodes();
    });

    function renderSelectedDiagramNodes() {
      const select = document.getElementById('diagram');
      const container = document.getElementById('diagramNodesContainer');
      const section = document.getElementById('diagramNodesSection');
      const diagram = diagramsData.find(d => d.path === select.value);

      if (!diagram || !diagram.nodes || diagram.nodes.length === 0) {
        section.style.display = 'none';
        container.replaceChildren();
        return;
      }

      section.style.display = 'block';
      container.replaceChildren();
      for (const n of diagram.nodes) {
        const card = document.createElement('div');
        card.className = 'node-card';
        const title = document.createElement('div');
        title.className = 'node-card-title';
        title.textContent = 'Node: ' + (n.label || n.id);
        const pathsDiv = document.createElement('div');
        pathsDiv.className = 'node-card-paths';
        pathsDiv.textContent = (n.paths || []).join(', ');
        const actions = document.createElement('div');
        actions.className = 'node-card-actions';

        const modBtn = document.createElement('button');
        modBtn.type = 'button';
        modBtn.className = 'badge-btn';
        modBtn.textContent = '+ Modify';
        modBtn.addEventListener('click', () => addNodePaths(n.paths || [], 'modify'));

        const roBtn = document.createElement('button');
        roBtn.type = 'button';
        roBtn.className = 'badge-btn';
        roBtn.textContent = '🔒 Read-Only';
        roBtn.addEventListener('click', () => addNodePaths(n.paths || [], 'readOnly'));

        actions.append(modBtn, roBtn);
        card.append(title, pathsDiv, actions);
        container.appendChild(card);
      }
    }

    function addNodePaths(paths, targetId) {
      const textarea = document.getElementById(targetId);
      const lines = textarea.value.split('\\n').map(l => l.trim()).filter(Boolean);
      for (const p of paths) {
        if (!lines.includes(p)) lines.push(p);
      }
      textarea.value = lines.join('\\n');
    }

    function addModifyPath(path) {
      const textarea = document.getElementById('modify');
      const lines = textarea.value.split('\\n').map(l => l.trim()).filter(Boolean);
      if (!lines.includes(path)) {
        lines.push(path);
        textarea.value = lines.join('\\n');
      }
    }

    function addSymbol(sym) {
      const input = document.getElementById('symbols');
      const current = input.value.split(',').map(s => s.trim()).filter(Boolean);
      if (!current.includes(sym)) {
        current.push(sym);
        input.value = current.join(', ');
      }
    }

    function buildContractData() {
      const name = document.getElementById('name').value.trim();
      const intent = document.getElementById('intent').value.trim();
      if (!name || !intent) {
        showNotice('Please fill in both Contract Name and Task Intent.', true);
        return null;
      }
      const modifyLines = document.getElementById('modify').value.split('\\n').map(l => l.trim()).filter(Boolean);
      if (modifyLines.length === 0) {
        showNotice('At least one modify path must be specified.', true);
        return null;
      }
      const readOnlyLines = document.getElementById('readOnly').value.split('\\n').map(l => l.trim()).filter(Boolean);
      const symbolList = document.getElementById('symbols').value.split(',').map(s => s.trim()).filter(Boolean);

      const forbid = [];
      if (document.getElementById('forbidTestWeakening').checked) forbid.push('test_weakening');
      if (document.getElementById('forbidNewDeps').checked) forbid.push('new_dependencies');
      if (document.getElementById('forbidHighRisk').checked) forbid.push('high_risk_files');
      if (archDriftCheckbox.checked) forbid.push('architecture_drift');
      if (document.getElementById('forbidApiBreaking').checked) forbid.push('api_breaking_changes');
      if (document.getElementById('forbidMigrations').checked) forbid.push('destructive_migrations');

      const payload = {
        name,
        intent,
        scope: { modify: modifyLines, read_only: readOnlyLines, modify_symbols: symbolList },
        forbid,
        allow_exceptions: document.getElementById('allowExceptions').checked
      };

      if (archDriftCheckbox.checked) {
        const diagramPath = document.getElementById('diagram').value;
        if (!diagramPath) {
          showNotice('Please select an architecture diagram or uncheck Enforce Architecture Boundaries.', true);
          return null;
        }
        const diagram = diagramsData.find(d => d.path === diagramPath);
        const nodeMappings = {};
        if (diagram && diagram.nodes && diagram.nodes.length > 0) {
          for (const n of diagram.nodes) nodeMappings[n.id] = n.paths;
        } else {
          nodeMappings['App'] = modifyLines;
        }
        payload.architecture = { diagram: diagramPath, node_mappings: nodeMappings, default_policy: 'deny_unlisted_edges' };
      }
      return payload;
    }

    function submitContract(command) {
      const payload = buildContractData();
      if (!payload) return;
      vscode.postMessage({ command, payload });
    }
`;
