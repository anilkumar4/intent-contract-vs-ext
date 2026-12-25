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
    const refs: AstImportRef[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      const lineNum = i + 1;
      if (lang === "python") {
        const m = /^(?:from\s+([.\w]+)\s+import|import\s+([.\w]+))/.exec(line);
        if (m) refs.push({ specifier: m[1] ?? m[2], line: lineNum });
      } else if (lang === "go") {
        const m = /^(?:import\s+)?(?:[\w.]+\s+)?"([^"]+)"/.exec(line);
        if (m && (line.startsWith("import ") || source.includes("import ("))) {
          refs.push({ specifier: m[1], line: lineNum });
        }
      } else if (lang === "java" || lang === "kotlin") {
        const m = /^import\s+(?:static\s+)?([A-Za-z0-9_.*]+)/.exec(line);
        if (m) refs.push({ specifier: m[1], line: lineNum });
      } else if (lang === "csharp") {
        const m = /^(?:global\s+)?using\s+(?:static\s+)?([A-Za-z0-9_.]+)\s*;/.exec(line);
        if (m) refs.push({ specifier: m[1], line: lineNum });
      } else if (lang === "rust") {
        const m = /^(?:pub\s+)?(?:use\s+([A-Za-z0-9_:{}, *]+)|mod\s+([A-Za-z0-9_]+))\s*;/.exec(line);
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
  const symbols: AstSymbolNode[] = [];
  let activeClass: { name: string; indent: number } | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = /^\s*/.exec(raw)?.[0].length ?? 0;
    if (activeClass && indent <= activeClass.indent) activeClass = undefined;

    const cls = /^class\s+([A-Za-z_]\w*)/.exec(trimmed);
    const fn = /^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(trimmed);
    if (!cls && !fn) continue;

    let endIdx = i;
    for (let j = i + 1; j < lines.length; j += 1) {
      const nextRaw = lines[j];
      if (!nextRaw.trim() || nextRaw.trim().startsWith("#")) continue;
      const nextIndent = /^\s*/.exec(nextRaw)?.[0].length ?? 0;
      if (nextIndent <= indent) break;
      endIdx = j;
    }

    const name = (cls?.[1] ?? fn?.[1])!;
    const qualifiedName = fn && activeClass ? `${activeClass.name}.${name}` : name;
    const kind = cls ? "class" : activeClass ? "method" : "function";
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
    if (cls) activeClass = { name, indent };
  }
  return symbols;
}

