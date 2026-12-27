import path from "node:path";
import { multiLangForFile } from "../../ast/multiLangAdapter";
import { loadTypeScriptApi } from "../../util/typescriptLoader";
import type { Contract, FileChange, Finding } from "../types";
import { compareGraphql, compareOpenApi, compareProto } from "./schemas";
import { compareMultiLangExports, compareTsExports } from "./tsExports";

const JS_TS_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"]);

export async function detectApiBreakingChanges(changes: FileChange[], contract: Contract): Promise<Finding[]> {
  if (!contract.forbid.includes("api_breaking_changes")) return [];
  const findings: Finding[] = [];
  let tsApi: typeof import("typescript") | undefined;

  for (const change of changes) {
    if (change.status === "A" || change.beforeContent === undefined) continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    const afterContent = change.status === "D" ? "" : (change.afterContent ?? "");
    const base = path.posix.basename(file).toLowerCase();
    const ext = path.posix.extname(file).toLowerCase();

    if (/(?:^|\.)(?:openapi|swagger)\.(?:ya?ml|json)$/i.test(base)) {
      findings.push(...compareOpenApi(file, change.beforeContent, afterContent));
      continue;
    }
    if (ext === ".graphql" || ext === ".gql") {
      findings.push(...compareGraphql(file, change.beforeContent, afterContent));
      continue;
    }
    if (ext === ".proto") {
      findings.push(...compareProto(file, change.beforeContent, afterContent));
      continue;
    }
    if (JS_TS_EXTS.has(ext) && !/\.(?:test|spec)\./i.test(base)) {
      if (!tsApi) tsApi = await loadTypeScriptApi();
      findings.push(...compareTsExports(file, change.beforeContent, afterContent, tsApi));
      continue;
    }
    const lang = multiLangForFile(file);
    if (lang && !/(?:^|\/)(?:__tests__|tests?)\/|(?:\.test|_test)\./i.test(file)) {
      findings.push(...compareMultiLangExports(file, change.beforeContent, afterContent));
    }
  }
  return findings;
}
