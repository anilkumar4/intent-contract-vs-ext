import type { AstSymbolNode } from "../adapter";
import { createScanState, findMatchingBraceLine, maskLine, type SupportedMultiLang } from "./masker";

function lineOffsets(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === "\n") offsets.push(i + 1);
  }
  return offsets;
}

export function extractPythonSymbols(source: string): AstSymbolNode[] {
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

export function extractBraceLangSymbols(source: string, lang: Exclude<SupportedMultiLang, "python">): AstSymbolNode[] {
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
        const qualifiedName = methodReceiver ? `${methodReceiver}.${match.name}` : prefix ? `${prefix}.${match.name}` : match.name;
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
      if (match.isContainer && opens > closes) scopeStack.push({ name: match.name, closeDepth: braceDepth });
    }

    braceDepth += opens - closes;
    while (scopeStack.length > 0 && braceDepth <= scopeStack[scopeStack.length - 1].closeDepth) scopeStack.pop();
  }
  return symbols;
}
