import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { gitText } from "../git/cli";

export type AgentIntegration = "cursor" | "antigravity" | "claude" | "copilot" | "codex" | "opencode" | "preedit" | "precommit" | "prepush";

const START_MARKER = "<!-- BEGIN INTENT CONTRACT GENERATED RULE -->";
const END_MARKER = "<!-- END INTENT CONTRACT GENERATED RULE -->";

const HOOK_START_MARKER = "# --- BEGIN INTENT CONTRACT GENERATED HOOK ---";
const HOOK_END_MARKER = "# --- END INTENT CONTRACT GENERATED HOOK ---";

export async function configureAgentIntegrations(
  root: string,
  extensionPath: string,
  integrations: AgentIntegration[]
): Promise<string[]> {
  const configured: string[] = [];
  for (const integration of integrations) {
    if (integration === "cursor") {
      await writeMcpConfig(path.join(root, ".cursor", "mcp.json"), serverConfig(extensionPath, root));
      await writeRuleFile(path.join(root, ".cursor", "rules", "intent-contract.mdc"), cursorRule);
      configured.push("Cursor");
    } else if (integration === "antigravity") {
      await writeMcpConfig(path.join(root, ".agents", "mcp_config.json"), serverConfig(extensionPath, root));
      await writeRuleFile(path.join(root, ".agents", "rules", "intent-contract.md"), agentRule);
      configured.push("Google Antigravity");
    } else if (integration === "claude") {
      await writeMcpConfig(path.join(root, ".mcp.json"), serverConfig(extensionPath, root));
      await appendRuleFile(path.join(root, "CLAUDE.md"), agentRule);
      configured.push("Claude Code");
    } else if (integration === "copilot") {
      await writeMcpConfig(path.join(root, ".vscode", "mcp.json"), serverConfig(extensionPath, root), "servers");
      await appendRuleFile(path.join(root, ".github", "copilot-instructions.md"), agentRule);
      configured.push("GitHub Copilot");
    } else if (integration === "codex") {
      await appendRuleFile(path.join(root, "AGENTS.md"), agentRule);
      configured.push("OpenAI Codex CLI (AGENTS.md)");
    } else if (integration === "opencode") {
      await writeRuleFile(path.join(root, ".opencode", "rules", "intent-contract.md"), agentRule);
      configured.push("OpenCode");
    } else if (integration === "preedit") {
      const cliEntry = resolveStableCliPath(extensionPath);
      await installPreEditAdvisoryHook(root, cliEntry);
      configured.push("Claude Code PreToolUse advisory hook");
    } else if (integration === "precommit") {
      const cliEntry = resolveStableCliPath(extensionPath);
      await installPreCommitHook(root, cliEntry);
      configured.push("Git pre-commit hook");
    } else if (integration === "prepush") {
      const cliEntry = resolveStableCliPath(extensionPath);
      await installPrePushHook(root, cliEntry);
      configured.push("Git pre-push hook (blocks git push on contract violations)");
    }
  }
  return configured;
}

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

