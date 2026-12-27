import type * as ts from "typescript";

export type TypeScriptApi = typeof ts;

let cachedTs: TypeScriptApi | undefined;

/**
 * Loads the TypeScript Compiler API safely across both unbundled TS/Vitest execution
 * and esbuild CJS bundles where externalized `import("./typescript.js")` places CJS
 * exports under `.default`.
 */
export async function loadTypeScriptApi(): Promise<TypeScriptApi> {
  if (!cachedTs) {
    const mod = await import("typescript") as TypeScriptApi & { default?: TypeScriptApi };
    cachedTs = mod.sys ? mod : (mod.default ?? mod);
  }
  return cachedTs;
}
