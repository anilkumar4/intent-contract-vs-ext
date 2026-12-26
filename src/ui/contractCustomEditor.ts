import * as vscode from "vscode";
import YAML from "yaml";
import { FORBID_RULES } from "../contract/schema";
import { renderSharedWebviewPage } from "./webview/shared";

interface DesignerPayload {
  name?: string;
  intent?: string;
  tier?: string;
  extends?: string[];
  modify?: string[];
  max_modify?: string[];
  read_only?: string[];
  ignore?: string[];
  forbid?: string[];
  require_tests_for_changes?: boolean;
  allow_exceptions?: boolean;
}

/**
 * Bidirectional CustomTextEditorProvider for `.intent/*.yaml` / `.yml` files.
 * Synchronizes visual form fields with the underlying TextDocument via `yaml.parseDocument()`
 * so user comments and key ordering are preserved on every edit.
 */
export class ContractCustomEditorProvider implements vscode.CustomTextEditorProvider {
  public static readonly viewType = "intentContract.yamlDesigner";

  constructor(private readonly extensionUri: vscode.Uri) {}

  public async resolveCustomTextEditor(
    document: vscode.TextDocument,
    webviewPanel: vscode.WebviewPanel
  ): Promise<void> {
    webviewPanel.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri]
    };
    webviewPanel.webview.html = this.buildHtml(webviewPanel.webview);

    let applyingFromWebview = false;

    const pushState = (): void => {
      const payload = parseDocumentToPayload(document.getText());
      void webviewPanel.webview.postMessage({ type: "state", payload });
    };

    const docSub = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document.uri.toString() !== document.uri.toString() || applyingFromWebview) return;
      pushState();
    });

    const msgSub = webviewPanel.webview.onDidReceiveMessage(async (msg: { type: string; payload?: DesignerPayload }) => {
      if (msg.type === "ready") {
        pushState();
        return;
      }
      if (msg.type !== "apply" || !msg.payload) return;
      applyingFromWebview = true;
      try {
        const nextText = applyPayloadToYamlPreservingComments(document.getText(), msg.payload);
        const edit = new vscode.WorkspaceEdit();
        const fullRange = new vscode.Range(
          document.positionAt(0),
          document.positionAt(document.getText().length)
        );
        edit.replace(document.uri, fullRange, nextText);
        await vscode.workspace.applyEdit(edit);
      } finally {
        applyingFromWebview = false;
      }
    });

    webviewPanel.onDidDispose(() => {
      docSub.dispose();
      msgSub.dispose();
    });

    pushState();
  }

  private buildHtml(webview: vscode.Webview): string {
    const checkboxes = FORBID_RULES.map(
      (rule) => `<label><input type="checkbox" data-forbid="${rule}" /> ${rule}</label>`
    ).join(" ");
    const bodyHtml = `
      <h2>Intent Contract Designer</h2>
      <p class="ic-sr-live" role="status" aria-live="polite" id="status">Synced with YAML document (comments preserved).</p>
      <div class="ic-card">
        <div class="ic-field"><label for="name">Name</label><input id="name" type="text" /></div>
        <div class="ic-field"><label for="tier">Tier</label>
          <select id="tier"><option value="">task (default)</option><option value="policy">policy (Tier 1)</option><option value="qa">qa (Tier 2)</option><option value="task">task (Tier 3)</option></select>
        </div>
        <div class="ic-field"><label for="intent">Intent</label><input id="intent" type="text" /></div>
        <div class="ic-field"><label for="extends">Extends (one relative YAML path per line)</label><textarea id="extends" rows="2"></textarea></div>
      </div>
      <div class="ic-card">
        <div class="ic-field"><label for="modify">scope.modify (one glob per line)</label><textarea id="modify" rows="3"></textarea></div>
        <div class="ic-field"><label for="max_modify">scope.max_modify (optional upstream ceiling)</label><textarea id="max_modify" rows="2"></textarea></div>
        <div class="ic-field"><label for="read_only">scope.read_only (one glob per line)</label><textarea id="read_only" rows="3"></textarea></div>
        <div class="ic-field"><label for="ignore">ignore (one glob per line)</label><textarea id="ignore" rows="2"></textarea></div>
      </div>
      <div class="ic-card">
        <div class="ic-field"><label>forbid rules</label><div id="forbidBox">${checkboxes}</div></div>
        <label><input id="require_tests" type="checkbox" /> require_tests_for_changes</label>
        <label><input id="allow_exceptions" type="checkbox" /> allow_exceptions</label>
      </div>
      <button class="ic-btn" id="applyBtn" type="button">Apply Changes to YAML</button>
    `;
    const scriptBody = `
      (function () {
        const vscode = acquireVsCodeApi();
        const el = (id) => document.getElementById(id);
        const lines = (id) => el(id).value.split(/\\r?\\n/).map((s) => s.trim()).filter(Boolean);
        const writeLines = (id, arr) => { el(id).value = Array.isArray(arr) ? arr.join('\\n') : ''; };
        function applyState(p) {
          el('name').value = p.name || '';
          el('tier').value = p.tier || '';
          el('intent').value = p.intent || '';
          writeLines('extends', p.extends);
          writeLines('modify', p.modify);
          writeLines('max_modify', p.max_modify);
          writeLines('read_only', p.read_only);
          writeLines('ignore', p.ignore);
          const fset = new Set(p.forbid || []);
          document.querySelectorAll('input[data-forbid]').forEach((cb) => {
            cb.checked = fset.has(cb.getAttribute('data-forbid'));
          });
          el('require_tests').checked = Boolean(p.require_tests_for_changes);
          el('allow_exceptions').checked = Boolean(p.allow_exceptions);
          vscode.setState(p);
        }
        el('applyBtn').addEventListener('click', () => {
          const forbid = [];
          document.querySelectorAll('input[data-forbid]').forEach((cb) => {
            if (cb.checked) forbid.push(cb.getAttribute('data-forbid'));
          });
          vscode.postMessage({
            type: 'apply',
            payload: {
              name: el('name').value.trim(),
              tier: el('tier').value || undefined,
              intent: el('intent').value.trim() || undefined,
              extends: lines('extends'),
              modify: lines('modify'),
              max_modify: lines('max_modify'),
              read_only: lines('read_only'),
              ignore: lines('ignore'),
              forbid,
              require_tests_for_changes: el('require_tests').checked,
              allow_exceptions: el('allow_exceptions').checked
            }
          });
          el('status').textContent = 'Applied to YAML document (comments preserved).';
        });
        window.addEventListener('message', (e) => {
          if (e.data && e.data.type === 'state' && e.data.payload) applyState(e.data.payload);
        });
        const cached = vscode.getState();
        if (cached) applyState(cached);
        vscode.postMessage({ type: 'ready' });
      })();
    `;
    return renderSharedWebviewPage({
      webview,
      extensionUri: this.extensionUri,
      title: "Intent Contract Designer",
      bodyHtml,
      scriptBody
    });
  }
}

