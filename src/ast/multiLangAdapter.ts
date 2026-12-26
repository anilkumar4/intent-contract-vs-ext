import path from "node:path";
import type {
  AstAssertionNode,
  AstImportRef,
  AstMockNode,
  AstSymbolNode,
  AstTestBlock,
  LanguageAstAdapter
} from "./adapter";

export type SupportedMultiLang = "python" | "go" | "java" | "kotlin" | "csharp" | "rust";

const EXT_TO_LANG: Record<string, SupportedMultiLang> = {
  ".py": "python",
  ".go": "go",
  ".java": "java",
  ".kt": "kotlin",
  ".cs": "csharp",
  ".rs": "rust"
};

interface ScanState {
  inBlockComment: boolean;
  inGoRawString: boolean;
  inCSharpVerbatim: boolean;
  rustRawHashes: number | null;
  pyTripleQuote: string | null;
}

function createScanState(): ScanState {
  return {
    inBlockComment: false,
    inGoRawString: false,
    inCSharpVerbatim: false,
    rustRawHashes: null,
    pyTripleQuote: null
  };
}

/**
 * Strips comments and replaces string contents with spaces while keeping line
 * length stable, preserving URLs ("https://...") and hex colors ("#fff").
 */
function maskLine(line: string, lang: SupportedMultiLang, state: ScanState, keepStrings = false): string {
  const out: string[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1] ?? "";

    if (lang === "python") {
      if (state.pyTripleQuote) {
        if (line.startsWith(state.pyTripleQuote, i)) {
          out.push(keepStrings ? state.pyTripleQuote : "   ");
          i += 3;
          state.pyTripleQuote = null;
        } else {
          out.push(keepStrings ? ch : " ");
          i += 1;
        }
        continue;
      }
      if (ch === "#") break;
      if (ch === "'" || ch === "\"") {
        const triple = ch.repeat(3);
        if (line.startsWith(triple, i)) {
          out.push(keepStrings ? triple : "   ");
          i += 3;
          state.pyTripleQuote = triple;
          continue;
        }
        const quote = ch;
        out.push(keepStrings ? ch : " ");
        i += 1;
        while (i < line.length) {
          if (line[i] === "\\") {
            out.push(keepStrings ? line.slice(i, i + 2) : "  ");
            i += 2;
            continue;
          }
          if (line[i] === quote) {
            out.push(keepStrings ? quote : " ");
            i += 1;
            break;
          }
          out.push(keepStrings ? line[i] : " ");
          i += 1;
        }
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    // Brace languages
    if (state.inBlockComment) {
      if (ch === "*" && next === "/") {
        state.inBlockComment = false;
        out.push("  ");
        i += 2;
      } else {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (state.inGoRawString) {
      if (ch === "`") {
        state.inGoRawString = false;
        out.push(keepStrings ? "`" : " ");
      } else {
        out.push(keepStrings ? ch : " ");
      }
      i += 1;
      continue;
    }
    if (state.inCSharpVerbatim) {
      if (ch === "\"" && next === "\"") {
        out.push(keepStrings ? "\"\"" : "  ");
        i += 2;
      } else if (ch === "\"") {
        state.inCSharpVerbatim = false;
        out.push(keepStrings ? "\"" : " ");
        i += 1;
      } else {
        out.push(keepStrings ? ch : " ");
        i += 1;
      }
      continue;
    }
    if (state.rustRawHashes !== null) {
      const closeDelim = "\"" + "#".repeat(state.rustRawHashes);
      if (line.startsWith(closeDelim, i)) {
        out.push(keepStrings ? closeDelim : " ".repeat(closeDelim.length));
        i += closeDelim.length;
        state.rustRawHashes = null;
      } else {
        out.push(keepStrings ? ch : " ");
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "/") break;
    if (ch === "/" && next === "*") {
      state.inBlockComment = true;
      out.push("  ");
      i += 2;
      continue;
    }
    if (lang === "go" && ch === "`") {
      state.inGoRawString = true;
      out.push(keepStrings ? "`" : " ");
      i += 1;
      continue;
    }
    if (lang === "csharp" && ch === "@" && next === "\"") {
      state.inCSharpVerbatim = true;
      out.push(keepStrings ? "@\"" : "  ");
      i += 2;
      continue;
    }
    if (lang === "rust" && ch === "r" && (next === "\"" || next === "#")) {
      let hashes = 0;
      let cursor = i + 1;
      while (line[cursor] === "#") { hashes += 1; cursor += 1; }
      if (line[cursor] === "\"") {
        state.rustRawHashes = hashes;
        out.push(keepStrings ? line.slice(i, cursor + 1) : " ".repeat(cursor + 1 - i));
        i = cursor + 1;
        continue;
      }
    }
    if (ch === "\"") {
      out.push(keepStrings ? "\"" : " ");
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\") {
          out.push(keepStrings ? line.slice(i, i + 2) : "  ");
          i += 2;
          continue;
        }
        if (line[i] === "\"") {
          out.push(keepStrings ? "\"" : " ");
          i += 1;
          break;
        }
        out.push(keepStrings ? line[i] : " ");
        i += 1;
      }
      continue;
    }
    if (ch === "'" && (lang === "rust" || lang === "java" || lang === "kotlin" || lang === "csharp" || lang === "go")) {
      // Rust lifetime like 'a shouldn't swallow the rest of the line
      if (lang === "rust" && /[A-Za-z_]/.test(next) && line[i + 2] !== "'") {
        out.push(ch);
        i += 1;
        continue;
      }
      out.push(keepStrings ? "'" : " ");
      i += 1;
      while (i < line.length) {
        if (line[i] === "\\") {
          out.push(keepStrings ? line.slice(i, i + 2) : "  ");
          i += 2;
          continue;
        }
        if (line[i] === "'") {
          out.push(keepStrings ? "'" : " ");
          i += 1;
          break;
        }
        out.push(keepStrings ? line[i] : " ");
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

export function multiLangForFile(file: string): SupportedMultiLang | undefined {
  return EXT_TO_LANG[path.extname(file).toLowerCase()];
}

/**
 * Zero-dependency structural adapter providing consistent symbols, imports, and
 * test-block extraction for Python, Go, Java, Kotlin, C#, and Rust whenever
 * optional tree-sitter WASM grammars are not installed locally.
 */
export class MultiLangStructuralAdapter implements LanguageAstAdapter {
  public readonly id = "builtin-multilang-structural";

  public supports(file: string): boolean {
    return multiLangForFile(file) !== undefined;
  }

  public extractSymbols(source: string, file: string): AstSymbolNode[] {
    const lang = multiLangForFile(file);
    if (!lang) return [];
    if (lang === "python") return extractPythonSymbols(source);
    return extractBraceLangSymbols(source, lang);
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
          if (codeOnly.startsWith(")")) {
            inGoImportBlock = false;
            continue;
          }
          const m = /^(?:[\w.]+\s+)?"([^"]+)"/.exec(codeOnly);
          if (m) refs.push({ specifier: m[1], line: lineNum });
          continue;
        }
        if (/^import\s*\(\s*$/.test(codeOnly)) {
          inGoImportBlock = true;
          continue;
        }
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
    if (lang === "python") return extractPythonTestBlocks(source);
    return extractBraceLangTestBlocks(source, lang);
  }
}

function lineOffsets(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

function extractPythonSymbols(source: string): AstSymbolNode[] {
  const lines = source.split(/\r?\n/);
  const offsets = lineOffsets(source);
  const state = createScanState();
  const symbols: AstSymbolNode[] = [];
  const classStack: Array<{ name: string; indent: number }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const masked = maskLine(raw, "python", state, false);
    const trimmed = masked.trim();
    if (!trimmed) continue;
    const indent = /^\s*/.exec(raw)?.[0].length ?? 0;
    while (classStack.length > 0 && indent <= classStack[classStack.length - 1].indent) {
      classStack.pop();
    }

    const cls = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
    const fn = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    if (!cls && !fn) continue;

    let endIdx = i;
    const innerState = createScanState();
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextRaw = lines[j];
      const nextMasked = maskLine(nextRaw, "python", innerState, false).trim();
      if (!nextMasked) continue;
      const nextIndent = /^\s*/.exec(nextRaw)?.[0].length ?? 0;
      if (nextIndent <= indent) break;
      endIdx = j;
    }

    const name = (cls?.[1] ?? fn?.[1])!;
    const prefix = classStack.map((c) => c.name).join(".");
    const qualifiedName = prefix ? `${prefix}.${name}` : name;
    const kind = cls ? "class" : classStack.length > 0 ? "method" : "function";
    symbols.push({
      name,
      qualifiedName,
      kind,
      exported: !name.startsWith("_"),
      startLine: i + 1,
      endLine: endIdx + 1,
      startOffset: offsets[i] ?? 0,
      endOffset: (offsets[endIdx] ?? 0) + lines[endIdx].length
    });
    if (cls) classStack.push({ name, indent });
  }
  return symbols;
}

function extractBraceLangSymbols(source: string, lang: Exclude<SupportedMultiLang, "python">): AstSymbolNode[] {
  const lines = source.split(/\r?\n/);
  const offsets = lineOffsets(source);
  const state = createScanState();
  const symbols: AstSymbolNode[] = [];
  const scopeStack: Array<{ name: string; closeDepth: number }> = [];
  let braceDepth = 0;

  const patternFor = (line: string): { kind: AstSymbolNode["kind"]; name: string; exported: boolean; isContainer?: boolean } | undefined => {
    if (lang === "go") {
      const method = /^func\s+\([^)]*\s*\*?([A-Za-z_]\w*)\)\s*([A-Za-z_]\w*)\s*\(/.exec(line);
      if (method) return { kind: "method", name: method[2], exported: /^[A-Z]/.test(method[2]) };
      const fn = /^func\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fn) return { kind: "function", name: fn[1], exported: /^[A-Z]/.test(fn[1]) };
      const tp = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(line);
      if (tp) return { kind: tp[2] === "interface" ? "interface" : "class", name: tp[1], exported: /^[A-Z]/.test(tp[1]), isContainer: true };
    } else if (lang === "rust") {
      const impl = /^impl(?:<[^>]*>)?\s+(?:[A-Za-z0-9_:<>]+\s+for\s+)?([A-Za-z_]\w*)/.exec(line);
      if (impl) return { kind: "class", name: impl[1], exported: false, isContainer: true };
      const m = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
      if (m) {
        const kind = m[2] === "fn" ? (scopeStack.length > 0 ? "method" : "function") : m[2] === "struct" ? "class" : m[2] === "enum" ? "enum" : "interface";
        return { kind, name: m[3], exported: Boolean(m[1]), isContainer: m[2] !== "fn" };
      }
    } else if (lang === "kotlin") {
      const cls = /^(?:(?:public|internal|private|open|data|sealed|abstract)\s+)*(class|interface|object)\s+([A-Za-z_]\w*)/.exec(line);
      if (cls) return { kind: cls[1] === "interface" ? "interface" : "class", name: cls[2], exported: !line.startsWith("private "), isContainer: true };
      const fn = /^(?:(?:public|internal|private|protected|override|suspend)\s+)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fn) return { kind: scopeStack.length > 0 ? "method" : "function", name: fn[1], exported: !line.startsWith("private ") };
    } else {
      const cls = /^(?:(?:public|private|protected|internal|static|sealed|abstract|final|partial)\s+)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/.exec(line);
      if (cls) {
        const kind = cls[1] === "interface" ? "interface" : cls[1] === "enum" ? "enum" : "class";
        return { kind, name: cls[2], exported: line.includes("public "), isContainer: true };
      }
      const m = /^(?:(?:public|private|protected|internal|static|async|virtual|override|synchronized)\s+)+[A-Za-z0-9_<>,[\]?]+\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (m && !["if", "for", "while", "switch", "catch"].includes(m[1])) {
        return { kind: "method", name: m[1], exported: line.includes("public ") };
      }
    }
    return undefined;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const masked = maskLine(lines[i], lang, state, false);
    const trimmed = masked.trim();
    const match = trimmed ? patternFor(trimmed) : undefined;
    const opens = (masked.match(/\{/g) ?? []).length;
    const closes = (masked.match(/\}/g) ?? []).length;

    if (match) {
      const isRustImplHeader = lang === "rust" && /^impl\b/.test(trimmed);
      if (!isRustImplHeader) {
        const prefix = scopeStack.map((s) => s.name).join(".");
        const methodReceiver = lang === "go" ? /^func\s+\([^)]*\s*\*?([A-Za-z_]\w*)\)/.exec(trimmed)?.[1] : undefined;
        const qualifiedName = methodReceiver
          ? `${methodReceiver}.${match.name}`
          : prefix
            ? `${prefix}.${match.name}`
            : match.name;
        const endIdx = findMatchingBraceLine(lines, i, lang);
        symbols.push({
          name: match.name,
          qualifiedName,
          kind: match.kind,
          exported: match.exported,
          startLine: i + 1,
          endLine: endIdx + 1,
          startOffset: offsets[i] ?? 0,
          endOffset: (offsets[endIdx] ?? 0) + lines[endIdx].length
        });
      }
      if (match.isContainer && opens > closes) {
        scopeStack.push({ name: match.name, closeDepth: braceDepth });
      }
    }

    braceDepth += opens - closes;
    while (scopeStack.length > 0 && braceDepth <= scopeStack[scopeStack.length - 1].closeDepth) {
      scopeStack.pop();
    }
  }
  return symbols;
}

