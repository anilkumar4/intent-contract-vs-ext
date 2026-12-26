#!/usr/bin/env node
import path from "node:path";
import packageManifest from "../../package.json";
import { ContractEngine } from "../core/engine";
import { findRepositoryRoot } from "../git/cli";
import { runMcpServer } from "../mcp/server";
import { runCoreCommand } from "./runner/commandsCore";
import { runGovernanceCommand } from "./runner/commandsGovernance";
import { runQaAndToolsCommand } from "./runner/commandsQa";
import { writeUsage } from "./runner/io";

export async function runCli(argv: string[], workingDirectory = process.cwd()): Promise<number> {
  const engine = new ContractEngine();
  const filtered = [...argv];
  let workspace = workingDirectory;
  const wsEqIndex = filtered.findIndex((arg) => arg.startsWith("--workspace="));
  const wsIndex = filtered.indexOf("--workspace");
  if (wsEqIndex >= 0) {
    const value = filtered[wsEqIndex].slice("--workspace=".length).trim();
    if (!value) { process.stderr.write("intent-contract: --workspace requires a value.\n"); return 2; }
    workspace = path.resolve(workingDirectory, value);
    filtered.splice(wsEqIndex, 1);
  } else if (wsIndex >= 0) {
    const value = filtered[wsIndex + 1];
    if (!value || value.startsWith("-")) { process.stderr.write("intent-contract: --workspace requires a value.\n"); return 2; }
    workspace = path.resolve(workingDirectory, value);
    filtered.splice(wsIndex, 2);
  }

  const command = filtered[0];
  if (command === "--version" || command === "-v") { process.stdout.write(`${packageManifest.version}\n`); return 0; }
  if (!command || command === "--help" || command === "-h") { writeUsage(); return command ? 0 : 2; }
  if (filtered.includes("--help") || filtered.includes("-h")) { writeUsage(); return 0; }

  try {
    const root = await findRepositoryRoot(workspace);
    if (command === "mcp") { await runMcpServer(root); return 0; }
    const core = await runCoreCommand(command, filtered, root, engine);
    if (core !== undefined) return core;
    const gov = await runGovernanceCommand(command, filtered, root, workspace, __dirname, engine);
    if (gov !== undefined) return gov;
    const qa = await runQaAndToolsCommand(command, filtered, root, workspace, engine);
    if (qa !== undefined) return qa;
    throw new Error("Unknown command: " + command);
  } catch (error) {
    process.stderr.write("intent-contract: " + (error instanceof Error ? error.message : String(error)) + "\n");
    return 2;
  }
}

if (require.main === module) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }).catch((error: unknown) => {
    process.stderr.write("intent-contract: " + (error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 2;
  });
}
