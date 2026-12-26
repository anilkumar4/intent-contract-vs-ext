export type SupportedMultiLang = "python" | "go" | "java" | "kotlin" | "csharp" | "rust";

export interface ScanState {
  inBlockComment: boolean;
  inGoRawString: boolean;
  inCSharpVerbatim: boolean;
  rustRawHashes: number | null;
  pyTripleQuote: string | null;
}

export function createScanState(): ScanState {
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
export function maskLine(line: string, lang: SupportedMultiLang, state: ScanState, keepStrings = false): string {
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

export function findMatchingBraceLine(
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
