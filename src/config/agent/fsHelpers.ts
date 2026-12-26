import fs from "node:fs/promises";
import path from "node:path";

export const START_MARKER = "<!-- BEGIN INTENT CONTRACT GENERATED RULE -->";
export const END_MARKER = "<!-- END INTENT CONTRACT GENERATED RULE -->";

export function mergeMcpConfig(source: string | undefined, config: Record<string, unknown>, serversKey = "mcpServers"): string {
  let value: Record<string, unknown> = {};
  if (source?.trim()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      throw new Error("Existing MCP config is not valid JSON: " + (error instanceof Error ? error.message : String(error)));
    }
    if (!isRecord(parsed)) throw new Error("Existing MCP config must contain a JSON object.");
    value = parsed;
  }
  const currentServers = value[serversKey];
  if (currentServers !== undefined && !isRecord(currentServers)) {
    throw new Error(`Existing MCP config field ${serversKey} must be a JSON object.`);
  }
  const servers = { ...(isRecord(currentServers) ? currentServers : {}), "intent-contract": config };
  return JSON.stringify({ ...value, [serversKey]: servers }, null, 2) + "\n";
}

export function upsertMarkedRule(source: string, rule: string): string {
  const block = START_MARKER + "\n" + rule.trim() + "\n" + END_MARKER;
  const start = source.indexOf(START_MARKER);
  const end = source.indexOf(END_MARKER);
  if (start >= 0 && end >= start) {
    const after = end + END_MARKER.length;
    return source.slice(0, start) + block + source.slice(after);
  }
  const separator = source.length === 0 || source.endsWith("\n") ? "" : "\n";
  return source + separator + (source.length === 0 ? "" : "\n") + block + "\n";
}

export async function writeMcpConfig(filePath: string, config: Record<string, unknown>, serversKey?: string): Promise<void> {
  await assertRegularFileOrMissing(filePath);
  const source = await readIfPresent(filePath);
  const key = serversKey ?? (filePath.replace(/\\/g, "/").includes(".vscode/mcp.json") ? "servers" : "mcpServers");
  const merged = mergeMcpConfig(source, config, key);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, merged, "utf8");
}

export async function writeRuleFile(filePath: string, rule: string): Promise<void> {
  await assertRegularFileOrMissing(filePath);
  let source = await readIfPresent(filePath) ?? "";
  if (filePath.endsWith(".mdc") && !source.startsWith("---")) {
    source = "---\ndescription: Intent Contract boundaries\nalwaysApply: true\n---\n\n" + source;
  }
  const next = upsertMarkedRule(source, rule);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, next, "utf8");
}

export async function appendRuleFile(filePath: string, rule: string): Promise<void> {
  await assertRegularFileOrMissing(filePath);
  const source = await readIfPresent(filePath) ?? "";
  const next = upsertMarkedRule(source, rule);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, next, "utf8");
}

export async function readIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function assertRegularFileOrMissing(filePath: string): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) throw new Error("Refusing to overwrite a symbolic link: " + filePath);
    if (!stat.isFile()) throw new Error("Expected a regular file: " + filePath);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
