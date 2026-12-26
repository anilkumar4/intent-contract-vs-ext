import fs from "node:fs/promises";
import path from "node:path";
import type { Contract, Finding } from "../detectors/types";
import { filterActiveFindings, type CodeownersInput, type Waiver } from "./waivers";
import { formatFindingsForAgent } from "./formatViolations";

export async function writeViolationSummary(
  root: string,
  findings: Finding[],
  waivers: Map<string, Waiver>,
  contract?: Contract,
  codeowners?: CodeownersInput
): Promise<void> {
  const active = filterActiveFindings(findings, waivers, Date.now(), contract, codeowners);
  const directory = path.join(root, ".intent");
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, ".violations.md"), `# Intent Contract findings\n\n${formatFindingsForAgent(active)}\n`, "utf8");
}
