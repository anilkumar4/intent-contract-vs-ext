import type { Contract } from "../contract/schema";
import type { ContractSession } from "../state/session";
import type { Finding } from "../detectors/types";
import { filterActiveFindings, type CodeownersInput, type Waiver } from "../state/waivers";

export function generatePrContractSummary(
  session: ContractSession,
  contract: Contract,
  allFindings: Finding[],
  waivers: Map<string, Waiver>,
  codeowners?: CodeownersInput
): string {
  const active = filterActiveFindings(allFindings, waivers, Date.now(), contract, codeowners);
  const errors = active.filter((f) => f.severity === "error");
  const warnings = active.filter((f) => f.severity === "warning");
  const waivedCount = allFindings.length - active.length;
  const status = errors.length === 0 ? "PASSED" : "FAILED";

  const lines = [
    `## Intent Contract Summary: ${status === "PASSED" ? "✅" : "❌"} ${status}`,
    "",
    `- **Contract:** \`${contract.name}\`${contract.schema_version === 2 ? " (3-tier policy)" : ""}`,
    `- **Intent:** ${contract.intent}`,
    `- **Baseline Tree:** \`${session.baselineTreeHash.slice(0, 12)}\``,
    `- **Active Findings:** ${errors.length} error(s), ${warnings.length} warning(s)`,
    `- **Waived Findings:** ${waivedCount}`,
    `- **Allowed Scope:** ${contract.scope.modify.map((p) => `\`${p}\``).join(", ")}`,
    `- **Enforced Guards:** ${contract.forbid.length ? contract.forbid.map((r) => `\`${r}\``).join(", ") : "none"}`
  ];

  if (active.length > 0) {
    lines.push("", "### Active Findings", "");
    for (const f of active.slice(0, 20)) {
      lines.push(`- **${f.severity.toUpperCase()}** \`${f.file}${f.line ? `:${f.line}` : ""}\` [${f.detector}/${f.rule ?? "violation"}] — ${f.message}`);
    }
    if (active.length > 20) {
      lines.push(`- …and ${active.length - 20} more finding(s).`);
    }
  }
  return `${lines.join("\n")}\n`;
}
