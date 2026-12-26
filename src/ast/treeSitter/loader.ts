import fs from "node:fs/promises";
import path from "node:path";
import type { SupportedMultiLang } from "../multiLangAdapter";
import { TreeSitterWasmAdapter } from "./adapter";
import {
  TREE_SITTER_GRAMMAR_FILES,
  type TreeSitterAvailability,
  type TreeSitterParserLike,
  type TreeSitterRuntimeLike
} from "./types";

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
    path.resolve(__dirname, "../../../dist/web-tree-sitter.wasm"),
    path.resolve(__dirname, "../../node_modules/web-tree-sitter/web-tree-sitter.wasm"),
    path.resolve(__dirname, "../../../node_modules/web-tree-sitter/web-tree-sitter.wasm")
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
