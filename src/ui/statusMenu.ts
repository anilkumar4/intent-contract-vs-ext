import * as vscode from "vscode";
import type { Contract } from "../contract/schema";
import type { Finding } from "../detectors/types";
import type { ContractSession } from "../state/session";
import { filterActiveFindings, type CodeownersInput, type Waiver } from "../state/waivers";

export interface StatusMenuContext {
  session: ContractSession | undefined;
  contract: Contract | undefined;
  findings: Finding[];
  waivers: Map<string, Waiver>;
  codeowners?: CodeownersInput;
  onStart: () => Promise<void>;
  onStop: () => Promise<void>;
  onRecheck: () => Promise<void>;
  onCopyViolations: () => Promise<void>;
  onOpenVisualBuilder: () => Promise<void> | void;
  onOpenGuide: () => Promise<void>;
}

export async function showStatusMenu(ctx: StatusMenuContext): Promise<void> {
  const activeFindings = filterActiveFindings(ctx.findings, ctx.waivers, Date.now(), ctx.contract, ctx.codeowners);
  const items: Array<vscode.QuickPickItem & { action: () => Promise<void> | void }> = [];

  if (ctx.session && ctx.contract) {
    items.push({
      label: `$(shield) Intent: ${ctx.contract.name}`,
      description: activeFindings.length === 0 ? "✅ 100% Compliant (0 findings)" : `⚠️ ${activeFindings.length} active finding(s)`,
      detail: `Intent: "${ctx.contract.intent}"`,
      action: () => { void vscode.commands.executeCommand("intentContract.openDashboard"); }
    });
    items.push({
      label: "$(dashboard) Open Mission Control Dashboard",
      description: "Live scorecards, metrics, and corrective prompt generator",
      action: () => { void vscode.commands.executeCommand("intentContract.openDashboard"); }
    });
    if (ctx.contract.architecture) {
      items.push({
        label: "$(graph) View Architecture Drift Inspector",
        description: "Interactive visual diagram overlay with green/red boundary edges",
        action: () => { void vscode.commands.executeCommand("intentContract.visualizeArchitecture"); }
      });
    }
    items.push({
      label: "$(copy) Copy Corrective Prompt for AI Agent",
      description: "Format active findings for Cursor, Claude Code, Copilot, or Antigravity",
      action: () => { void ctx.onCopyViolations(); }
    });
    items.push({
      label: "$(report) Export Session Compliance Report",
      description: "Generate verified AI safety report in .intent/reports/",
      action: () => { void vscode.commands.executeCommand("intentContract.exportReport"); }
    });
    items.push({
      label: "$(refresh) Re-check Workspace Now",
      description: "Manually trigger contract verification against baseline snapshot",
      action: () => { void ctx.onRecheck(); }
    });
    items.push({
      label: "$(stop-circle) Stop Contract Session",
      description: "End active session and clear baseline snapshot",
      action: () => { void ctx.onStop(); }
    });
  } else {
    items.push({
      label: "$(play) Start Contract Session...",
      description: "Choose and lock a contract from .intent/",
      action: () => { void ctx.onStart(); }
    });
    items.push({
      label: "$(symbol-event) Visual Contract Builder",
      description: "Create a task contract interactively without YAML",
      action: () => { void ctx.onOpenVisualBuilder(); }
    });
    items.push({
      label: "$(rocket) Getting Started Walkthrough",
      description: "Interactive 5-step onboarding guide",
      action: () => { void vscode.commands.executeCommand("intentContract.openWalkthrough"); }
    });
    items.push({
      label: "$(book) Open Vibe Coding Guide",
      description: "Best practices and prompt rules for autonomous agents",
      action: () => { void ctx.onOpenGuide(); }
    });
  }

  items.push({
    label: "$(layout-sidebar-left) Focus Intent Contract Sidebar",
    description: "Open the dedicated sidebar tree view",
    action: async () => {
      try {
        await vscode.commands.executeCommand("intentContractFindings.focus");
      } catch {
        await vscode.commands.executeCommand("workbench.view.extension.intent-contract-sidebar");
      }
    }
  });

  items.push({
    label: "$(comment-discussion) Report an Issue / Submit Feedback...",
    description: "Open GitHub issue tracker with diagnostic environment details pre-filled",
    action: () => {
      void vscode.commands.executeCommand("intentContract.reportIssue");
    }
  });

  const selected = await vscode.window.showQuickPick(items, {
    placeHolder: ctx.session ? `Intent Contract: ${ctx.contract?.name} (${activeFindings.length} findings)` : "Intent Contract (Inactive)"
  });

  if (selected) {
    await selected.action();
  }
}
