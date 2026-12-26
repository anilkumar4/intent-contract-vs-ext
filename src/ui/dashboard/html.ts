import { buildStrictExternalCsp } from "../webview/shared";
import { createNonce, escapeJsonForScript } from "../webviewSecurity";
import { DASHBOARD_CLIENT_SCRIPT } from "./clientScript";
import type { DashboardStatePayload } from "./payload";

export function renderDashboardShellHtml(
  cspSource: string,
  cssUri: string,
  initialState: DashboardStatePayload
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
  <title>Intent Contract: Mission Control</title>
</head>
<body class="ic-shell">
  <main role="main" aria-label="Intent Contract Mission Control">
    <header class="ic-header">
      <div>
        <h1>Intent Contract Mission Control</h1>
        <p id="headerSubtitle"></p>
      </div>
      <div id="statusBadge" role="status" aria-live="polite"></div>
    </header>

    <nav class="ic-actions mb-12" id="toolbar" aria-label="Contract actions"></nav>
    <section class="sparkline-box" id="sparklineBox" aria-label="Session findings trend">
      <div>
        <div class="card-title">Session Findings Trend</div>
        <div class="card-hint" id="trendLabel"></div>
      </div>
      <div id="sparklineSvgHost"></div>
    </section>
    <section class="grid-scorecards" id="scorecards" aria-label="Health scorecards"></section>
    <section aria-labelledby="findingsHeading">
      <h2 class="section-title" id="findingsHeading">Active Violations</h2>
      <div id="findingsContainer"></div>
    </section>
    <section aria-labelledby="qaHeading">
      <h2 class="section-title" id="qaHeading">QA Integrity Panel</h2>
      <div id="qaContainer"></div>
    </section>
    <section aria-labelledby="matrixHeading">
      <h2 class="section-title" id="matrixHeading">Contract Coverage Matrix</h2>
      <div id="matrixContainer"></div>
    </section>
  </main>

  <script type="application/json" id="initialDashboardState">${escapeJsonForScript(initialState)}</script>
  <script nonce="${nonce}">${DASHBOARD_CLIENT_SCRIPT}</script>
</body>
</html>`;
}
