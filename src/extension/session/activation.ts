import path from "node:path";
import * as vscode from "vscode";
import { clearActiveContractFromAgents, syncActiveContractToAgents } from "../../config/agentSync";
import { discoverContracts, loadContract } from "../../contract/loader";
import type { Contract } from "../../contract/schema";
import { createDefaultContract } from "../../contract/template";
import type { ContractEngine } from "../../core/engine";
import type { Finding } from "../../detectors/types";
import { readSession, type ContractSession } from "../../state/session";
import { filterActiveFindings, type CodeownerRule, type Waiver } from "../../state/waivers";
import { VisualContractBuilderPanel } from "../../ui/visualBuilder";
import { confirmDestructiveAction, errorMessage, openVibeCodingGuide, workspaceRepositoryRoot } from "../helpers";

export interface SessionLifecycleHost {
  context: vscode.ExtensionContext;
  engine: ContractEngine;
  onActivated: (repoRoot: string, session: ContractSession, contract: Contract) => Promise<void>;
  onStartByName: (name: string) => Promise<void>;
  onStopped: () => void;
}

export async function startContractInteractive(host: SessionLifecycleHost): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
  if (await readSession(repoRoot)) {
    void vscode.window.showWarningMessage("A contract session is already active. Stop it before starting a replacement baseline.");
    return;
  }
  const files = await discoverContracts(repoRoot);
  if (files.length === 0) {
    const choice = await vscode.window.showInformationMessage(
      "No contract YAML files were found in .intent/.",
      "Visual Contract Builder",
      "Create Contract From Template",
      "Open Vibe Coding Guide"
    );
    if (choice === "Visual Contract Builder") {
      await VisualContractBuilderPanel.createOrShow(host.context.extensionUri, host.onStartByName);
    } else if (choice === "Create Contract From Template") {
      await createTemplateInteractive();
    } else if (choice === "Open Vibe Coding Guide") {
      await openVibeCodingGuide(host.context);
    }
    return;
  }
  let selected = files[0];
  if (files.length > 1) {
    const options = await Promise.all(files.map(async (filePath) => {
      try {
        const loaded = await loadContract(filePath);
        return { label: loaded.name, description: path.relative(repoRoot, filePath).replace(/\\/g, "/"), filePath };
      } catch {
        return { label: path.basename(filePath), description: "Invalid contract", filePath };
      }
    }));
    const choice = await vscode.window.showQuickPick(options, { placeHolder: "Choose the contract to start" });
    if (!choice) return;
    selected = choice.filePath;
  }
  await activateSelectedContract(host, repoRoot, selected);
}

export async function startContractByNameImpl(host: SessionLifecycleHost, name: string): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
  if (await readSession(repoRoot)) {
    void vscode.window.showWarningMessage("A contract session is already active. Stop it before starting a replacement baseline.");
    return;
  }
  const files = await discoverContracts(repoRoot);
  const sanitized = name.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
  const matched = files.find((f) => {
    const base = path.basename(f, path.extname(f)).toLowerCase();
    return base === name.toLowerCase() || base === sanitized;
  });
  if (!matched) {
    void vscode.window.showErrorMessage(`Contract "${name}" was not found in .intent/.`);
    return;
  }
  await activateSelectedContract(host, repoRoot, matched);
}

async function activateSelectedContract(host: SessionLifecycleHost, repoRoot: string, filePath: string): Promise<void> {
  let selectedContract: Contract;
  try {
    selectedContract = await loadContract(filePath);
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
    return;
  }
  let started;
  try {
    started = await host.engine.startSession(repoRoot, selectedContract.name);
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
    return;
  }
  await syncActiveContractToAgents(repoRoot, started.contract);
  void vscode.window.showInformationMessage(`Started contract "${started.contract.name}" from the current working tree.`);
  await host.onActivated(repoRoot, started.session, started.contract);
}

export async function stopContractInteractive(
  host: SessionLifecycleHost,
  root: string | undefined,
  session: ContractSession | undefined,
  contract: Contract | undefined
): Promise<boolean> {
  if (!root || !session) return false;
  const label = contract?.name ?? session.activeContract;
  if (!(await confirmDestructiveAction(`Stop the active Intent Contract session "${label}"? This releases the current baseline snapshot.`, "Stop Session"))) {
    return false;
  }
  await host.engine.stopSession(root);
  await clearActiveContractFromAgents(root);
  host.onStopped();
  void vscode.window.showInformationMessage("Stopped the active Intent Contract.");
  return true;
}

export async function createTemplateInteractive(): Promise<void> {
  const repoRoot = await workspaceRepositoryRoot();
  if (!repoRoot) return;
  try {
    const filePath = await createDefaultContract(repoRoot);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(doc);
    void vscode.window.showInformationMessage("Created .intent/default.yaml. Edit it, then start the contract.");
  } catch (error) {
    void vscode.window.showErrorMessage(errorMessage(error));
  }
}

export async function chooseCurrentFindingInteractive(
  findings: Finding[],
  waivers: Map<string, Waiver>,
  contract: Contract | undefined,
  codeowners: CodeownerRule[] | undefined
): Promise<Finding | undefined> {
  const active = filterActiveFindings(findings, waivers, Date.now(), contract, codeowners);
  if (active.length === 1) return active[0];
  if (active.length === 0) {
    void vscode.window.showInformationMessage("There are no active findings to open or revert.");
    return undefined;
  }
  return (await vscode.window.showQuickPick(
    active.map((finding) => ({ label: finding.file, description: `${finding.severity} · ${finding.detector} · ${finding.message}`, finding })),
    { placeHolder: "Choose a finding" }
  ))?.finding;
}
