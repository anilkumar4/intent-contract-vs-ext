import * as vscode from "vscode";
import type { ContractEngine } from "../core/engine";
import { formatFindingsForAgent } from "../state/formatViolations";

interface ChatResponseStreamLike {
  markdown(value: string): void;
}

interface ChatRequestLike {
  command?: string;
  prompt?: string;
}

interface LmToolLike {
  invoke(options: { input?: Record<string, unknown> }): Promise<unknown>;
}

/**
 * Registers native VS Code Language Model Tools and the @intent Chat Participant
 * using runtime feature detection so VS Code 1.85 hosts continue working cleanly.
 */
export function registerChatAndLmIntegration(
  context: vscode.ExtensionContext,
  engine: ContractEngine,
  getRoot: () => string | undefined,
  onRecheck: () => Promise<void>
): { registeredChat: boolean; registeredTools: number } {
  const api = vscode as unknown as {
    lm?: {
      registerTool?: (name: string, tool: LmToolLike) => vscode.Disposable;
      LanguageModelToolResult?: new (parts: unknown[]) => unknown;
      LanguageModelTextPart?: new (value: string) => unknown;
    };
    LanguageModelToolResult?: new (parts: unknown[]) => unknown;
    LanguageModelTextPart?: new (value: string) => unknown;
    chat?: {
      createChatParticipant?: (
        id: string,
        handler: (request: ChatRequestLike, chatCtx: unknown, stream: ChatResponseStreamLike) => Promise<void>
      ) => vscode.Disposable & { iconPath?: unknown };
    };
  };

  const makeToolResult = (text: string): unknown => {
    const ResultCtor = api.LanguageModelToolResult ?? api.lm?.LanguageModelToolResult;
    const TextCtor = api.LanguageModelTextPart ?? api.lm?.LanguageModelTextPart;
    if (ResultCtor && TextCtor) return new ResultCtor([new TextCtor(text)]);
    return { content: [{ value: text }] };
  };

  let registeredTools = 0;
  if (typeof api.lm?.registerTool === "function") {
    const tools: Array<[string, LmToolLike]> = [
      ["intent_get_active_contract", {
        invoke: async () => {
          const root = getRoot();
          if (!root) return makeToolResult("No repository open.");
          const active = await engine.getActive(root);
          return makeToolResult(JSON.stringify({ name: active.contract.name, intent: active.contract.intent, scope: active.contract.scope, forbid: active.contract.forbid }, null, 2));
        }
      }],
      ["intent_verify_contract", {
        invoke: async () => {
          const root = getRoot();
          if (!root) return makeToolResult("No repository open.");
          const res = await engine.check(root, { snapshotMode: "strict" });
          return makeToolResult(JSON.stringify({ passed: res.passed, errorCount: res.errorCount, warningCount: res.warningCount, findings: res.findings }, null, 2));
        }
      }],
      ["intent_get_remediation", {
        invoke: async () => {
          const root = getRoot();
          if (!root) return makeToolResult("No repository open.");
          const res = await engine.check(root, { snapshotMode: "strict" });
          return makeToolResult(formatFindingsForAgent(res.findings) || "Workspace is compliant.");
        }
      }],
      ["intent_revert_out_of_scope", {
        invoke: async (options) => {
          const root = getRoot();
          if (!root) return makeToolResult("No repository open.");
          const input = options.input ?? {};
          const confirmed = input.dryRun === false && input.confirm === true;
          if (!confirmed) {
            const preview = await engine.previewRevertOutOfScope(root);
            return makeToolResult(JSON.stringify({
              dryRun: true,
              message: "Pass { dryRun: false, confirm: true } to apply these reverts.",
              ...preview
            }, null, 2));
          }
          const res = await engine.revertOutOfScope(root);
          await onRecheck();
          return makeToolResult(JSON.stringify({ dryRun: false, ...res }, null, 2));
        }
      }]
    ];
    for (const [name, impl] of tools) {
      try {
        context.subscriptions.push(api.lm.registerTool(name, impl));
        registeredTools += 1;
      } catch {
        // Ignore if tool name is not declared in older manifest schema.
      }
    }
  }

  let registeredChat = false;
  if (typeof api.chat?.createChatParticipant === "function") {
    try {
      const participant = api.chat.createChatParticipant("anilkumar4.intent", async (request, _chatCtx, stream) => {
        const root = getRoot();
        if (!root) {
          stream.markdown("Open a Git repository folder before using `@intent`.");
          return;
        }
        const cmd = (request.command ?? "status").toLowerCase();
        try {
          if (cmd === "audit") {
            const audit = await engine.auditArchitecture(root);
            stream.markdown(
              `**Architecture Audit:** ${audit.passed ? "✅ Passed" : "❌ Failed"} ` +
              `(${audit.errorCount} error(s), ${audit.warningCount} warning(s), ` +
              `${audit.analysis.cycles?.length ?? 0} cycle(s), ` +
              `${audit.analysis.frozenViolations?.length ?? 0} frozen debt item(s)).`
            );
            return;
          }
          if (cmd === "scope") {
            const active = await engine.getActive(root);
            stream.markdown(
              `**Allowed modify:** ${active.contract.scope.modify.map((p) => `\`${p}\``).join(", ")}\n\n` +
              `**Read-only:** ${active.contract.scope.read_only.map((p) => `\`${p}\``).join(", ") || "implicit `.intent/**` only"}`
            );
            return;
          }
          if (cmd === "check" || cmd === "explain" || cmd === "prompt") {
            const res = await engine.check(root, { snapshotMode: "strict" });
            if (cmd === "prompt") {
              stream.markdown(res.remediationInstructions ? `\`\`\`text\n${res.remediationInstructions}\n\`\`\`` : "Workspace is 100% compliant.");
              return;
            }
            if (res.findings.length === 0) {
              stream.markdown(`✅ Contract **${res.contract.name}** passed with 0 active findings.`);
              return;
            }
            const summary = res.findings
              .slice(0, 10)
              .map((f) => `- **${f.severity.toUpperCase()}** \`${f.file}${f.line ? `:${f.line}` : ""}\` — ${f.message}`)
              .join("\n");
            stream.markdown(`**${res.errorCount} error(s), ${res.warningCount} warning(s):**\n\n${summary}`);
            return;
          }
          const active = await engine.getActive(root);
          stream.markdown(
            `**Active Contract:** \`${active.contract.name}\`\n\n` +
            `- **Intent:** ${active.contract.intent}\n` +
            `- **Baseline:** \`${active.session.baselineTreeHash.slice(0, 12)}\`\n` +
            `- **Guards:** ${active.contract.forbid.join(", ") || "none"}`
          );
        } catch (error) {
          stream.markdown(`Intent Contract: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
      context.subscriptions.push(participant);
      registeredChat = true;
    } catch {
      // Ignore if host rejects dynamic participant registration.
    }
  }

  return { registeredChat, registeredTools };
}
