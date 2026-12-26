import path from "node:path";
import * as vscode from "vscode";
import { FORBID_RULES, HIGH_RISK_PACKS } from "../contract/schema";

const KEY_DOCS: Record<string, string> = {
  schema_version: "Contract schema version (`1` for standalone task contract, `2` for 3-tier policy documents).",
  tier: "Policy tier: `policy` (Tier 1 architect), `qa` (Tier 2 tester/QA), or `task` (Tier 3 developer).",
  extends: "Local relative policy YAML files to extend monotonically (verified against `.intent/policy.lock.json` when present).",
  name: "Unique identifier for this contract or policy.",
  intent: "Human-readable goal describing the intended change (required for `task` tier).",
  scope: "Defines `modify`, optional upstream `max_modify`, `read_only`, `modify_symbols`, and `read_only_symbols`.",
  architecture: "Enforces `layered`, `diagram`, or `hybrid` architecture boundaries, cycles, `public_api_only`, and `max_fan_out`.",
  dependencies: "Controls `forbid_all_changes`, `allowlist`, or `policy` dependency/license/lifecycle-script rules.",
  high_risk: "Configures high-risk `packs`, `include`, `exclude`, and opt-in offline `secrets` scanning.",
  exceptions: "Configures waiver eligibility, ticket regex, path-aware `CODEOWNERS`, TTL caps, and break-glass overrides.",
  forbid: `Active violation detectors: ${FORBID_RULES.join(", ")}.`,
  ignore: "Glob patterns to ignore (cannot bypass upstream protected rules under multi-tier policies).",
  severity_overrides: "Per-rule or per-detector severity overrides (`error` or `warning`).",
  require_tests_for_changes: "Flags production source edits that lack matching test updates.",
  allow_exceptions: "Controls whether waivers can suppress findings (`false` forbids all waivers)."
};

const CONTRACT_GLOB = "**/.intent/*.{yaml,yml}";

/**
 * Provides native VS Code Hover, Completion, Go-to-Definition, and live glob match-count CodeLens
 * for `.intent/*.yaml` / `.yml` files without requiring external LSP binaries.
 */
export function registerContractYamlIntelligence(context: vscode.ExtensionContext): void {
  const selector: vscode.DocumentSelector = { language: "yaml", pattern: CONTRACT_GLOB };

  context.subscriptions.push(
    vscode.languages.registerHoverProvider(selector, {
      provideHover(document, position) {
        const wordRange = document.getWordRangeAtPosition(position, /[a-z_]+/);
        if (!wordRange) return undefined;
        const word = document.getText(wordRange);
        const doc = KEY_DOCS[word];
        if (!doc) return undefined;
        return new vscode.Hover(new vscode.MarkdownString(`**Intent Contract \`${word}\`**\n\n${doc}`), wordRange);
      }
    }),
    vscode.languages.registerCompletionItemProvider(selector, {
      provideCompletionItems(document, position) {
        const linePrefix = document.lineAt(position).text.slice(0, position.character);
        if (/^\s*-\s*$/.test(linePrefix)) {
          const items: vscode.CompletionItem[] = [];
          for (const rule of FORBID_RULES) {
            items.push(new vscode.CompletionItem(rule, vscode.CompletionItemKind.EnumMember));
          }
          for (const pack of HIGH_RISK_PACKS) {
            items.push(new vscode.CompletionItem(pack, vscode.CompletionItemKind.EnumMember));
          }
          return items;
        }
        if (/^\s*tier:\s*$/.test(linePrefix)) {
          return ["policy", "qa", "task"].map((t) => new vscode.CompletionItem(t, vscode.CompletionItemKind.EnumMember));
        }
        if (/^[a-z_]*$/.test(linePrefix.trim())) {
          return Object.entries(KEY_DOCS).map(([key, desc]) => {
            const item = new vscode.CompletionItem(key, vscode.CompletionItemKind.Property);
            item.documentation = new vscode.MarkdownString(desc);
            item.insertText = `${key}: `;
            return item;
          });
        }
        return undefined;
      }
    }),
    vscode.languages.registerDefinitionProvider(selector, {
      async provideDefinition(document, position) {
        const lineText = document.lineAt(position).text;
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        if (!folder) return undefined;
        const targetMatch = /(?:diagram|debt_baseline):\s*["']?([^"'#\s]+)["']?|^\s*-\s*["']?([^"'#\s]+\.ya?ml)["']?/.exec(lineText);
        const rawTarget = (targetMatch?.[1] ?? targetMatch?.[2])?.split("#", 1)[0];
        if (!rawTarget) return undefined;
        const baseDir = rawTarget.endsWith(".yaml") || rawTarget.endsWith(".yml")
          ? path.dirname(document.uri.fsPath)
          : folder.uri.fsPath;
        const resolved = path.resolve(baseDir, rawTarget);
        const rel = path.relative(folder.uri.fsPath, resolved);
        if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
        const targetUri = vscode.Uri.file(resolved);
        return new vscode.Location(targetUri, new vscode.Position(0, 0));
      }
    }),
    vscode.languages.registerCodeLensProvider(selector, {
      async provideCodeLenses(document) {
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        if (!folder) return [];
        const lenses: vscode.CodeLens[] = [];
        let inScopeGlobList = false;
        const lines = document.getText().split(/\r?\n/);
        for (let i = 0; i < lines.length && lenses.length < 16; i += 1) {
          const line = lines[i];
          if (/^\s*(?:modify|max_modify|read_only):\s*$/.test(line)) {
            inScopeGlobList = true;
            continue;
          }
          if (/^\s*[A-Za-z_][\w-]*:/.test(line)) {
            inScopeGlobList = false;
            continue;
          }
          if (!inScopeGlobList) continue;
          const m = /^\s*-\s*["']?([^"'#]+?)["']?\s*$/.exec(line);
          const glob = m?.[1]?.trim();
          if (!glob || glob.startsWith("!")) continue;
          try {
            const pattern = new vscode.RelativePattern(folder, glob);
            const matches = await vscode.workspace.findFiles(pattern, "**/node_modules/**", 501);
            const countLabel = matches.length > 500 ? "500+" : String(matches.length);
            const range = new vscode.Range(i, 0, i, line.length);
            lenses.push(new vscode.CodeLens(range, {
              title: `matches ${countLabel} file(s)`,
              command: ""
            }));
          } catch {
            continue;
          }
        }
        return lenses;
      }
    })
  );
}
