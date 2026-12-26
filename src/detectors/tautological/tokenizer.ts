import type { DiffHunkLine, Finding } from "../types";

export interface Token {
  value: string;
  kind: "identifier" | "string" | "number" | "punctuation";
  line: number;
  change: DiffHunkLine["kind"];
}

export function tokenize(lines: DiffHunkLine[]): Token[] {
  const source = lines.map((line) => `${line.text}\n`).join("");
  const metadata: Array<{ line: number; change: DiffHunkLine["kind"] }> = [];
  for (const line of lines) {
    const count = line.text.length + 1;
    for (let index = 0; index < count; index += 1) metadata.push({ line: line.newLine ?? line.oldLine ?? 1, change: line.kind });
  }
  const tokens: Token[] = [];
  for (let index = 0; index < source.length;) {
    const char = source[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (source.startsWith("/*", index)) {
      const close = source.indexOf("*/", index + 2);
      index = close < 0 ? source.length : close + 2;
      continue;
    }
    if (source.startsWith("//", index)) {
      const end = source.indexOf("\n", index);
      index = end < 0 ? source.length : end + 1;
      continue;
    }
    if (char === "/") {
      const prev = tokens[tokens.length - 1];
      const canStartRegex = !prev || prev.kind === "punctuation" && !([")", "]", "}"].includes(prev.value)) ||
        (prev.kind === "identifier" && ["return", "typeof", "void", "throw", "case"].includes(prev.value));
      if (canStartRegex) {
        let end = index + 1;
        let inClass = false;
        while (end < source.length && source[end] !== "\n") {
          const ch = source[end];
          if (ch === "\\") { end += 2; continue; }
          if (ch === "[") inClass = true;
          else if (ch === "]") inClass = false;
          else if (ch === "/" && !inClass) {
            end += 1;
            while (end < source.length && /[a-z]/i.test(source[end])) end += 1;
            break;
          }
          end += 1;
        }
        if (source[end - 1] === "/" || (end < source.length && /[a-z]/i.test(source[end - 1]))) {
          tokens.push({ value: source.slice(index, end), kind: "string", line: metadata[index]?.line ?? 1, change: metadata[index]?.change ?? "context" });
          index = end;
          continue;
        }
      }
    }
    const line = metadata[index]?.line ?? 1;
    const change = metadata[index]?.change ?? "context";
    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      let end = index + 1;
      while (end < source.length) {
        if (source[end] === "\\") { end += 2; continue; }
        if (source[end] === quote) { end += 1; break; }
        end += 1;
      }
      tokens.push({ value: source.slice(index + 1, Math.max(index + 1, end - 1)), kind: "string", line, change });
      index = end;
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
      tokens.push({ value: source.slice(index, end), kind: "identifier", line, change });
      index = end;
      continue;
    }
    if (/\d/.test(char)) {
      let end = index + 1;
      while (end < source.length && /[\w.]/.test(source[end])) end += 1;
      tokens.push({ value: source.slice(index, end), kind: "number", line, change });
      index = end;
      continue;
    }
    const operator = ["=>", "===", "!==", "==", "!="].find((candidate) => source.startsWith(candidate, index));
    tokens.push({ value: operator ?? char, kind: "punctuation", line, change });
    index += operator?.length ?? 1;
  }
  return tokens;
}

export function contentLines(
  content: string,
  changedLines: Array<{ oldLine?: number; newLine?: number }>,
  side: "old" | "new"
): DiffHunkLine[] {
  const changed = new Set(changedLines.map((line) => side === "old" ? line.oldLine : line.newLine).filter((line): line is number => line !== undefined));
  return content.split(/\r?\n/).map((text, index) => ({
    kind: changed.has(index + 1) ? (side === "old" ? "delete" : "add") : "context",
    text,
    oldLine: index + 1,
    newLine: index + 1
  }));
}

export function matchingIndex(tokens: Token[], openIndex: number, open: string, close: string): number {
  if (tokens[openIndex]?.value !== open) return -1;
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].value === open) depth += 1;
    else if (tokens[index].value === close && --depth === 0) return index;
  }
  return -1;
}

export function splitArguments(tokens: Token[]): Token[][] {
  const args: Token[][] = [];
  let start = 0;
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (value === "(") round += 1;
    else if (value === ")") round -= 1;
    else if (value === "[") square += 1;
    else if (value === "]") square -= 1;
    else if (value === "{") curly += 1;
    else if (value === "}") curly -= 1;
    else if (value === "," && round === 0 && square === 0 && curly === 0) {
      args.push(tokens.slice(start, index));
      start = index + 1;
    }
  }
  args.push(tokens.slice(start));
  return args;
}

export function normalizeExpression(tokens: Token[]): string {
  return tokens.map((token) => token.value).join("");
}

export function evidenceAt(lines: DiffHunkLine[], line: number): string {
  const selected = lines.filter((item) => item.newLine === line && item.kind !== "context");
  const evidence = selected.length > 0 ? selected : lines.filter((item) => item.kind !== "context").slice(0, 4);
  return evidence.map((item) => `${item.kind === "add" ? "+" : " "} ${item.text}`).join("\n") || "Changed test content";
}

export function dedupe(findings: Finding[]): Finding[] {
  return [...new Map(findings.map((finding) => [finding.id, finding])).values()];
}
