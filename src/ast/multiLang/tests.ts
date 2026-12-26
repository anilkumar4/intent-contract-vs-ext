import type { AstAssertionNode, AstMockNode, AstTestBlock } from "../adapter";
import { createScanState, findMatchingBraceLine, maskLine, type SupportedMultiLang } from "./masker";

export function extractPythonTestBlocks(source: string): AstTestBlock[] {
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

      if (/\b(?:pytest\.skip|self\.skipTest|unittest\.skip)\s*\(/.test(codeNoStrings)) skipped = true;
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

    blocks.push({ name: fn[2], startLine: i + 1, endLine: endIdx + 1, skipped, focused: false, assertions, mocks });
  }
  return blocks;
}

export function extractBraceLangTestBlocks(source: string, lang: Exclude<SupportedMultiLang, "python">): AstTestBlock[] {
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

    blocks.push({ name: header.name, startLine: i + 1, endLine: endIdx + 1, skipped, focused: false, assertions, mocks });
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
  if (lang === "go") return /\b(?:assert|require)\.([A-Za-z0-9_]+)\s*\(|\bt\.(Errorf|Fatalf|Error|Fatal)\s*\(/;
  if (lang === "rust") return /\b(assert_eq!|assert_ne!|assert!|matches!)\s*\(/;
  if (lang === "csharp") return /\b(?:Assert\.([A-Za-z0-9_]+)|Should\(\)\.([A-Za-z0-9_]+))\s*\(/;
  return /\b(?:Assertions\.)?(assert[A-Z]\w*|assertThat|verify)\s*\(/;
}

function skipBodyRegexFor(lang: Exclude<SupportedMultiLang, "python">): RegExp | undefined {
  if (lang === "go") return /\bt\.(?:Skip|Skipf|SkipNow)\s*\(/;
  if (lang === "java" || lang === "kotlin") return /\bAssumptions\.assumeTrue\s*\(\s*false\b/;
  if (lang === "csharp") return /\bAssert\.Ignore\s*\(/;
  return undefined;
}
