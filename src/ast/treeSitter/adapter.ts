import type {
  AstAssertionNode,
  AstImportRef,
  AstMockNode,
  AstSymbolNode,
  AstTestBlock,
  LanguageAstAdapter
} from "../adapter";
import { multiLangForFile, MultiLangStructuralAdapter, type SupportedMultiLang } from "../multiLangAdapter";
import {
  collectDecoratorsText,
  extractMockNode,
  isInBodySkipCall,
  isSkipAttribute,
  leadingAttributeLines,
  mapSymbolNodes
} from "./symbols";
import type { TreeSitterNodeLike, TreeSitterRuntimeLike } from "./types";

/**
 * Real pluggable web-tree-sitter WASM adapter supporting Python, Go, Java, Kotlin,
 * C#, and Rust whenever a user/org supplies local .wasm grammar packs (zero CDN,
 * zero 52 MB default VSIX bloat). Gracefully delegates to MultiLangStructuralAdapter
 * for any language whose .wasm file is unavailable.
 */
export class TreeSitterWasmAdapter implements LanguageAstAdapter {
  public readonly id = "tree-sitter-wasm";
  private readonly fallback = new MultiLangStructuralAdapter();
  private readonly languages = new Map<SupportedMultiLang, unknown>();
  private readonly runtime: TreeSitterRuntimeLike;

  constructor(runtime: TreeSitterRuntimeLike, languages: Map<SupportedMultiLang, unknown>) {
    this.runtime = runtime;
    for (const [k, v] of languages) this.languages.set(k, v);
  }

  public get loadedLanguages(): SupportedMultiLang[] {
    return [...this.languages.keys()].sort();
  }

  public supports(file: string): boolean {
    const lang = multiLangForFile(file);
    return Boolean(lang && this.languages.has(lang));
  }

  public extractSymbols(source: string, file: string): AstSymbolNode[] {
    const lang = multiLangForFile(file);
    if (!lang || !this.languages.has(lang)) return this.fallback.extractSymbols(source, file);
    const tree = this.parseWith(lang, source);
    if (!tree) return this.fallback.extractSymbols(source, file);
    try {
      const symbols: AstSymbolNode[] = [];
      const walk = (node: TreeSitterNodeLike): void => {
        const mapped = mapSymbolNodes(node, lang);
        if (mapped.length > 0) {
          symbols.push(...mapped);
          if (lang === "go" && node.type === "type_declaration") return;
        }
        for (const child of node.namedChildren ?? []) walk(child);
      };
      walk(tree.rootNode);
      return symbols.length > 0 ? symbols : this.fallback.extractSymbols(source, file);
    } finally {
      tree.delete?.();
    }
  }

