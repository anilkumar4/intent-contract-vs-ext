import crypto from "node:crypto";
import path from "node:path";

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

export interface AstResolveOptions {
  wasmDirs?: string[];
  repoRoot?: string;
  onWarning?: (message: string) => void;
}

const manualAdapters: LanguageAstAdapter[] = [];
const cachedWasmAdapters = new Map<string, LanguageAstAdapter | null>();
let lastTreeSitterWarning: string | undefined;

function cacheKeyForOptions(options?: AstResolveOptions): string {
  const envDir = process.env.INTENT_CONTRACT_TREE_SITTER_WASM_DIR ?? "";
  const repoRoot = options?.repoRoot ? path.resolve(options.repoRoot) : "";
  const dirs = [...(options?.wasmDirs ?? [])].map((d) => path.resolve(d)).sort();
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ repoRoot, envDir, dirs }))
    .digest("hex")
    .slice(0, 16);
}

/**
 * Allows optional runtime plugins (such as lazy-loaded tree-sitter WASM adapters)
 * to register themselves without bloating the default extension bundle.
 * If none are registered or loading fails, detectors gracefully fall back to built-in parsers.
 */
export function registerAstAdapter(adapter: LanguageAstAdapter): void {
  const idx = manualAdapters.findIndex((existing) => existing.id === adapter.id);
  if (idx >= 0) manualAdapters[idx] = adapter;
  else manualAdapters.push(adapter);
}

export function getRegisteredAstAdapters(): readonly LanguageAstAdapter[] {
  const all: LanguageAstAdapter[] = [...manualAdapters];
  for (const cached of cachedWasmAdapters.values()) {
    if (cached && !all.some((a) => a.id === cached.id)) all.push(cached);
  }
  return all;
}

export function invalidateAstAdapterCache(keyPrefix?: string): void {
  if (!keyPrefix) {
    cachedWasmAdapters.clear();
    lastTreeSitterWarning = undefined;
    return;
  }
  for (const key of cachedWasmAdapters.keys()) {
    if (key.startsWith(keyPrefix)) cachedWasmAdapters.delete(key);
  }
}

export function getLastTreeSitterWarning(): string | undefined {
  return lastTreeSitterWarning;
}

export async function tryLoadTreeSitterAdapter(options?: AstResolveOptions): Promise<LanguageAstAdapter | undefined> {
  const key = cacheKeyForOptions(options);
  if (cachedWasmAdapters.has(key)) {
    const cached = cachedWasmAdapters.get(key);
    if (!cached && lastTreeSitterWarning && options?.onWarning) {
      options.onWarning(lastTreeSitterWarning);
    }
    return cached ?? undefined;
  }

  try {
    const { loadTreeSitterWasmAdapter } = await import("./treeSitterAdapter");
    const adapter = await loadTreeSitterWasmAdapter({
      wasmDirs: options?.wasmDirs,
      repoRoot: options?.repoRoot,
      onWarning: (warning) => {
        lastTreeSitterWarning = warning;
        options?.onWarning?.(warning);
      }
    });
    cachedWasmAdapters.set(key, adapter ?? null);
    if (adapter) {
      lastTreeSitterWarning = undefined;
      return adapter;
    }
    return manualAdapters.find((a) => a.id.startsWith("tree-sitter"));
  } catch (err) {
    const msg = `Tree-sitter WASM loader failed; falling back to built-in structural parser: ${err instanceof Error ? err.message : String(err)}`;
    lastTreeSitterWarning = msg;
    options?.onWarning?.(msg);
    cachedWasmAdapters.set(key, null);
    return undefined;
  }
}

export async function resolveAstAdapterForFile(
  file: string,
  options?: AstResolveOptions
): Promise<LanguageAstAdapter | undefined> {
  const registered = manualAdapters.find((adapter) => adapter.supports(file));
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
