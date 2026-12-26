import fs from "node:fs/promises";
import path from "node:path";
import type {
  AstAssertionNode,
  AstImportRef,
  AstMockNode,
  AstSymbolNode,
  AstTestBlock,
  LanguageAstAdapter
} from "./adapter";
import { multiLangForFile, MultiLangStructuralAdapter, type SupportedMultiLang } from "./multiLangAdapter";

export interface TreeSitterNodeLike {
  type: string;
  text: string;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  startIndex: number;
  endIndex: number;
  namedChildren?: TreeSitterNodeLike[];
  childForFieldName?: (name: string) => TreeSitterNodeLike | null;
}

export interface TreeSitterParserLike {
  setLanguage(language: unknown): void;
  parse(source: string): { rootNode: TreeSitterNodeLike; delete?: () => void };
  delete?: () => void;
}

export interface TreeSitterRuntimeLike {
  init(options?: { locateFile?: (file: string) => string }): Promise<void>;
  Language: {
    load(wasmPath: string): Promise<unknown>;
  };
  new (): TreeSitterParserLike;
}

export type TreeSitterLoadStatus = "loaded" | "missing_grammars" | "missing_runtime" | "load_error";

export interface TreeSitterAvailability {
  status: TreeSitterLoadStatus;
  grammarPaths: Map<SupportedMultiLang, string>;
  warning?: string;
}

export const TREE_SITTER_GRAMMAR_FILES: Record<SupportedMultiLang, string> = {
  python: "tree-sitter-python.wasm",
  go: "tree-sitter-go.wasm",
  java: "tree-sitter-java.wasm",
  kotlin: "tree-sitter-kotlin.wasm",
  csharp: "tree-sitter-c_sharp.wasm",
  rust: "tree-sitter-rust.wasm"
};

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
                const callText = inner.text;
                if (isInBodySkipCall(callText, lang)) {
                  skipped = true;
                }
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
            blocks.push({
              name,
              startLine: node.startPosition.row + 1,
              endLine: node.endPosition.row + 1,
              skipped,
              focused,
              assertions,
              mocks
            });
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