  public extractImports(source: string, file: string): AstImportRef[] {
    const lang = multiLangForFile(file);
    if (!lang || !this.languages.has(lang)) return this.fallback.extractImports(source, file);
    const tree = this.parseWith(lang, source);
    if (!tree) return this.fallback.extractImports(source, file);
    try {
      const refs: AstImportRef[] = [];
      const walk = (node: TreeSitterNodeLike): void => {
        if (/import|using_directive|use_declaration/.test(node.type)) {
          const spec = node.text
            .replace(/^(?:global\s+)?(?:import|from|using|use)\s+(?:static\s+)?/, "")
            .replace(/\s+import\s+.*$/, "")
            .replace(/;$/, "")
            .replace(/^["']|["']$/g, "")
            .trim();
          if (spec) refs.push({ specifier: spec, line: node.startPosition.row + 1 });
        }
        for (const child of node.namedChildren ?? []) walk(child);
      };
      walk(tree.rootNode);
      return refs;
    } finally {
      tree.delete?.();
    }
  }

  public extractTestBlocks(source: string, file: string): AstTestBlock[] {
    const lang = multiLangForFile(file);
    if (!lang || !this.languages.has(lang)) return this.fallback.extractTestBlocks(source, file);
    const tree = this.parseWith(lang, source);
    if (!tree) return this.fallback.extractTestBlocks(source, file);
    try {
      const blocks: AstTestBlock[] = [];
      const sourceLines = source.split(/\r?\n/);
      const walk = (node: TreeSitterNodeLike, prevDecorators: string[] = []): void => {
        if (/^(?:function_definition|function_declaration|method_declaration|function_item)$/.test(node.type)) {
          const name = node.childForFieldName?.("name")?.text ?? "";
          const headerDecorators = collectDecoratorsText(sourceLines, node.startPosition.row, prevDecorators);
          const combinedAttr = `${headerDecorators}\n${leadingAttributeLines(node.text)}`;
          const isTest = (lang === "python" && name.startsWith("test_")) ||
            (lang === "go" && name.startsWith("Test")) ||
            /@(?:Test|ParameterizedTest)\b|#\[\s*(?:tokio::)?test\b|\[\s*(?:Fact|Theory|Test|TestMethod)\b/.test(combinedAttr);
          if (isTest && name) {
            blocks.push(extractBlockFromNode(node, lang, name, combinedAttr, headerDecorators));
            return;
          }
        }
        const childDecorators = node.type === "decorated_definition"
          ? (node.namedChildren ?? []).filter((c) => c.type === "decorator").map((c) => c.text)
          : [];
        for (const child of node.namedChildren ?? []) walk(child, childDecorators);
      };
      walk(tree.rootNode);
      return blocks.length > 0 ? blocks : this.fallback.extractTestBlocks(source, file);
    } finally {
      tree.delete?.();
    }
  }

  private parseWith(lang: SupportedMultiLang, source: string): { rootNode: TreeSitterNodeLike; delete?: () => void } | undefined {
    const language = this.languages.get(lang);
    if (!language) return undefined;
    const parser = new this.runtime();
    try {
      parser.setLanguage(language);
      return parser.parse(source);
    } catch {
      return undefined;
    } finally {
      parser.delete?.();
    }
  }
}

function extractBlockFromNode(
  node: TreeSitterNodeLike,
  lang: SupportedMultiLang,
  name: string,
  combinedAttr: string,
  headerDecorators: string
): AstTestBlock {
  const assertions: AstAssertionNode[] = [];
  const mocks: AstMockNode[] = [];
  const seenAssertions = new Set<string>();
  const seenMocks = new Set<string>();
  let skipped = isSkipAttribute(combinedAttr);
  let focused = false;

  const walkBody = (inner: TreeSitterNodeLike, inCond: boolean, inTry: boolean): void => {
    const nextCond = inCond || /if_statement|switch_statement|match_expression/.test(inner.type);
    const nextTry = inTry || /try_statement/.test(inner.type);

    if (/call_expression|invocation_expression|call$/.test(inner.type)) {
      if (isInBodySkipCall(inner.text, lang)) skipped = true;
      const mock = extractMockNode(inner, lang);
      if (mock) {
        const mKey = `${mock.line}:${mock.kind}:${mock.target}`;
        if (!seenMocks.has(mKey)) {
          seenMocks.add(mKey);
          mocks.push(mock);
        }
      }
    }

    if (/assert_statement|call_expression|invocation_expression|macro_invocation/.test(inner.type)) {
      const collapsed = inner.text.replace(/\s+/g, " ").trim();
      const match = /\b(assert_eq!|assert_ne!|assert!|assert[A-Z]\w*|pytest\.raises|t\.(?:Error|Fatal)\w*|Assert\.\w+|Should\(\)\.\w+|assert)\b/.exec(collapsed);
      const isRealAssert = match && (
        match[1] !== "assert" ||
        inner.type === "assert_statement" ||
        /^assert\s*[\s(]/.test(collapsed)
      );
      if (match && isRealAssert) {
        const hasChildAssert = (inner.namedChildren ?? []).some((c) =>
          /assert_statement|call_expression|invocation_expression|macro_invocation/.test(c.type) &&
          /\b(assert_eq!|assert_ne!|assert!|assert[A-Z]\w*|pytest\.raises|t\.(?:Error|Fatal)\w*|Assert\.\w+|Should\(\)\.\w+|assert)\b/.test(c.text)
        );
        if (!hasChildAssert) {
          const line = inner.startPosition.row + 1;
          const aKey = `${line}:${match[1]}`;
          if (!seenAssertions.has(aKey)) {
            seenAssertions.add(aKey);
            assertions.push({
              line,
              target: collapsed,
              matcher: match[1],
              negated: /(?:Not|False|Ne|!=)/.test(match[1]),
              isAsyncChain: false,
              isAwaitedOrReturned: false,
              inConditional: nextCond,
              inTryCatch: nextTry,
              rawText: collapsed
            });
          }
        }
      }
    }
    if (/@(?:Focus|Only)\b/.test(headerDecorators)) focused = true;
    for (const child of inner.namedChildren ?? []) walkBody(child, nextCond, nextTry);
  };
  walkBody(node, false, false);
  return {
    name,
    startLine: node.startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    skipped,
    focused,
    assertions,
    mocks
  };
}
