import type { DiffHunkLine } from "../types";
import type { Language, Side, Token } from "./types";

export function tokenize(
  lines: Array<Pick<DiffHunkLine, "text" | "kind" | "oldLine" | "newLine">>,
  language: Language
): Token[] {
  const source = lines.map((line) => line.text).join("\n");
  const starts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    starts.push(offset);
    offset += line.text.length + 1;
  }
  const metadataAt = (position: number): { line: number; change: DiffHunkLine["kind"] } => {
    let low = 0;
    let high = starts.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (starts[middle] <= position) low = middle + 1;
      else high = middle - 1;
    }
    const item = lines[Math.max(0, high)];
    return {
      line: item?.newLine ?? item?.oldLine ?? 1,
      change: item?.kind ?? "context"
    };
  };
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (source.startsWith("/*", index)) {
      const close = source.indexOf("*/", index + 2);
      index = close < 0 ? source.length : close + 2;
      continue;
    }
    if ((language === "js" && source.startsWith("//", index)) || (language === "python" && char === "#")) {
      const newline = source.indexOf("\n", index);
      index = newline < 0 ? source.length : newline + 1;
      continue;
    }
    const metadata = metadataAt(index);
    if (["'", "\"", "`"].includes(char)) {
      const start = index;
      const quote = char;
      const triple = language === "python" && source.slice(index, index + 3) === quote.repeat(3);
      const delimiter = triple ? quote.repeat(3) : quote;
      index += delimiter.length;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source.startsWith(delimiter, index)) {
          index += delimiter.length;
          break;
        }
        if (!triple && quote !== "`" && source[index] === "\n") break;
        index += 1;
      }
      tokens.push({ value: source.slice(start, index), kind: "string", ...metadata });
      continue;
    }
    if (/[A-Za-z_$]/.test(char)) {
      const start = index++;
      while (index < source.length && /[A-Za-z0-9_$]/.test(source[index])) index += 1;
      tokens.push({ value: source.slice(start, index), kind: "identifier", ...metadata });
      continue;
    }
    if (/\d/.test(char)) {
      const start = index++;
      while (index < source.length && /[A-Za-z0-9_.]/.test(source[index])) index += 1;
      tokens.push({ value: source.slice(start, index), kind: "number", ...metadata });
      continue;
    }
    const operator = ["===", "!==", "...", "==", "!=", "=>", ">=", "<=", "?.", "**"].find((candidate) => source.startsWith(candidate, index));
    if (operator) {
      tokens.push({ value: operator, kind: "punctuation", ...metadata });
      index += operator.length;
    } else {
      tokens.push({ value: char, kind: "punctuation", ...metadata });
      index += 1;
    }
  }
  return tokens;
}

export function matchesAt(tokens: Token[], start: number, values: string[]): boolean {
  return values.every((value, offset) => tokens[start + offset]?.value === value);
}

export function changedToken(tokens: Token[], start: number, end: number, side: Side): boolean {
  return tokens.slice(start, end).some((token) => token.change === side);
}

export function changedLine(tokens: Token[], start: number, end: number, side: Side): number | undefined {
  return tokens.slice(start, end).find((token) => token.change === side)?.line;
}

export function changedLineIn(tokens: Token[], side: Side): number | undefined {
  return tokens.find((token) => token.change === side)?.line;
}

export function matchingIndex(tokens: Token[], openIndex: number, open: string, close: string): number {
  if (tokens[openIndex]?.value !== open) return -1;
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].value === open) depth += 1;
    else if (tokens[index].value === close) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

export function findCallOpen(tokens: Token[], start: number): number {
  let index = start;
  while (tokens[index]?.value === "." && tokens[index + 1]?.kind === "identifier") index += 2;
  return tokens[index]?.value === "(" ? index : -1;
}

export function splitArguments(tokens: Token[]): Token[][] {
  if (tokens.length === 0) return [];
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

export function topLevelIndex(tokens: Token[], target: string): number {
  let round = 0;
  let square = 0;
  let curly = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (value === target && round === 0 && square === 0 && curly === 0) return index;
    if (value === "(") round += 1;
    else if (value === ")") round -= 1;
    else if (value === "[") square += 1;
    else if (value === "]") square -= 1;
    else if (value === "{") curly += 1;
    else if (value === "}") curly -= 1;
  }
  return -1;
}

export function normalizeTokens(tokens: Token[]): string {
  return tokens.map((token) => token.value).join(" ").trim();
}

export function primitiveLiteral(tokens: Token[] | undefined): string | undefined {
  if (!tokens) return undefined;
  if (tokens.length === 2 && ["-", "+"].includes(tokens[0].value) && tokens[1].kind === "number") {
    return `${tokens[0].value}${tokens[1].value}`;
  }
  if (tokens.length !== 1) return undefined;
  const token = tokens[0];
  if (token.kind === "number" || token.kind === "string") return token.value;
  if (token.kind === "identifier" && ["true", "false", "null", "True", "False", "None"].includes(token.value)) return token.value;
  return undefined;
}

export function precision(tokens: Token[] | undefined): number | undefined {
  if (!tokens || tokens.length !== 1 || tokens[0].kind !== "number") return undefined;
  const value = Number(tokens[0].value);
  return Number.isFinite(value) ? value : undefined;
}

export function stripPythonLineComment(line: string): string {
  let quote = "";
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote && char === "\\") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === "\"") quote = char;
    else if (char === "#") return line.slice(0, index);
  }
  return line;
}
