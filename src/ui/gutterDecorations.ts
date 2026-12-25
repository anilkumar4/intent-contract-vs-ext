import * as vscode from "vscode";
import path from "node:path";
import type { FileChange, Finding } from "../detectors/types";

export interface GutterDecorationState {
  root: string | undefined;
  findings: Finding[];
  changes: FileChange[];
}

export class IntentGutterDecorator implements vscode.Disposable {
  private readonly errorType = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor("editorError.foreground"),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    borderColor: new vscode.ThemeColor("editorError.foreground"),
    backgroundColor: "rgba(244, 67, 54, 0.06)"
  });

  private readonly warningType = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    overviewRulerColor: new vscode.ThemeColor("editorWarning.foreground"),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    borderWidth: "0 0 0 3px",
    borderStyle: "solid",
    borderColor: new vscode.ThemeColor("editorWarning.foreground"),
    backgroundColor: "rgba(255, 152, 0, 0.06)"
  });

  private readonly modifiedHunkType = vscode.window.createTextEditorDecorationType({
    overviewRulerColor: new vscode.ThemeColor("editorGutter.modifiedBackground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    borderWidth: "0 0 0 2px",
    borderStyle: "solid",
    borderColor: new vscode.ThemeColor("editorGutter.modifiedBackground")
  });

  private state: GutterDecorationState = { root: undefined, findings: [], changes: [] };

  public update(state: GutterDecorationState): void {
    this.state = state;
    this.applyAllVisible();
  }

  public applyToEditor(editor: vscode.TextEditor | undefined): void {
    if (!editor || editor.document.uri.scheme !== "file") return;
    const { root, findings, changes } = this.state;
    if (!root) {
      editor.setDecorations(this.errorType, []);
      editor.setDecorations(this.warningType, []);
      editor.setDecorations(this.modifiedHunkType, []);
      return;
    }

    const rel = path.relative(root, editor.document.uri.fsPath).replace(/\\/g, "/");
    if (!rel || rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
      editor.setDecorations(this.errorType, []);
      editor.setDecorations(this.warningType, []);
      editor.setDecorations(this.modifiedHunkType, []);
      return;
    }

    const lineCount = Math.max(1, editor.document.lineCount);
    const clampLine = (line: number): number => Math.min(lineCount - 1, Math.max(0, line - 1));

    const errorRanges: vscode.DecorationOptions[] = [];
    const warningRanges: vscode.DecorationOptions[] = [];
    const errorLines = new Set<number>();

    for (const f of findings) {
      if (f.file.replace(/\\/g, "/") !== rel) continue;
      const lineIdx = clampLine(f.line ?? 1);
      const range = new vscode.Range(lineIdx, 0, lineIdx, 0);
      const hoverMessage = `Intent Contract (${f.severity}): ${f.message}`;
      if (f.severity === "error") {
        errorLines.add(lineIdx);
        errorRanges.push({ range, hoverMessage });
      } else {
        warningRanges.push({ range, hoverMessage });
      }
    }

    const hunkRanges: vscode.DecorationOptions[] = [];
    const fileChange = changes.find((c) => (c.newFile ?? c.file).replace(/\\/g, "/") === rel);
    if (fileChange?.hunks) {
      for (const hunk of fileChange.hunks) {
        const addedLines = hunk.lines.filter((l) => l.kind === "add");
        for (const added of addedLines) {
          if (!added.newLine) continue;
          const idx = clampLine(added.newLine);
          if (errorLines.has(idx)) continue;
          hunkRanges.push({ range: new vscode.Range(idx, 0, idx, 0) });
        }
      }
    }

    editor.setDecorations(this.errorType, errorRanges);
    editor.setDecorations(this.warningType, warningRanges);
    editor.setDecorations(this.modifiedHunkType, hunkRanges);
  }

  public applyAllVisible(): void {
    const editors = vscode.window.visibleTextEditors ?? [];
    for (const editor of editors) {
      this.applyToEditor(editor);
    }
  }

  public dispose(): void {
    this.errorType.dispose();
    this.warningType.dispose();
    this.modifiedHunkType.dispose();
  }
}