function extractBraceLangSymbols(source: string, lang: Exclude<SupportedMultiLang, "python">): AstSymbolNode[] {
  const lines = source.split(/\r?\n/);
  const offsets = lineOffsets(source);
  const symbols: AstSymbolNode[] = [];
  const patternFor = (line: string): { kind: AstSymbolNode["kind"]; name: string; exported: boolean } | undefined => {
    if (lang === "go") {
      const fn = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fn) return { kind: "function", name: fn[1], exported: /^[A-Z]/.test(fn[1]) };
      const tp = /^type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/.exec(line);
      if (tp) return { kind: tp[2] === "interface" ? "interface" : "class", name: tp[1], exported: /^[A-Z]/.test(tp[1]) };
    } else if (lang === "rust") {
      const m = /^(pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait)\s+([A-Za-z_]\w*)/.exec(line);
      if (m) {
        const kind = m[2] === "fn" ? "function" : m[2] === "struct" ? "class" : m[2] === "enum" ? "enum" : "interface";
        return { kind, name: m[3], exported: Boolean(m[1]) };
      }
    } else if (lang === "kotlin") {
      const cls = /^(?:(?:public|internal|private|open|data|sealed|abstract)\s+)*(class|interface|object)\s+([A-Za-z_]\w*)/.exec(line);
      if (cls) return { kind: cls[1] === "interface" ? "interface" : "class", name: cls[2], exported: !line.startsWith("private ") };
      const fn = /^(?:(?:public|internal|private|protected|override|suspend)\s+)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_]\w*)\s*\(/.exec(line);
      if (fn) return { kind: "function", name: fn[1], exported: !line.startsWith("private ") };
    } else {
      const cls = /^(?:(?:public|private|protected|internal|static|sealed|abstract|final|partial)\s+)*(class|interface|enum|record|struct)\s+([A-Za-z_]\w*)/.exec(line);
      if (cls) {
        const kind = cls[1] === "interface" ? "interface" : cls[1] === "enum" ? "enum" : "class";
        return { kind, name: cls[2], exported: line.includes("public ") };
      }
      const m = /^(?:(?:public|private|protected|internal|static|async|virtual|override|synchronized)\s+)+[A-Za-z0-9_<>,[\]?]+\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (m && !["if", "for", "while", "switch", "catch"].includes(m[1])) {
        return { kind: "method", name: m[1], exported: line.includes("public ") };
      }
    }
    return undefined;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const match = patternFor(trimmed);
    if (!match) continue;
    const endIdx = findMatchingBraceLine(lines, i);
    symbols.push({
      name: match.name,
      qualifiedName: match.name,
      kind: match.kind,
      exported: match.exported,
      startLine: i + 1,
      endLine: endIdx + 1,
      startOffset: offsets[i] ?? 0,
      endOffset: (offsets[endIdx] ?? 0) + lines[endIdx].length
    });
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
    const prevDecorators = [];
    for (let d = i - 1; d >= 0 && lines[d].trim().startsWith("@"); d -= 1) {
      prevDecorators.push(lines[d].trim());
    }
    const skipped = prevDecorators.some((d) => /\b(?:skip|skipif|skipIf|xfail)\b/.test(d));
    let endIdx = i;
    let ifIndent: number | undefined;
    let tryIndent: number | undefined;
    const assertions: AstAssertionNode[] = [];
    const mocks: AstMockNode[] = [];

    for (let j = i + 1; j < lines.length; j += 1) {
      const lRaw = lines[j];
      const trimmed = lRaw.replace(/#.*$/, "").trim();
      if (!trimmed) continue;
      const curIndent = /^\s*/.exec(lRaw)?.[0].length ?? 0;
      if (curIndent <= indent) break;
      endIdx = j;

      if (ifIndent !== undefined && curIndent <= ifIndent) ifIndent = undefined;
      if (tryIndent !== undefined && curIndent <= tryIndent) tryIndent = undefined;
      if (/^if\b.*:/.test(trimmed)) ifIndent = curIndent;
      if (/^try\s*:/.test(trimmed)) tryIndent = curIndent;

      const patch = /\bpatch\s*\(\s*["']([^"']+)["']/.exec(trimmed);
      if (patch) mocks.push({ kind: "module_mock", target: patch[1], line: j + 1 });

      if (/^assert\b/.test(trimmed) || /\bpytest\.raises\s*\(/.test(trimmed) || /\bself\.assert[A-Za-z_]*\s*\(/.test(trimmed)) {
        const matcher = /^(?:assert|pytest\.raises|self\.(assert\w+))/.exec(trimmed)?.[1] ?? (trimmed.includes("==") ? "==" : "assert");
        assertions.push({
          line: j + 1,
          target: trimmed,
          matcher,
          negated: /\bnot\b|!=/.test(trimmed),
          isAsyncChain: false,
          isAwaitedOrReturned: false,
          inConditional: ifIndent !== undefined,
          inTryCatch: tryIndent !== undefined,
          rawText: trimmed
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

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    const header = testHeaderFor(lines, i, lang);
    if (!header) continue;
    const endIdx = findMatchingBraceLine(lines, i);
    const bodyLines = lines.slice(i + 1, endIdx + 1);
    const assertions: AstAssertionNode[] = [];
    const mocks: AstMockNode[] = [];
    let skipped = header.skipped;
    let ifDepth = 0;
    let tryDepth = 0;
    let condBraceStack = 0;
    let tryBraceStack = 0;

    for (let k = 0; k < bodyLines.length; k += 1) {
      const lineNum = i + 2 + k;
      const line = bodyLines[k].replace(/\/\/.*$/, "").trim();
      if (!line) continue;
      if (skipInBodyRegex && skipInBodyRegex.test(line)) skipped = true;

      const opens = (line.match(/\{/g) ?? []).length;
      const closes = (line.match(/\}/g) ?? []).length;

      if (/^(?:if|switch)\b/.test(line) && line.includes("{")) {
        ifDepth += 1;
        condBraceStack += opens - closes;
      } else if (ifDepth > 0) {
        condBraceStack += opens - closes;
        if (condBraceStack <= 0) { ifDepth = 0; condBraceStack = 0; }
      }
      if (/^try\b/.test(line) && line.includes("{")) {
        tryDepth += 1;
        tryBraceStack += opens - closes;
      } else if (tryDepth > 0) {
        tryBraceStack += opens - closes;
        if (tryBraceStack <= 0) { tryDepth = 0; tryBraceStack = 0; }
      }

      const mockMatch = /\b(?:mock|Mock|when|given)\s*\(\s*["']?([A-Za-z0-9_./]+)["']?/.exec(line);
      if (mockMatch && (lang === "java" || lang === "kotlin" || lang === "csharp")) {
        mocks.push({ kind: "spy", target: mockMatch[1], line: lineNum });
      }

      const aMatch = assertionRegex.exec(line);
      if (aMatch) {
        const matcher = aMatch[1] ?? aMatch[0];
        assertions.push({
          line: lineNum,
          target: line,
          matcher,
          negated: /(?:Not|False|Ne|!=)/.test(matcher),
          isAsyncChain: false,
          isAwaitedOrReturned: false,
          inConditional: ifDepth > 0,
          inTryCatch: tryDepth > 0,
          rawText: line
        });
      }
    }

    if (!trimmed.startsWith("//")) {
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
  // csharp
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

function findMatchingBraceLine(lines: string[], startIdx: number): number {
  let depth = 0;
  let seenOpen = false;
  for (let i = startIdx; i < lines.length; i += 1) {
    const cleaned = lines[i].replace(/\/\/.*$/, "").replace(/"(?:\\.|[^"\\])*"/g, "");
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
