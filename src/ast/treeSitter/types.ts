import type { SupportedMultiLang } from "../multiLangAdapter";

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
