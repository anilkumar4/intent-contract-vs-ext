import readline from "node:readline";
import path from "node:path";
import packageManifest from "../../package.json";
import { findRepositoryRoot } from "../git/cli";
import { ContractEngine } from "../core/engine";
import { getPrompt, promptDefinitions, readResource, resourceDefinitions, toolDefinitions } from "./definitions";
import { callTool } from "./tools";

const engine = new ContractEngine();

const MCP_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05", "2025-03-26"];

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export async function handleRpcMessage(message: string, root: string): Promise<string | undefined> {
  let request: JsonRpcRequest;
  try {
    request = JSON.parse(message) as JsonRpcRequest;
  } catch {
    return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  if (request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    return JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, error: { code: -32600, message: "Invalid Request" } });
  }
  const isNotification = !Object.prototype.hasOwnProperty.call(request, "id");
  if (isNotification) return undefined;
  const id = request.id ?? null;
  try {
    let result: unknown;
    if (request.method === "initialize") {
      const requestedVersion = request.params?.protocolVersion;
      const protocolVersion = typeof requestedVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;
      result = {
        protocolVersion,
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: "intent-contract", version: packageManifest.version }
      };
    } else if (request.method === "ping") {
      result = {};
    } else if (request.method === "tools/list") {
      result = { tools: toolDefinitions };
    } else if (request.method === "resources/list") {
      result = { resources: resourceDefinitions };
    } else if (request.method === "resources/read") {
      result = await readResource(engine, root, request.params ?? {});
    } else if (request.method === "prompts/list") {
      result = { prompts: promptDefinitions };
    } else if (request.method === "prompts/get") {
      result = getPrompt(request.params ?? {});
    } else if (request.method === "roots/list") {
      result = {
        roots: [{
          uri: `file://${root.replace(/\\/g, "/").replace(/^([A-Za-z]:)/, "/$1")}`,
          name: path.basename(root)
        }]
      };
    } else if (request.method === "tools/call") {
      try {
        result = await callTool(engine, root, request.params ?? {});
      } catch (error) {
        result = {
          content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
          isError: true
        };
      }
    } else {
      return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + request.method } });
    }
    const response: JsonRpcResponse = { jsonrpc: "2.0", id, result };
    return JSON.stringify(response);
  } catch (error) {
    const response: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: error instanceof Error ? error.message : String(error) }
    };
    return JSON.stringify(response);
  }
}

export async function runMcpServer(workspacePath = process.cwd()): Promise<void> {
  const root = await findRepositoryRoot(workspacePath);
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  for await (const line of input) {
    if (!line.trim()) continue;
    const response = await handleRpcMessage(line, root);
    if (response) process.stdout.write(response + "\n");
  }
}

export function workspaceArgument(argv: string[]): string {
  const index = argv.indexOf("--workspace");
  return index >= 0 && argv[index + 1] ? argv[index + 1] : process.cwd();
}

if (require.main === module && /mcp-server\.(?:js|ts|cjs)$/i.test(path.basename(process.argv[1] ?? ""))) {
  void runMcpServer(workspaceArgument(process.argv.slice(2))).catch((error: unknown) => {
    process.stderr.write("Intent Contract MCP server failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
    process.exitCode = 1;
  });
}
