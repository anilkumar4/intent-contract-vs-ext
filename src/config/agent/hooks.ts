import fs from "node:fs/promises";
import path from "node:path";
import { gitText } from "../../git/cli";
import { END_MARKER, START_MARKER, assertRegularFileOrMissing, isRecord, readIfPresent } from "./fsHelpers";

const HOOK_START_MARKER = "# --- BEGIN INTENT CONTRACT GENERATED HOOK ---";
const HOOK_END_MARKER = "# --- END INTENT CONTRACT GENERATED HOOK ---";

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
