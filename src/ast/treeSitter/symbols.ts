import type { AstMockNode, AstSymbolNode } from "../adapter";
import type { SupportedMultiLang } from "../multiLangAdapter";
import type { TreeSitterNodeLike } from "./types";

export function collectDecoratorsText(sourceLines: string[], row: number, childDecorators: string[]): string {
  const parts = [...childDecorators];
  for (let i = Math.min(row - 1, sourceLines.length - 1); i >= 0; i -= 1) {
    const trimmed = sourceLines[i]?.trim() ?? "";
    if (trimmed.startsWith("@") || trimmed.startsWith("[") || trimmed.startsWith("#[")) {
      parts.unshift(trimmed);
    } else if (trimmed) {
      break;
    }
  }
  return parts.join("\n");
}

export function leadingAttributeLines(nodeText: string): string {
  const lines = nodeText.split(/\r?\n/);
  const attrs: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("@") || trimmed.startsWith("[") || trimmed.startsWith("#[")) {
      attrs.push(trimmed);
    } else if (trimmed) {
      break;
    }
  }
  return attrs.join("\n");
}

export function isSkipAttribute(attrText: string): boolean {
  return /@(?:Disabled|Ignore)\b/.test(attrText) ||
    /@(?:pytest\.mark\.|unittest\.)?(?:skip|skipif|skipIf|xfail)\b/.test(attrText) ||
    /#\[\s*ignore\b/.test(attrText) ||
    /\[\s*(?:Fact|Theory|Test|TestMethod)\b[^\]]*\bSkip\s*=/.test(attrText) ||
    /\[\s*Ignore\b/.test(attrText) ||
    /\bmarks\s*=\s*pytest\.mark\.(?:skip|skipif|xfail)\b/.test(attrText);
}

export function isInBodySkipCall(callText: string, lang: SupportedMultiLang): boolean {
  const head = callText.split("(")[0].trim();
  if (lang === "go") return /\bt\.(?:Skip|Skipf|SkipNow)$/.test(head);
  if (lang === "python") return /^(?:pytest\.skip|self\.skipTest|unittest\.skip)$/.test(head);
  if (lang === "java" || lang === "kotlin") return /Assumptions\.assumeTrue$/.test(head) && /\(\s*false\b/.test(callText);
  if (lang === "csharp") return /Assert\.Ignore$/.test(head);
  return false;
}

export function extractMockNode(node: TreeSitterNodeLike, lang: SupportedMultiLang): AstMockNode | undefined {
  const collapsed = node.text.replace(/\s+/g, " ").trim();
  if (lang === "python") {
    const m = /\b(?:unittest\.mock\.)?patch(?:\.object)?\s*\(\s*["']([^"']+)["']/.exec(collapsed);
    if (m) return { kind: "module_mock", target: m[1], line: node.startPosition.row + 1 };
    const m2 = /\bMagicMock\s*\(\s*([^)]*)\)/.exec(collapsed);
    if (m2) return { kind: "spy", target: m2[1].trim() || "MagicMock", line: node.startPosition.row + 1 };
    return undefined;
  }
  if (lang === "java" || lang === "kotlin" || lang === "csharp") {
    const m = /\b(?:Mockito\.)?(?:mock|spy|when|given)\s*\(\s*["']?([A-Za-z0-9_./<>()]+)["']?/.exec(collapsed);
    if (m) return { kind: "spy", target: m[1], line: node.startPosition.row + 1 };
    const m2 = /\bnew\s+Mock<([^>]+)>/.exec(collapsed);
    if (m2) return { kind: "spy", target: m2[1].trim(), line: node.startPosition.row + 1 };
  }
  return undefined;
}

export function mapSymbolNodes(node: TreeSitterNodeLike, lang: SupportedMultiLang): AstSymbolNode[] {
  if (lang === "go" && node.type === "type_declaration") {
    const specs = (node.namedChildren ?? []).filter((c) => c.type === "type_spec");
    const results: AstSymbolNode[] = [];
    for (const spec of specs) {
      const name = spec.childForFieldName?.("name")?.text;
      if (!name) continue;
      const typeNode = spec.childForFieldName?.("type");
      const kind: AstSymbolNode["kind"] = typeNode?.type === "interface_type"
        ? "interface"
        : typeNode?.type === "struct_type"
          ? "class"
          : "type";
      results.push({
        name,
        qualifiedName: name,
        kind,
        exported: /^[A-Z]/.test(name),
        startLine: spec.startPosition.row + 1,
        endLine: spec.endPosition.row + 1,
        startOffset: spec.startIndex,
        endOffset: spec.endIndex
      });
    }
    return results;
  }

  if (lang === "go" && node.type === "type_spec") {
    const name = node.childForFieldName?.("name")?.text;
    if (!name) return [];
    const typeNode = node.childForFieldName?.("type");
    const kind: AstSymbolNode["kind"] = typeNode?.type === "interface_type"
      ? "interface"
      : typeNode?.type === "struct_type"
        ? "class"
        : "type";
    return [{
      name,
      qualifiedName: name,
      kind,
      exported: /^[A-Z]/.test(name),
      startLine: node.startPosition.row + 1,
      endLine: node.endPosition.row + 1,
      startOffset: node.startIndex,
      endOffset: node.endIndex
    }];
  }

  const name = node.childForFieldName?.("name")?.text;
  if (!name) return [];
  let kind: AstSymbolNode["kind"] | undefined;
  if (node.type === "function_definition" || node.type === "function_declaration" || node.type === "function_item") {
    kind = "function";
  } else if (node.type === "method_declaration") {
    kind = "method";
  } else if (node.type === "class_definition" || node.type === "class_declaration" || node.type === "struct_item") {
    kind = "class";
  } else if (node.type === "interface_declaration" || node.type === "trait_item") {
    kind = "interface";
  } else if (node.type === "enum_declaration" || node.type === "enum_item") {
    kind = "enum";
  }
  if (!kind) return [];
  const exported = lang === "go" ? /^[A-Z]/.test(name)
    : lang === "python" ? !name.startsWith("_")
      : /^(?:pub|public)\b/.test(node.text.trim());
  return [{
    name,
    qualifiedName: name,
    kind,
    exported,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    startOffset: node.startIndex,
    endOffset: node.endIndex
  }];
}
