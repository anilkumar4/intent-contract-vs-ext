export function findPythonTestBlocks(
  content: string,
  changedLines: Set<number>,
  addedFile: boolean
): Array<{ name: string; line: number; changed: boolean; hasAssertion: boolean }> {
  const lines = content.split(/\r?\n/);
  const codeLines = maskPythonCommentsAndStrings(content).split(/\r?\n/);
  const blocks: Array<{ name: string; line: number; changed: boolean; hasAssertion: boolean }> = [];
  let current: { name: string; line: number; indent: number; bodyLines: string[]; changed: boolean } | undefined;

  const finish = (): void => {
    if (!current) return;
    const hasAssertion = current.bodyLines.some((line) => /\b(?:assert|pytest\.raises)\b|\bself\.assert[A-Za-z_]*/.test(line));
    blocks.push({ name: current.name, line: current.line, changed: current.changed, hasAssertion });
    current = undefined;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index];
    const codeLine = codeLines[index] ?? "";
    const match = /^(\s*)(?:async\s+)?def\s+(test_[A-Za-z0-9_]*)\s*\(/.exec(codeLine);
    if (match) {
      finish();
      current = {
        name: match[2], line: index + 1, indent: match[1].length, bodyLines: [],
        changed: addedFile || changedLines.has(index + 1)
      };
    } else if (current) {
      if (codeLine.trim()) {
        const currentIndent = (/^\s*/.exec(rawLine)?.[0].length ?? 0);
        if (currentIndent <= current.indent) {
          finish();
        } else {
          if (changedLines.has(index + 1)) current.changed = true;
          current.bodyLines.push(codeLine);
        }
      } else if (changedLines.has(index + 1) && (/^\s*/.exec(rawLine)?.[0].length ?? 0) > current.indent) {
        current.changed = true;
      }
    }
  }
  finish();
  return blocks;
}

function maskPythonCommentsAndStrings(source: string): string {
  const chars = source.split("");
  let quote = "";
  let triple = false;
  let comment = false;
  let escaped = false;

  for (let index = 0; index < chars.length; index += 1) {
    const character = chars[index];
    if (comment) {
      if (character === "\n") comment = false;
      else chars[index] = " ";
      continue;
    }
    if (quote) {
      if (character === "\n" && !triple) {
        quote = "";
        escaped = false;
        continue;
      }
      if (escaped) {
        if (character !== "\n") chars[index] = " ";
        escaped = false;
        continue;
      }
      if (character === "\\") {
        chars[index] = " ";
        escaped = true;
        continue;
      }
      if (triple && source.slice(index, index + 3) === quote.repeat(3)) {
        chars[index] = chars[index + 1] = chars[index + 2] = " ";
        index += 2;
        quote = "";
        triple = false;
        continue;
      }
      chars[index] = " ";
      if (!triple && character === quote) quote = "";
      continue;
    }
    if (character === "#") {
      chars[index] = " ";
      comment = true;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      triple = source.slice(index, index + 3) === character.repeat(3);
      const count = triple ? 3 : 1;
      for (let offset = 0; offset < count; offset += 1) chars[index + offset] = " ";
      index += count - 1;
    }
  }
  return chars.join("");
}
