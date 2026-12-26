import type { Contract } from "../../contract/schema";
import type { ArchitectureAnalysis } from "../../detectors/architectureDrift";
import type { FileChange, Finding } from "../../detectors/types";
import type { ContractSession } from "../../state/session";
import type { CodeownerRule, Waiver } from "../../state/waivers";

export interface RepoControllerState {
  root: string;
  session?: ContractSession;
  contract?: Contract;
  findings: Finding[];
  changes: FileChange[];
  waivers: Map<string, Waiver>;
  codeowners?: CodeownerRule[];
  architectureAnalysis?: ArchitectureAnalysis;
}
