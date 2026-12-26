import path from "node:path";
import type { AstImportRef, AstSymbolNode, AstTestBlock, LanguageAstAdapter } from "../adapter";
import { createScanState, maskLine, type SupportedMultiLang } from "./masker";
import { extractBraceLangSymbols, extractPythonSymbols } from "./symbols";
import { extractBraceLangTestBlocks, extractPythonTestBlocks } from "./tests";

export type { SupportedMultiLang } from "./masker";

const EXT_TO_LANG: Record<string, SupportedMultiLang> = {
  ".py": "python",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".cs": "csharp",
  ".rs": "rust"
};

export function multiLangForFile(file: string): SupportedMultiLang | undefined {
  return EXT_TO_LANG[path.extname(file).toLowerCase()];
}

export class MultiLangStructuralAdapter implements LanguageAstAdapter {
  public readonly id = "builtin-multilang-structural";

  public supports(file: string): boolean {
    return multiLangForFile(file) !== undefined;
  }

  public extractSymbols(source: string, file: string): AstSymbolNode[] {
    const lang = multiLangForFile(file);
    if (!lang) return [];
    return lang === "python" ? extractPythonSymbols(source) : extractBraceLangSymbols(source, lang);
  }

  public extractImports(source: string, file: string): AstImportRef[] {
    const lang = multiLangForFile(file);
    if (!lang) return [];
    const lines = source.split(/\r?\n/);
    const state = createScanState();
    const refs: AstImportRef[] = [];
    let inGoImportBlock = false;

    for (let i = 0; i < lines.length; i += 1) {
      const codeOnly = maskLine(lines[i], lang, state, true).trim();
      const lineNum = i + 1;
      if (!codeOnly) continue;

      if (lang === "python") {
        const m = /^(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/.exec(codeOnly);
        if (m) refs.push({ specifier: m[1] ?? m[2], line: lineNum });
      } else if (lang === "go") {
        if (inGoImportBlock) {
          if (codeOnly.startsWith(")")) { inGoImportBlock = false; continue; }
          const m = /^(?:[\w.]+\s+)?"([^"]+)"/.exec(codeOnly);
          if (m) refs.push({ specifier: m[1], line: lineNum });
          continue;
        }
        if (/^import\s*\(\s*$/.test(codeOnly)) { inGoImportBlock = true; continue; }
        const singleLineGroup = /^import\s*\(([^)]+)\)/.exec(codeOnly);
        if (singleLineGroup) {
          const m = /"([^"]+)"/.exec(singleLineGroup[1]);
          if (m) refs.push({ specifier: m[1], line: lineNum });
          continue;
        }
        const single = /^import\s+(?:[\w.]+\s+)?"([^"]+)"/.exec(codeOnly);
        if (single) refs.push({ specifier: single[1], line: lineNum });
      } else if (lang === "java" || lang === "kotlin") {
        const m = /^import\s+(?:static\s+)?([A-Za-z0-9_.*]+)/.exec(codeOnly);
        if (m) refs.push({ specifier: m[1], line: lineNum });
      } else if (lang === "csharp") {
        const m = /^(?:global\s+)?using\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/.exec(codeOnly);
        if (m) refs.push({ specifier: m[1], line: lineNum });
      } else if (lang === "rust") {
        const m = /^(?:pub\s+)?(?:use\s+([A-Za-z0-9_:{}, *]+)|mod\s+([A-Za-z0-9_]+))\s*;/.exec(codeOnly);
        if (m) refs.push({ specifier: (m[1] ?? `self::${m[2]}`).trim(), line: lineNum });
      }
    }
    return refs;
  }

  public extractTestBlocks(source: string, file: string): AstTestBlock[] {
    const lang = multiLangForFile(file);
    if (!lang) return [];
    return lang === "python" ? extractPythonTestBlocks(source) : extractBraceLangTestBlocks(source, lang);
  }
}