export async function installPreEditAdvisoryHook(root: string, cliPath: string): Promise<string> {
  const settingsPath = path.join(root, ".claude", "settings.local.json");
  await assertRegularFileOrMissing(settingsPath);
  const existingRaw = await readIfPresent(settingsPath);
  let settings: Record<string, unknown> = {};
  if (existingRaw?.trim()) {
    const parsed = JSON.parse(existingRaw) as unknown;
    if (!isRecord(parsed)) throw new Error("Existing .claude/settings.local.json must contain a JSON object.");
    settings = parsed;
  }
  const hooks = isRecord(settings.hooks) ? { ...settings.hooks } : {};
  const existingPre = Array.isArray(hooks.PreToolUse) ? [...hooks.PreToolUse] : [];
  const nodeExec = process.execPath ? shellQuote(process.execPath) : "node";
  // Claude Code passes hook payload JSON on stdin (tool_input.file_path); exit 2 signals a blocking PreToolUse advisory.
  const extractScript = "let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>{try{const j=JSON.parse(d);const p=(j&&j.tool_input&&j.tool_input.file_path)||process.env.TOOL_INPUT_FILE_PATH||'';process.stdout.write(String(p));}catch{process.stdout.write(process.env.TOOL_INPUT_FILE_PATH||'');}});";
  const commandStr = [
    "sh -c '",
    "NODE_BIN=\"node\"; ",
    "if ! command -v \"$NODE_BIN\" >/dev/null 2>&1; then NODE_BIN=" + nodeExec.replace(/'/g, "'\\''") + "; export ELECTRON_RUN_AS_NODE=1; fi; ",
    "FILE_PATH=$(printf \"%s\" \"$(cat)\" | \"$NODE_BIN\" -e " + shellQuote(extractScript).replace(/'/g, "'\\''") + "); ",
    "if [ -n \"$FILE_PATH\" ] && [ -f .intent/.state.json ]; then ",
    "\"$NODE_BIN\" " + shellQuote(cliPath).replace(/'/g, "'\\''") + " check-path \"$FILE_PATH\"; ",
    "rc=$?; if [ \"$rc\" -eq 1 ]; then exit 2; fi; exit \"$rc\"; fi'"
  ].join("");
  const idx = existingPre.findIndex((entry) => JSON.stringify(entry).includes("check-path"));
  const hookEntry = {
    matcher: "Edit|Write|MultiEdit",
    hooks: [{ type: "command", command: commandStr }]
  };
  if (idx >= 0) {
    existingPre[idx] = hookEntry;
  } else {
    existingPre.push(hookEntry);
  }
  hooks.PreToolUse = existingPre;
  settings.hooks = hooks;
  await fs.mkdir(path.dirname(settingsPath), { recursive: true });
  await fs.writeFile(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
  return settingsPath;
}

export async function installPreCommitHook(root: string, cliPath: string): Promise<void> {
  const hookPath = path.resolve(root, (await gitText(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-commit"])).trim());
  await assertRegularFileOrMissing(hookPath);
  const existing = await readIfPresent(hookPath) ?? "";
  const nodeExec = process.execPath ? shellQuote(process.execPath) : "node";
  const block = [
    HOOK_START_MARKER,
    "if [ -f .intent/.state.json ]; then",
    "  NODE_BIN=\"node\"",
    "  if ! command -v \"$NODE_BIN\" >/dev/null 2>&1; then",
    "    NODE_BIN=" + nodeExec,
    "    export ELECTRON_RUN_AS_NODE=1",
    "  fi",
    "  \"$NODE_BIN\" " + shellQuote(cliPath) + " check --index",
    "  intent_contract_status=$?",
    "  if [ \"$intent_contract_status\" -ne 0 ]; then",
    "    echo \"\" >&2",
    "    echo \"[Intent Contract] Commit BLOCKED: Active contract violations must be resolved or waived.\" >&2",
    "    echo \"Run 'intent-contract check' or inspect VS Code diagnostics for details.\" >&2",
    "    echo \"\" >&2",
    "    exit \"$intent_contract_status\"",
    "  fi",
    "fi",
    HOOK_END_MARKER
  ].join("\n");
  const updated = upsertHookBlock(existing, block);
  await fs.mkdir(path.dirname(hookPath), { recursive: true });
  await fs.writeFile(hookPath, updated, "utf8");
  try {
    await fs.chmod(hookPath, 0o755);
  } catch {
    // chmod is not available for every filesystem used by Windows workspaces.
  }
}

export async function installPrePushHook(root: string, cliPath: string): Promise<void> {
  const hookPath = path.resolve(root, (await gitText(root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push"])).trim());
  await assertRegularFileOrMissing(hookPath);
  const existing = await readIfPresent(hookPath) ?? "";
  const nodeExec = process.execPath ? shellQuote(process.execPath) : "node";
  const block = [
    HOOK_START_MARKER,
    "if [ -f .intent/.state.json ]; then",
    "  NODE_BIN=\"node\"",
    "  if ! command -v \"$NODE_BIN\" >/dev/null 2>&1; then",
    "    NODE_BIN=" + nodeExec,
    "    export ELECTRON_RUN_AS_NODE=1",
    "  fi",
    "  while IFS=' ' read -r local_ref local_sha remote_ref remote_sha; do",
    "    case \"$local_sha\" in *[!0]*) ;; *) continue ;; esac",
    "    \"$NODE_BIN\" " + shellQuote(cliPath) + " check --revision \"$local_sha\"",
    "    intent_contract_status=$?",
    "    if [ \"$intent_contract_status\" -ne 0 ]; then",
    "      echo \"\" >&2",
    "      echo \"======================================================================\" >&2",
    "      echo \" [Intent Contract] Git push BLOCKED!\" >&2",
    "      echo \" Active contract violations were detected in pushed revision $local_sha.\" >&2",
    "      echo \" Resolve error findings or obtain an authorized waiver before pushing.\" >&2",
    "      echo \" Run 'intent-contract check' or inspect VS Code diagnostics for details.\" >&2",
    "      echo \"======================================================================\" >&2",
    "      echo \"\" >&2",
    "      exit \"$intent_contract_status\"",
    "    fi",
    "  done",
    "fi",
    HOOK_END_MARKER
  ].join("\n");
  const updated = upsertHookBlock(existing, block);
  await fs.mkdir(path.dirname(hookPath), { recursive: true });
  await fs.writeFile(hookPath, updated, "utf8");
  try {
    await fs.chmod(hookPath, 0o755);
  } catch {
    // chmod is not available for every filesystem used by Windows workspaces.
  }
}

export function serverConfig(extensionPath: string, workspace: string): Record<string, unknown> {
  const unversionedPath = extensionPath.replace(/-\d+\.\d+\.\d+.*$/, "");
  const serverPath = ensureStableMcpLauncher(unversionedPath, extensionPath);
  const nodeBinary = process.execPath ? process.execPath : "node";
  const env: Record<string, string> = {};
  if (process.versions?.["electron"]) {
    env["ELECTRON_RUN_AS_NODE"] = "1";
  }
  return {
    command: nodeBinary,
    args: [serverPath, "--workspace", workspace],
    ...(Object.keys(env).length > 0 ? { env } : {})
  };
}

export function resolveStableCliPath(extensionPath: string): string {
  const unversionedPath = extensionPath.replace(/-\d+\.\d+\.\d+.*$/, "");
  return ensureStableCliLauncher(unversionedPath, extensionPath);
}

export function compareSemverDirNames(a: string, b: string): number {
  const parseVer = (name: string): { core: number[]; pre: string | undefined } => {
    const match = /-(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(name);
    if (!match) return { core: [0, 0, 0], pre: undefined };
    return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] };
  };
  const va = parseVer(a);
  const vb = parseVer(b);
  for (let i = 0; i < 3; i += 1) {
    if (va.core[i] !== vb.core[i]) return vb.core[i] - va.core[i];
  }
  // Stable release ranks higher than prerelease of the same core version.
  if (!va.pre && vb.pre) return -1;
  if (va.pre && !vb.pre) return 1;
  if (va.pre && vb.pre) return vb.pre.localeCompare(va.pre, undefined, { numeric: true });
  return b.localeCompare(a);
}

export function ensureStableCliLauncher(unversionedPath: string, extensionPath: string): string {
  const launcherPath = path.join(unversionedPath, "dist", "cli-launcher.js");
  const directCli = path.join(extensionPath, "dist", "cli.js");
  if (unversionedPath === extensionPath) {
    return directCli;
  }
  try {
    fsSync.mkdirSync(path.join(unversionedPath, "dist"), { recursive: true });
    const launcherScript = buildStableLauncherScript(extensionPath, "cli.js", "runCli");
    fsSync.writeFileSync(launcherPath, launcherScript, "utf8");
    return launcherPath;
  } catch {
    return fsSync.existsSync(launcherPath) ? launcherPath : directCli;
  }
}

export function ensureStableMcpLauncher(unversionedPath: string, extensionPath: string): string {
  const serverPath = path.join(unversionedPath, "dist", "mcp-server.js");
  if (unversionedPath === extensionPath) {
    return serverPath;
  }
  try {
    fsSync.mkdirSync(path.join(unversionedPath, "dist"), { recursive: true });
    const launcherScript = buildStableLauncherScript(extensionPath, "mcp-server.js", "runMcpServer");
    fsSync.writeFileSync(serverPath, launcherScript, "utf8");
    return serverPath;
  } catch {
    const fallback = path.join(extensionPath, "dist", "mcp-server.js");
    return fsSync.existsSync(serverPath) ? serverPath : fallback;
  }
}

function buildStableLauncherScript(extensionPath: string, entryFile: "mcp-server.js" | "cli.js", exportedFn: "runMcpServer" | "runCli"): string {
  const fallbackTarget = JSON.stringify(path.join(extensionPath, "dist", entryFile));
  const invokeBlock = exportedFn === "runMcpServer"
    ? [
      "    if (typeof mod.runMcpServer === \"function\") {",
      "      const ws = typeof mod.workspaceArgument === \"function\" ? mod.workspaceArgument(process.argv.slice(2)) : undefined;",
      "      void mod.runMcpServer(ws).catch((err) => {",
      "        process.stderr.write(\"[Intent Contract MCP Launcher] \" + (err ? err.message : String(err)) + \"\\n\");",
      "        process.exit(1);",
      "      });",
      "      return;",
      "    }"
    ].join("\n")
    : [
      "    if (typeof mod.runCli === \"function\") {",
      "      void mod.runCli(process.argv.slice(2)).then((code) => {",
      "        process.exitCode = code;",
      "      }).catch((err) => {",
      "        process.stderr.write(\"intent-contract: \" + (err ? err.message : String(err)) + \"\\n\");",
      "        process.exitCode = 2;",
      "      });",
      "      return;",
      "    }"
    ].join("\n");

  return [
    "#!/usr/bin/env node",
    "// Generated by Intent Contract - stable launcher that survives extension updates",
    "\"use strict\";",
    "const fs = require(\"node:fs\");",
    "const path = require(\"node:path\");",
    "function cmpSemver(a, b) {",
    "  const parse = (n) => { const m = /-(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?/.exec(n); return m ? { c: [+m[1], +m[2], +m[3]], p: m[4] } : { c: [0,0,0] }; };",
    "  const va = parse(a), vb = parse(b);",
    "  for (let i = 0; i < 3; i++) if (va.c[i] !== vb.c[i]) return vb.c[i] - va.c[i];",
    "  if (!va.p && vb.p) return -1; if (va.p && !vb.p) return 1;",
    "  return va.p && vb.p ? vb.p.localeCompare(va.p, undefined, { numeric: true }) : b.localeCompare(a);",
    "}",
    "function resolveTarget() {",
    "  const extensionBase = path.dirname(__dirname);",
    "  const extensionsDir = path.dirname(extensionBase);",
    "  const baseName = path.basename(extensionBase);",
    "  try {",
    "    const entries = fs.readdirSync(extensionsDir, { withFileTypes: true });",
    "    const candidates = [];",
    "    for (const entry of entries) {",
    `      if (entry.isDirectory() && entry.name.startsWith(baseName + "-")) {`,
    `        const candidate = path.join(extensionsDir, entry.name, "dist", ${JSON.stringify(entryFile)});`,
    "        if (fs.existsSync(candidate) && candidate !== __filename) candidates.push({ name: entry.name, path: candidate });",
    "      }",
    "    }",
    "    candidates.sort((a, b) => cmpSemver(a.name, b.name));",
    "    if (candidates.length > 0) return candidates[0].path;",
    "  } catch {}",
    `  const fallback = ${fallbackTarget};`,
    "  return fs.existsSync(fallback) ? fallback : null;",
    "}",
    "function main() {",
    "  const target = resolveTarget();",
    `  if (!target) { console.error("[Intent Contract Launcher] Could not locate installed ${entryFile}"); process.exit(1); }`,
    "  try {",
    "    const mod = require(target);",
    invokeBlock,
    "  } catch {}",
    "  const cp = require(\"node:child_process\");",
    "  const child = cp.spawn(process.execPath, [target, ...process.argv.slice(2)], { stdio: \"inherit\", env: process.env });",
    "  child.on(\"exit\", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));",
    "}",
    "main();"
  ].join("\n") + "\n";
}

function upsertHookBlock(source: string, block: string): string {
  let start = source.indexOf(HOOK_START_MARKER);
  let end = -1;
  let markerLen = HOOK_END_MARKER.length;
  if (start >= 0) {
    end = source.indexOf(HOOK_END_MARKER, start + HOOK_START_MARKER.length);
  } else {
    start = source.indexOf(START_MARKER);
    if (start >= 0) {
      end = source.indexOf(END_MARKER, start + START_MARKER.length);
      markerLen = END_MARKER.length;
    }
  }

  let result: string;
  if (start >= 0 && end >= start) {
    const after = end + markerLen;
    result = source.slice(0, start) + block + source.slice(after);
  } else {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    if (lines[0]?.startsWith("#!")) {
      lines.splice(1, 0, block, "");
      result = lines.join("\n");
    } else {
      result = "#!/bin/sh\n" + block + "\n" + source;
    }
  }
  return result.endsWith("\n") ? result : result + "\n";
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function readIfPresent(filePath: string): Promise<string | undefined> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

async function assertRegularFileOrMissing(filePath: string): Promise<void> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink()) throw new Error("Refusing to overwrite a symbolic link: " + filePath);
    if (!stat.isFile()) throw new Error("Expected a regular file: " + filePath);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

const agentRule = "When an Intent Contract is active (.intent/.state.json exists), you MUST call get_active_contract before editing files and verify_intent_contract before finishing your task. Do not finish with unresolved error findings.";
const cursorRule = "---\ndescription: Check Intent Contract boundaries before and after changes\nalwaysApply: true\n---\n\n" +
  START_MARKER + "\n" + agentRule + "\n" + END_MARKER + "\n";