function extractPythonTestBlocks(source: string): AstTestBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: AstTestBlock[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const fn = /^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/.exec(raw);
    if (!fn) continue;
    const indent = fn[1].length;
    const prevDecorators: string[] = [];
    for (let d = i - 1; d >= 0 && lines[d].trim().startsWith("@"); d -= 1) {
      prevDecorators.push(lines[d].trim());
    }
    let skipped = prevDecorators.some((d) =>
      /\b(?:pytest\.mark\.|unittest\.)?(?:skip|skipif|skipIf|xfail)\b/.test(d) ||
      /\bmarks\s*=\s*(?:\[[^\]]*)?(?:pytest\.mark\.)?(?:skip|skipif|xfail)\b/.test(d)
    );
    let endIdx = i;
    let ifIndent: number | undefined;
    let tryIndent: number | undefined;
    const assertions: AstAssertionNode[] = [];
    const mocks: AstMockNode[] = [];
    const bodyState = createScanState();

    for (let j = i + 1; j < lines.length; j += 1) {
      const lRaw = lines[j];
      const codeWithStrings = maskLine(lRaw, "python", { ...bodyState }, true).trim();
      const codeNoStrings = maskLine(lRaw, "python", bodyState, false).trim();
      if (!codeWithStrings) continue;
      const curIndent = /^\s*/.exec(lRaw)?.[0].length ?? 0;
      if (curIndent <= indent) break;
      endIdx = j;

      if (ifIndent !== undefined && curIndent <= ifIndent) ifIndent = undefined;
      if (tryIndent !== undefined && curIndent <= tryIndent) tryIndent = undefined;
      if (/^if\b.*:/.test(codeNoStrings)) ifIndent = curIndent;
      if (/^try\s*:/.test(codeNoStrings)) tryIndent = curIndent;

      if (/\b(?:pytest\.skip|self\.skipTest|unittest\.skip)\s*\(/.test(codeNoStrings)) {
        skipped = true;
      }

      const patch = /\bpatch(?:\.object)?\s*\(\s*["']([^"']+)["']/.exec(codeWithStrings);
      if (patch) mocks.push({ kind: "module_mock", target: patch[1], line: j + 1 });

      if (/^assert\b/.test(codeNoStrings) || /\bpytest\.raises\s*\(/.test(codeNoStrings) || /\bself\.assert[A-Za-z_]*\s*\(/.test(codeNoStrings)) {
        const matcher = /^(?:assert|pytest\.raises|self\.(assert\w+))/.exec(codeNoStrings)?.[1] ?? (codeNoStrings.includes("==") ? "==" : "assert");
        assertions.push({
          line: j + 1,
          target: codeWithStrings,
          matcher,
          negated: /\bnot\b|!=/.test(codeNoStrings),
          isAsyncChain: false,
          isAwaitedOrReturned: false,
          inConditional: ifIndent !== undefined,
          inTryCatch: tryIndent !== undefined,
          rawText: codeWithStrings
        });
      }
    }

    blocks.push({
      name: fn[2],
      startLine: i + 1,
      endLine: endIdx + 1,
      skipped,
      focused: false,
      assertions,
      mocks
    });
  }
  return blocks;
}

function extractBraceLangTestBlocks(source: string, lang: Exclude<SupportedMultiLang, "python">): AstTestBlock[] {
  const lines = source.split(/\r?\n/);
  const blocks: AstTestBlock[] = [];
  const assertionRegex = assertionRegexFor(lang);
  const skipInBodyRegex = skipBodyRegexFor(lang);
  const topState = createScanState();

  for (let i = 0; i < lines.length; i += 1) {
    const maskedTop = maskLine(lines[i], lang, topState, false).trim();
    if (!maskedTop) continue;
    const header = testHeaderFor(lines, i, lang);
    if (!header) continue;
    const endIdx = findMatchingBraceLine(lines, i, lang);
    const bodyLines = lines.slice(i + 1, endIdx + 1);
    const assertions: AstAssertionNode[] = [];
    const mocks: AstMockNode[] = [];
    let skipped = header.skipped;
    let ifDepth = 0;
    let tryDepth = 0;
    let condBraceStack = 0;
    let tryBraceStack = 0;
    let pendingSingleLineCond = false;
    const bodyState = createScanState();

    for (let k = 0; k < bodyLines.length; k += 1) {
      const lineNum = i + 2 + k;
      const codeWithStrings = maskLine(bodyLines[k], lang, { ...bodyState }, true).trim();
      const codeNoStrings = maskLine(bodyLines[k], lang, bodyState, false).trim();
      if (!codeNoStrings) continue;

      if (skipInBodyRegex && skipInBodyRegex.test(codeNoStrings)) skipped = true;

      const opens = (codeNoStrings.match(/\{/g) ?? []).length;
      const closes = (codeNoStrings.match(/\}/g) ?? []).length;
      const inSingleCond = pendingSingleLineCond;
      pendingSingleLineCond = false;

      if (/^(?:if|else(?:\s+if)?|switch|match)\b/.test(codeNoStrings) && codeNoStrings.includes("{")) {
        ifDepth += 1;
        condBraceStack += opens - closes;
      } else if (/^(?:if|else(?:\s+if)?|match)\b/.test(codeNoStrings) && !codeNoStrings.includes("{")) {
        pendingSingleLineCond = true;
      } else if (ifDepth > 0) {
        condBraceStack += opens - closes;
        if (condBraceStack <= 0) { ifDepth = 0; condBraceStack = 0; }
      }
      if (/^try\b/.test(codeNoStrings) && codeNoStrings.includes("{")) {
        tryDepth += 1;
        tryBraceStack += opens - closes;
      } else if (tryDepth > 0) {
        tryBraceStack += opens - closes;
        if (tryBraceStack <= 0) { tryDepth = 0; tryBraceStack = 0; }
      }

      const mockMatch = /\b(?:mock|Mock|when|given)\s*\(\s*["']?([A-Za-z0-9_./]+)["']?/.exec(codeWithStrings);
      if (mockMatch && (lang === "java" || lang === "kotlin" || lang === "csharp")) {
        mocks.push({ kind: "spy", target: mockMatch[1], line: lineNum });
      }

      const aMatch = assertionRegex.exec(codeNoStrings);
      if (aMatch) {
        const matcher = aMatch[1] ?? aMatch[2] ?? aMatch[0];
        assertions.push({
          line: lineNum,
          target: codeWithStrings,
          matcher,
          negated: /(?:Not|False|Ne|!=)/.test(matcher),
          isAsyncChain: false,
          isAwaitedOrReturned: false,
          inConditional: ifDepth > 0 || inSingleCond,
          inTryCatch: tryDepth > 0,
          rawText: codeWithStrings
        });
      }
    }

    blocks.push({
      name: header.name,
      startLine: i + 1,
      endLine: endIdx + 1,
      skipped,
      focused: false,
      assertions,
      mocks
    });
  }
  return blocks;
}

function testHeaderFor(
  lines: string[],
  index: number,
  lang: Exclude<SupportedMultiLang, "python">
): { name: string; skipped: boolean } | undefined {
  const line = lines[index].trim();
  const prevAttrs: string[] = [];
  for (let p = index - 1; p >= 0; p -= 1) {
    const pt = lines[p].trim();
    if (pt.startsWith("@") || pt.startsWith("[") || pt.startsWith("#[")) prevAttrs.push(pt);
    else if (pt) break;
  }
  const attrJoined = prevAttrs.join(" ");

  if (lang === "go") {
    const m = /^func\s+(Test[A-Za-z0-9_]*)\s*\(/.exec(line);
    return m ? { name: m[1], skipped: false } : undefined;
  }
  if (lang === "rust") {
    if (!/#\[\s*(?:tokio::)?test\b/.test(attrJoined)) return undefined;
    const m = /^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)\s*\(/.exec(line);
    return m ? { name: m[1], skipped: /#\[\s*ignore\b/.test(attrJoined) } : undefined;
  }
  if (lang === "java") {
    if (!/@(?:Test|ParameterizedTest)\b/.test(attrJoined)) return undefined;
    const m = /\b([A-Za-z_]\w*)\s*\([^)]*\)\s*(?:throws\s+[^{]+)?\{?$/.exec(line);
    return m ? { name: m[1], skipped: /@(?:Disabled|Ignore)\b/.test(attrJoined) } : undefined;
  }
  if (lang === "kotlin") {
    if (!/@(?:Test|ParameterizedTest)\b/.test(attrJoined)) return undefined;
    const m = /\bfun\s+(?:`([^`]+)`|([A-Za-z_]\w*))\s*\(/.exec(line);
    return m ? { name: m[1] ?? m[2], skipped: /@(?:Disabled|Ignore)\b/.test(attrJoined) } : undefined;
  }
  if (!/\[\s*(?:Fact|Theory|Test|TestMethod)\b/.test(attrJoined)) return undefined;
  const m = /\b([A-Za-z_]\w*)\s*\([^)]*\)\s*\{?$/.exec(line);
  return m ? { name: m[1], skipped: /\b(?:Skip\s*=|Ignore\b)/.test(attrJoined) } : undefined;
}

function assertionRegexFor(lang: Exclude<SupportedMultiLang, "python">): RegExp {
  if (lang === "go") {
    return /\b(?:assert|require)\.([A-Za-z0-9_]+)\s*\(|\bt\.(Errorf|Fatalf|Error|Fatal)\s*\(/;
  }
  if (lang === "rust") {
    return /\b(assert_eq!|assert_ne!|assert!|matches!)\s*\(/;
  }
  if (lang === "csharp") {
    return /\b(?:Assert\.([A-Za-z0-9_]+)|Should\(\)\.([A-Za-z0-9_]+))\s*\(/;
  }
  return /\b(?:Assertions\.)?(assert[A-Z]\w*|assertThat|verify)\s*\(/;
}

function skipBodyRegexFor(lang: Exclude<SupportedMultiLang, "python">): RegExp | undefined {
  if (lang === "go") return /\bt\.(?:Skip|Skipf|SkipNow)\s*\(/;
  if (lang === "java" || lang === "kotlin") return /\bAssumptions\.assumeTrue\s*\(\s*false\b/;
  if (lang === "csharp") return /\bAssert\.Ignore\s*\(/;
  return undefined;
}

function findMatchingBraceLine(
  lines: string[],
  startIdx: number,
  lang: Exclude<SupportedMultiLang, "python"> = "go"
): number {
  let depth = 0;
  let seenOpen = false;
  const state = createScanState();
  for (let i = startIdx; i < lines.length; i += 1) {
    const cleaned = maskLine(lines[i], lang, state, false);
    for (const ch of cleaned) {
      if (ch === "{") { depth += 1; seenOpen = true; }
      else if (ch === "}" && seenOpen) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return Math.min(lines.length - 1, startIdx);
}
