import * as vscode from "vscode";
import { createNonce } from "../webviewSecurity";

/**
 * Shared ThemeColor/accessibility webview utilities using an external stylesheet
 * (`media/webview.css`) so strict CSP drops `style-src 'unsafe-inline'`.
 */
export function buildStrictExternalCsp(webview: vscode.Webview, nonce: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">`;
}

export function sharedStylesheetUri(webview: vscode.Webview, extensionUri: vscode.Uri): vscode.Uri {
  return webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "webview.css"));
}

export function renderSharedWebviewPage(options: {
  webview: vscode.Webview;
  extensionUri: vscode.Uri;
  title: string;
  bodyHtml: string;
  scriptBody: string;
}): string {
  const nonce = createNonce();
  const cssUri = sharedStylesheetUri(options.webview, options.extensionUri);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  ${buildStrictExternalCsp(options.webview, nonce)}
  <link rel="stylesheet" href="${cssUri}" />
  <title>${escapeTitle(options.title)}</title>
</head>
<body class="ic-shell">
  ${options.bodyHtml}
  <script nonce="${nonce}">${options.scriptBody}</script>
</body>
</html>`;
}

function escapeTitle(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
