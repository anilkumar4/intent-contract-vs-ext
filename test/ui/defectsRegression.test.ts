import { describe, expect, it, vi } from "vitest";

vi.mock("vscode", () => {
  class MockCodeAction {
    public command?: unknown;
    constructor(public title: string, public kind?: unknown) {}
  }
  class MockCodeLens {
    constructor(public range: unknown, public command?: { title: string; tooltip?: string; command?: string }) {}
  }
  class MockRange {
    constructor(public startLine: number, public startChar: number, public endLine: number, public endChar: number) {}
  }
  class MockDiagnostic {
    public source?: string;
    public code?: unknown;
    constructor(public range: unknown, public message: string, public severity?: unknown) {}
  }
  class MockEventEmitter {
    public event = vi.fn();
    public fire = vi.fn();
    public dispose = vi.fn();
  }
  const diagnosticCollections: Array<{
    entries: Map<string, MockDiagnostic[]>;
    set: (uri: { fsPath?: string; toString: () => string }, diags: MockDiagnostic[]) => void;
    clear: () => void;
    dispose: () => void;
  }> = [];
  const createdPanels: Array<{
    webview: { html: string; cspSource: string; asWebviewUri: (uri: { fsPath: string }) => string; onDidReceiveMessage: () => void };
    onDidDispose: () => void;
    reveal: () => void;
    dispose: () => void;
  }> = [];

  return {
    CodeActionKind: { QuickFix: 1 },
    CodeAction: MockCodeAction,
    CodeLens: MockCodeLens,
    Range: MockRange,
    Diagnostic: MockDiagnostic,
    DiagnosticSeverity: { Error: 0, Warning: 1 },
    ViewColumn: { One: 1, Beside: 2 },
    Uri: {
      file: (fsPath: string) => ({ scheme: "file", fsPath, toString: () => `file://${fsPath}` }),
      parse: (value: string) => ({ scheme: "file", fsPath: value.replace(/^file:\/\//, ""), toString: () => value }),
      joinPath: (base: { fsPath: string }, ...parts: string[]) => {
        const joined = [base.fsPath, ...parts].join("/");
        return { scheme: "file", fsPath: joined, toString: () => `file://${joined}` };
      }
    },
    languages: {
      createDiagnosticCollection: () => {
        const entries = new Map<string, MockDiagnostic[]>();
        const collection = {
          entries,
          set: (uri: { fsPath?: string; toString: () => string }, diags: MockDiagnostic[]) => {
            entries.set(uri.toString(), diags);
          },
          clear: () => entries.clear(),
          dispose: () => entries.clear()
        };
        diagnosticCollections.push(collection);
        return collection;
      },
      __collections: diagnosticCollections
    },
    window: {
      activeTextEditor: undefined,
      createWebviewPanel: () => {
        const panel = {
          webview: {
            html: "",
            cspSource: "vscode-webview://local",
            asWebviewUri: (uri: { fsPath: string }) => `vscode-webview://local${uri.fsPath}`,
            onDidReceiveMessage: vi.fn()
          },
          onDidDispose: vi.fn(),
          reveal: vi.fn(),
          dispose: vi.fn()
        };
        createdPanels.push(panel);
        return panel;
      },
      __panels: createdPanels
    },
    workspace: {
      getConfiguration: () => ({
        get: (_key: string, defaultValue: unknown) => defaultValue
      })
    },
    EventEmitter: MockEventEmitter
  };
});

import { IntentContractCodeActionProvider } from "../../src/ui/quickFix";
import { IntentContractCodeLensProvider } from "../../src/ui/codeLens";
import { FindingDiagnostics } from "../../src/ui/diagnostics";
import { ArchitectureInspectorPanel } from "../../src/ui/architectureInspector";
import { readSession, writeSession, type ContractSession } from "../../src/state/session";
import { matchesPatterns } from "../../src/detectors/scope";
import * as vscode from "vscode";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

describe("Defects Regression Suite (D1, D8, D11, D16)", () => {
  it("D1: QuickFix provider matches diagnostics with source 'Intent Contract'", () => {
    const provider = new IntentContractCodeActionProvider({
      getRoot: () => "/workspace",
      getFindings: () => [
        {
          id: "finding-1",
          detector: "scope",
          severity: "warning",
          file: "README.md",
          message: "File is outside permitted scope",
          evidence: "diff"
        }
      ]
    });

    const doc = {
      uri: vscode.Uri.file("/workspace/README.md")
    } as vscode.TextDocument;

    const diag = new vscode.Diagnostic(
      new vscode.Range(0, 0, 0, Number.MAX_SAFE_INTEGER),
      "File is outside permitted scope",
      vscode.DiagnosticSeverity.Warning
    );
    diag.source = "Intent Contract";

    const actions = provider.provideCodeActions(doc, new vscode.Range(0, 0, 0, Number.MAX_SAFE_INTEGER), {
      diagnostics: [diag],
      only: undefined,
      triggerKind: 1
    });

    expect(actions.length).toBeGreaterThan(0);
    expect(actions[0].title).toContain("Add \"README.md\" to allowed scope");
  });

  it("D8: matchesPatterns supports negative exclusions to permit wildcard overrides", () => {
    const readOnlyWildcard = ["src/shared/**"];
    expect(matchesPatterns("src/shared/money.ts", readOnlyWildcard)).toBe(true);

    const withExclusion = ["src/shared/**", "!src/shared/money.ts"];
    expect(matchesPatterns("src/shared/money.ts", withExclusion)).toBe(false);
    expect(matchesPatterns("src/shared/other.ts", withExclusion)).toBe(true);
  });

  it("D11: CodeLens provider filters out waived findings when displaying active warnings", () => {
    const provider = new IntentContractCodeLensProvider(() => ({
      root: "/workspace",
      session: {
        activeContract: ".intent/test.yaml",
        baselineTreeHash: "abc",
        headSha: null,
        startedAt: new Date().toISOString()
      } as ContractSession,
      contract: {
        name: "test",
        intent: "test",
        scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
        forbid: [],
        allow_exceptions: true
      },
      findings: [
        {
          id: "waived-finding-1",
          detector: "scope",
          severity: "warning",
          file: "README.md",
          message: "Out of scope",
          evidence: "diff"
        }
      ],
      waivers: new Map([
        ["waived-finding-1", {
          id: "waived-finding-1",
          reason: "Approved doc update",
          timestamp: new Date().toISOString()
        }]
      ])
    }));

    const doc = {
      uri: vscode.Uri.file("/workspace/README.md")
    } as vscode.TextDocument;

    const lenses = provider.provideCodeLenses(doc);
    // Since finding is waived, no warning lens should appear
    const warningLens = lenses.find((l) => l.command?.title.includes("warning"));
    expect(warningLens).toBeUndefined();
  });

  it("D16: Session state write is atomic and corrupt state throws clear diagnostic error", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "intent-session-d16-"));
    try {
      const session: ContractSession = {
        activeContract: ".intent/test.yaml",
        baselineTreeHash: "abc123456",
        headSha: "head123",
        startedAt: new Date().toISOString(),
        baselineRef: "refs/intent-contract/baselines/test"
      };

      await writeSession(tmpDir, session);
      const readBack = await readSession(tmpDir);
      expect(readBack).toBeDefined();
      expect(readBack?.activeContract).toBe(".intent/test.yaml");

      // Corrupt the file with trailing junk (simulating non-atomic overwrite)
      const sessionFile = path.join(tmpDir, ".intent", ".state.json");
      await fs.appendFile(sessionFile, " trailing invalid junk\n");

      await expect(readSession(tmpDir)).rejects.toThrow("Session state corrupt (.intent/.state.json)");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("D18: Activity bar icon SVG is a monochromatic theme-aware vector using currentColor", async () => {
    const svgPath = path.resolve(__dirname, "../../media/activitybar.svg");
    const svgContent = await fs.readFile(svgPath, "utf8");

    // Must use currentColor so VS Code's theme tinting works without grey blob artifacts
    expect(svgContent).toContain("currentColor");
    // Must not have multi-color gradients or hardcoded color fills that get flattened to grey blobs
    expect(svgContent).not.toContain("linearGradient");
    expect(svgContent).not.toContain("#8B5CF6");
    expect(svgContent).not.toContain("#1E1B4B");
  });

  it("D19 & D12: Visual Builder overwrite prompt passes only Overwrite without duplicate Cancel", async () => {
    const builderSource = await fs.readFile(
      path.resolve(__dirname, "../../src/ui/visualBuilder/panel.ts"),
      "utf8"
    );

    // D19: showWarningMessage should specify { modal: true } and "Overwrite", without an extra "Cancel"
    const overwriteMatch = builderSource.match(/showWarningMessage\(\s*`Contract template[\s\S]*?\)/);
    expect(overwriteMatch).not.toBeNull();
    const callText = overwriteMatch![0];
    expect(callText).toContain('"Overwrite"');
    expect(callText).not.toContain('"Cancel"');

    // D12 remaining: safely aborts if modal dialog throws or is unavailable
    expect(builderSource).toContain("safely abort rather than overwriting");
  });

  it("Symbol QuickFix extracts symbol name from symbol_scope finding message when cursor is inside body", () => {
    const provider = new IntentContractCodeActionProvider({
      getRoot: () => "/workspace",
      getFindings: () => [
        {
          id: "sym-1",
          detector: "symbol_scope",
          rule: "symbol_not_allowed",
          severity: "error",
          file: "src/orders.js",
          line: 15,
          message: 'Changed symbol "calculateTax" is not listed in scope.modify_symbols',
          evidence: "return Math.round(order.subtotalCents * 0.09);"
        }
      ]
    });

    const doc = {
      uri: vscode.Uri.file("/workspace/src/orders.js"),
      getWordRangeAtPosition: () => new vscode.Range(14, 2, 14, 8),
      getText: () => "return"
    } as unknown as vscode.TextDocument;

    const diag = new vscode.Diagnostic(
      new vscode.Range(14, 0, 14, Number.MAX_SAFE_INTEGER),
      'Changed symbol "calculateTax" is not listed in scope.modify_symbols. Evidence: return Math.round(order.subtotalCents * 0.09);',
      vscode.DiagnosticSeverity.Error
    );
    diag.source = "Intent Contract";

    const actions = provider.provideCodeActions(doc, new vscode.Range(14, 0, 14, Number.MAX_SAFE_INTEGER), {
      diagnostics: [diag],
      only: undefined,
      triggerKind: 1
    });

    const symbolAction = actions.find((a) => a.title.includes("calculateTax"));
    expect(symbolAction).toBeDefined();
    expect(symbolAction?.command).toMatchObject({
      command: "intentContract.addSymbolToScope",
      arguments: ["calculateTax"]
    });
  });

  it("QuickFix diagnostic marks the entire line so Ctrl+. works at any column", () => {
    const diagnostics = new FindingDiagnostics();
    diagnostics.update("/workspace", [
      {
        id: "finding-line",
        detector: "scope",
        severity: "error",
        file: "src/orders.ts",
        line: 12,
        message: "File is outside permitted scope",
        evidence: "diff"
      }
    ]);

    const collections = (vscode.languages as unknown as {
      __collections: Array<{ entries: Map<string, Array<{ range: { startLine: number; startChar: number; endLine: number; endChar: number } }>> }>;
    }).__collections;
    const latest = collections[collections.length - 1];
    const [fileDiags] = Array.from(latest.entries.values());
    expect(fileDiags).toHaveLength(1);
    expect(fileDiags[0].range).toMatchObject({
      startLine: 11,
      startChar: 0,
      endLine: 11,
      endChar: Number.MAX_SAFE_INTEGER
    });
    diagnostics.dispose();
  });

  it("D21: Architecture Inspector bundles Mermaid locally and invokes mermaid.run() without CDN", async () => {
    ArchitectureInspectorPanel.currentPanel = undefined;
    const panel = await ArchitectureInspectorPanel.createOrShow(
      vscode.Uri.file("/ext") as vscode.Uri,
      () => ({
        root: "/workspace",
        session: {
          activeContract: ".intent/arch.yaml",
          baselineTreeHash: "abc",
          headSha: null,
          startedAt: new Date().toISOString()
        } as ContractSession,
        contract: {
          name: "arch",
          intent: "arch",
          scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
          architecture: { diagram: "docs/system.mmd", node_mappings: {}, default_policy: "deny_unlisted_edges" },
          forbid: ["architecture_drift"],
          allow_exceptions: true
        },
        diagramPath: "docs/system.mmd",
        analysis: {
          graph: {
            nodes: new Map([["Billing", { id: "Billing", label: "Billing", globs: ["src/billing/**"] }]]),
            allowedEdges: new Set<`${string}->${string}`>()
          },
          violations: [],
          findings: []
        }
      }),
      async () => {},
      async () => {}
    );

    const panels = (vscode.window as unknown as { __panels: Array<{ webview: { html: string } }> }).__panels;
    const html = panels[panels.length - 1].webview.html;
    expect(html).not.toContain("cdn.jsdelivr.net");
    expect(html).toContain("vscode-webview://local/ext/media/mermaid.min.js");
    expect(html).toContain("startOnLoad: false");
    expect(html).toContain("mermaid.run(");
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("script-src 'nonce-");
    expect(html).not.toMatch(/\bonclick=/i);
    panel.dispose();
  });

  it("PR4: Architecture Inspector escapes malicious node labels and mermaid source against XSS", async () => {
    ArchitectureInspectorPanel.currentPanel = undefined;
    const evilLabel = `Billing</script><img src=x onerror="alert(1)">`;
    const panel = await ArchitectureInspectorPanel.createOrShow(
      vscode.Uri.file("/ext") as vscode.Uri,
      () => ({
        root: "/workspace",
        session: {
          activeContract: ".intent/arch.yaml",
          baselineTreeHash: "abc",
          headSha: null,
          startedAt: new Date().toISOString()
        } as ContractSession,
        contract: {
          name: "arch",
          intent: "arch",
          scope: { modify: ["src/**"], read_only: [], modify_symbols: [] },
          architecture: { diagram: "docs/system.mmd", node_mappings: {}, default_policy: "deny_unlisted_edges" },
          forbid: ["architecture_drift"],
          allow_exceptions: true
        },
        diagramPath: "docs/system.mmd",
        analysis: {
          graph: {
            nodes: new Map([["Billing", { id: "Billing", label: evilLabel, globs: ["src/billing/**"] }]]),
            allowedEdges: new Set<`${string}->${string}`>()
          },
          violations: [],
          findings: []
        }
      }),
      async () => {},
      async () => {}
    );

    const panels = (vscode.window as unknown as { __panels: Array<{ webview: { html: string } }> }).__panels;
    const html = panels[panels.length - 1].webview.html;
    expect(html).not.toContain('<img src=x onerror=');
    expect(html).not.toContain('</script><img');
    expect(html).not.toMatch(/\bonclick=/i);
    panel.dispose();
  });
});