function collectDecoratorsText(sourceLines: string[], row: number, childDecorators: string[]): string {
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

function leadingAttributeLines(nodeText: string): string {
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

function isSkipAttribute(attrText: string): boolean {
  return /@(?:Disabled|Ignore)\b/.test(attrText) ||
    /@(?:pytest\.mark\.|unittest\.)?(?:skip|skipif|skipIf|xfail)\b/.test(attrText) ||
    /#\[\s*ignore\b/.test(attrText) ||
    /\[\s*(?:Fact|Theory|Test|TestMethod)\b[^\]]*\bSkip\s*=/.test(attrText) ||
    /\[\s*Ignore\b/.test(attrText) ||
    /\bmarks\s*=\s*pytest\.mark\.(?:skip|skipif|xfail)\b/.test(attrText);
}

function isInBodySkipCall(callText: string, lang: SupportedMultiLang): boolean {
  const head = callText.split("(")[0].trim();
  if (lang === "go") return /\bt\.(?:Skip|Skipf|SkipNow)$/.test(head);
  if (lang === "python") return /^(?:pytest\.skip|self\.skipTest|unittest\.skip)$/.test(head);
  if (lang === "java" || lang === "kotlin") return /Assumptions\.assumeTrue$/.test(head) && /\(\s*false\b/.test(callText);
  if (lang === "csharp") return /Assert\.Ignore$/.test(head);
  return false;
}

function extractMockNode(node: TreeSitterNodeLike, lang: SupportedMultiLang): AstMockNode | undefined {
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

function mapSymbolNodes(node: TreeSitterNodeLike, lang: SupportedMultiLang): AstSymbolNode[] {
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

export async function discoverWasmGrammarPaths(candidateDirs: string[]): Promise<Map<SupportedMultiLang, string>> {
  const found = new Map<SupportedMultiLang, string>();
  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const [lang, fileName] of Object.entries(TREE_SITTER_GRAMMAR_FILES) as Array<[SupportedMultiLang, string]>) {
      if (found.has(lang)) continue;
      const fullPath = path.join(dir, fileName);
      try {
        await fs.access(fullPath);
        found.set(lang, fullPath);
      } catch {
        continue;
      }
    }
  }
  return found;
}

export async function resolveBundledTreeSitterWasmPath(): Promise<string | undefined> {
  const candidates = [
    path.join(__dirname, "web-tree-sitter.wasm"),
    path.resolve(__dirname, "../../dist/web-tree-sitter.wasm"),
    path.resolve(__dirname, "../../node_modules/web-tree-sitter/web-tree-sitter.wasm")
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function normalizeTreeSitterRuntime(mod: unknown): TreeSitterRuntimeLike | undefined {
  const rec = mod as Record<string, unknown> | null;
  if (!rec) return undefined;
  // Modern web-tree-sitter (>= 0.25): named exports { Parser, Language }
  const ParserCtor = (rec.Parser ?? rec.default) as (Record<string, unknown> & (new () => TreeSitterParserLike)) | undefined;
  const LanguageObj = (rec.Language ?? ParserCtor?.Language) as { load(wasmPath: string): Promise<unknown> } | undefined;
  if (typeof ParserCtor !== "function" || typeof (ParserCtor as { init?: unknown }).init !== "function" || typeof LanguageObj?.load !== "function") {
    return undefined;
  }
  const initFn = (ParserCtor as unknown as { init: (opts?: { locateFile?: (file: string) => string }) => Promise<void> }).init.bind(ParserCtor);
  const adapted = class extends (ParserCtor as new () => TreeSitterParserLike) {
    public static init(options?: { locateFile?: (file: string) => string }): Promise<void> {
      return initFn(options);
    }
    public static Language = LanguageObj;
  };
  return adapted as unknown as TreeSitterRuntimeLike;
}

export async function installLocalGrammars(
  repoRoot: string,
  sourceDir: string
): Promise<{ installed: SupportedMultiLang[]; missing: SupportedMultiLang[]; targetDir: string }> {
  const targetDir = path.join(repoRoot, ".intent", "grammars");
  await fs.mkdir(targetDir, { recursive: true });
  const installed: SupportedMultiLang[] = [];
  const missing: SupportedMultiLang[] = [];
  for (const [lang, fileName] of Object.entries(TREE_SITTER_GRAMMAR_FILES) as Array<[SupportedMultiLang, string]>) {
    const src = path.join(path.resolve(sourceDir), fileName);
    const dst = path.join(targetDir, fileName);
    try {
      await fs.access(src);
      await fs.copyFile(src, dst);
      installed.push(lang);
    } catch {
      missing.push(lang);
    }
  }
  return { installed, missing, targetDir };
}

export async function probeTreeSitterAvailability(options: {
  wasmDirs?: string[];
  repoRoot?: string;
} = {}): Promise<TreeSitterAvailability> {
  const candidateDirs = [
    ...(options.wasmDirs ?? []),
    process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR ?? "",
    ...(options.repoRoot ? [
      path.join(options.repoRoot, ".intent", "grammars"),
      path.join(options.repoRoot, "node_modules", "tree-sitter-wasms", "out")
    ] : [])
  ].filter(Boolean);

  const grammarPaths = await discoverWasmGrammarPaths(candidateDirs);
  if (grammarPaths.size === 0) {
    const explicitConfigured = Boolean((options.wasmDirs && options.wasmDirs.length > 0) || process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR);
    return {
      status: "missing_grammars",
      grammarPaths,
      warning: explicitConfigured
        ? `No tree-sitter .wasm grammar files found in configured directories (${candidateDirs.join(", ")}). Run "intent-contract grammars install --from <dir>" to populate .intent/grammars, or use the built-in structural parser.`
        : undefined
    };
  }
  return { status: "loaded", grammarPaths };
}

export async function loadTreeSitterWasmAdapter(options: {
  wasmDirs?: string[];
  repoRoot?: string;
  runtimeLoader?: () => Promise<TreeSitterRuntimeLike>;
  onWarning?: (message: string) => void;
} = {}): Promise<TreeSitterWasmAdapter | undefined> {
  const probe = await probeTreeSitterAvailability(options);
  if (probe.grammarPaths.size === 0) {
    if (probe.warning) options.onWarning?.(probe.warning);
    return undefined;
  }

  let runtime: TreeSitterRuntimeLike;
  try {
    if (options.runtimeLoader) {
      runtime = await options.runtimeLoader();
    } else {
      const mod = await import("web-tree-sitter");
      const normalized = normalizeTreeSitterRuntime(mod);
      if (!normalized) throw new Error("Unsupported web-tree-sitter module export shape.");
      runtime = normalized;
    }
    const bundledWasm = await resolveBundledTreeSitterWasmPath();
    await runtime.init(bundledWasm ? { locateFile: () => bundledWasm } : undefined);
  } catch (err) {
    options.onWarning?.(
      `Tree-sitter WASM grammars were found, but the bundled "web-tree-sitter" runtime failed to initialize (${err instanceof Error ? err.message : String(err)}). Falling back to the built-in structural parser.`
    );
    return undefined;
  }

  const loaded = new Map<SupportedMultiLang, unknown>();
  const failedLangs: SupportedMultiLang[] = [];
  for (const [lang, wasmPath] of probe.grammarPaths) {
    try {
      loaded.set(lang, await runtime.Language.load(wasmPath));
    } catch {
      failedLangs.push(lang);
      continue;
    }
  }
  if (failedLangs.length > 0) {
    options.onWarning?.(
      `Failed to load tree-sitter grammar(s) for: ${failedLangs.join(", ")}. Falling back to built-in structural parser for those languages.`
    );
  }
  if (loaded.size === 0) return undefined;
  return new TreeSitterWasmAdapter(runtime, loaded);
}