export function parseDocumentToPayload(source: string): DesignerPayload {
  try {
    const doc = YAML.parseDocument(source);
    const val = (doc.toJS() ?? {}) as Record<string, unknown>;
    const scope = (val.scope && typeof val.scope === "object" ? val.scope : {}) as Record<string, unknown>;
    return {
      name: typeof val.name === "string" ? val.name : "",
      intent: typeof val.intent === "string" ? val.intent : "",
      tier: typeof val.tier === "string" ? val.tier : "",
      extends: Array.isArray(val.extends) ? val.extends.map(String) : [],
      modify: Array.isArray(scope.modify) ? scope.modify.map(String) : [],
      max_modify: Array.isArray(scope.max_modify) ? scope.max_modify.map(String) : [],
      read_only: Array.isArray(scope.read_only) ? scope.read_only.map(String) : [],
      ignore: Array.isArray(val.ignore) ? val.ignore.map(String) : [],
      forbid: Array.isArray(val.forbid) ? val.forbid.map(String) : [],
      require_tests_for_changes: Boolean(val.require_tests_for_changes),
      allow_exceptions: Boolean(val.allow_exceptions)
    };
  } catch {
    return {};
  }
}

export function applyPayloadToYamlPreservingComments(source: string, payload: DesignerPayload): string {
  const doc = YAML.parseDocument(source);
  if (payload.name) doc.set("name", payload.name);
  if (payload.tier) doc.set("tier", payload.tier);
  else doc.delete("tier");
  if (payload.intent) doc.set("intent", payload.intent);
  if (payload.extends?.length) doc.set("extends", payload.extends);
  else doc.delete("extends");
  if (payload.modify?.length) doc.setIn(["scope", "modify"], payload.modify);
  if (payload.max_modify?.length) doc.setIn(["scope", "max_modify"], payload.max_modify);
  else doc.deleteIn(["scope", "max_modify"]);
  doc.setIn(["scope", "read_only"], payload.read_only ?? []);
  if (payload.ignore?.length) doc.set("ignore", payload.ignore);
  else doc.delete("ignore");
  doc.set("forbid", payload.forbid ?? []);
  if (payload.require_tests_for_changes) doc.set("require_tests_for_changes", true);
  else doc.delete("require_tests_for_changes");
  doc.set("allow_exceptions", Boolean(payload.allow_exceptions));
  return doc.toString();
}
