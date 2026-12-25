export interface AstSymbolNode {
  name: string;
  qualifiedName: string;
  kind: "function" | "method" | "class" | "interface" | "type" | "enum" | "variable";
  exported: boolean;
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
}

export interface AstImportRef {
  specifier: string;
  line: number;
}

export interface AstAssertionNode {
  line: number;
  target: string;
  matcher: string;
  negated: boolean;
  isAsyncChain: boolean;
  isAwaitedOrReturned: boolean;
  inConditional: boolean;
  inTryCatch: boolean;
  rawText: string;
}

export interface AstMockNode {
  kind: "module_mock" | "spy";
  target: string;
  line: number;
}

export interface AstTestBlock {
  name: string;
  startLine: number;
  endLine: number;
  skipped: boolean;
  focused: boolean;
  assertions: AstAssertionNode[];
  mocks: AstMockNode[];
}

export interface LanguageAstAdapter {
  readonly id: string;
  supports(file: string): boolean;
  extractSymbols(source: string, file: string): AstSymbolNode[];
  extractImports(source: string, file: string): AstImportRef[];
  extractTestBlocks(source: string, file: string): AstTestBlock[];
}

const optionalAdapters: LanguageAstAdapter[] = [];

/**
 * Allows optional runtime plugins (such as lazy-loaded tree-sitter WASM adapters)
 * to register themselves without bloating the default extension bundle.
 * If none are registered or loading fails, detectors gracefully fall back to built-in parsers.
 */
export function registerAstAdapter(adapter: LanguageAstAdapter): void {
  if (!optionalAdapters.some((existing) => existing.id === adapter.id)) {
    optionalAdapters.push(adapter);
  }
}

export function getRegisteredAstAdapters(): readonly LanguageAstAdapter[] {
  return optionalAdapters;
}

export async function tryLoadTreeSitterAdapter(options?: {
  wasmDirs?: string[];
  repoRoot?: string;
}): Promise<LanguageAstAdapter | undefined> {
  // Optional dynamic load hook: never throws in restricted or offline environments.
  try {
    const { loadTreeSitterWasmAdapter } = await import("./treeSitterAdapter");
    const adapter = await loadTreeSitterWasmAdapter(options);
    if (adapter) {
      registerAstAdapter(adapter);
      return adapter;
    }
    return optionalAdapters.find((a) => a.id.startsWith("tree-sitter"));
  } catch {
    return undefined;
  }
}

export async function resolveAstAdapterForFile(
  file: string,
  options?: { wasmDirs?: string[]; repoRoot?: string }
): Promise<LanguageAstAdapter | undefined> {
  const registered = optionalAdapters.find((adapter) => adapter.supports(file));
  if (registered) return registered;
  if (/\.(?:[mc]?[jt]sx?)$/i.test(file)) {
    const { loadTsAstAdapter } = await import("./tsAdapter");
    return loadTsAstAdapter();
  }
  const tsWasm = await tryLoadTreeSitterAdapter(options);
  if (tsWasm?.supports(file)) return tsWasm;
  const { MultiLangStructuralAdapter } = await import("./multiLangAdapter");
  const multi = new MultiLangStructuralAdapter();
  return multi.supports(file) ? multi : undefined;
}
