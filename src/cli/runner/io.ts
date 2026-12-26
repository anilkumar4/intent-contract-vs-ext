import type { Finding } from "../../detectors/types";
import { formatFindingsAsSarif } from "../sarif";

export type OutputFormat = "text" | "json" | "github" | "sarif";

export interface CheckOptions {
  base?: string;
  contractPath?: string;
  format: OutputFormat;
  index?: boolean;
  revision?: string;
  explain?: boolean;
}

export interface ReportCliOptions {
  output?: string;
  badge?: string;
  prComment?: string;
  signKey?: string;
  verify?: string;
  publicKey?: string;
  allowSelfSigned?: boolean;
}

export interface AuditCliOptions {
  policyPath?: string;
  saveBaseline?: string;
  format: OutputFormat;
}

export interface ArchInitCliOptions {
  format: "mermaid" | "drawio";
  depth: number;
  output?: string;
}

export function requireValue(args: string[], index: number, option: string): string {
  const value = args[index];
  if (!value || value.startsWith("--")) throw new Error(option + " requires a value.");
  return value;
}

export function writeUsage(): void {
  process.stdout.write(
    "Intent Contract CLI\n\n" +
    "  intent-contract init [<name>]\n" +
    "  intent-contract status [--format text|json]\n" +
    "  intent-contract start <contract-name> [--force]\n" +
    "  intent-contract check [--base <git-ref>] [--contract <path>] [--format text|json|github|sarif] [--index | --revision <commit>] [--explain]\n" +
    "  intent-contract simulate [--policy <path>] [--since <timespec>] [--limit <n>] [--format text|json]\n" +
    "  intent-contract --version | -v\n" +
    "  intent-contract audit [--policy <path>] [--save-baseline <path>] [--format text|json|sarif]\n" +
    "  intent-contract arch init [--format mermaid|drawio] [--depth <n>] [--output <path>]\n" +
    "  intent-contract report [--output <path>] [--badge <path>] [--pr-comment <path>] [--sign-key <ed25519.pem>]\n" +
    "  intent-contract report --verify <receipt.json> [--public-key <pub.pem>]\n" +
    "  intent-contract history [--limit <n>] [--format text|json] [--export json|csv|sql|sqlite|parquet [--output <path>]]\n" +
    "  intent-contract grammars <status|install --from <dir>> [--format text|json]\n" +
    "  intent-contract quarantine [--file <path>] [--format text|json]\n" +
    "  intent-contract mutation --report <path> [--min-kill-rate <pct>] [--format text|json]\n" +
    "  intent-contract verify-tests --baseline <report> --current <report> [--min-coverage <pct>] [--format text|json]\n" +
    "  intent-contract test-policy [<fixture>] [--format text|json]\n" +
    "  intent-contract check-path <file> [--strict] [--format json]\n" +
    "  intent-contract waive <finding-id> --reason <text> [--ticket <id>] [--approver <owner>] [--ttl <hours>] [--emergency]\n" +
    "  intent-contract revoke-waiver <finding-id>\n" +
    "  intent-contract mcp\n" +
    "  intent-contract checkpoint <save|list|rollback> [name]\n" +
    "  intent-contract revert <file>\n" +
    "  intent-contract hook install\n" +
    "  intent-contract guide\n" +
    "  intent-contract stop\n" +
    "  intent-contract --workspace <repo-path> <command>\n"
  );
}

export function parseCheckOptions(args: string[]): CheckOptions {
  const options: CheckOptions = { format: "text" };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--base") options.base = requireValue(args, ++index, "--base");
    else if (arg === "--contract") options.contractPath = requireValue(args, ++index, "--contract");
    else if (arg === "--index") options.index = true;
    else if (arg === "--revision") options.revision = requireValue(args, ++index, "--revision");
    else if (arg === "--explain") options.explain = true;
    else if (arg === "--format") {
      const value = requireValue(args, ++index, "--format");
      if (value !== "text" && value !== "json" && value !== "github" && value !== "sarif") {
        throw new Error("--format must be text, json, github, or sarif.");
      }
      options.format = value;
    } else if (arg === "--help" || arg === "-h") {
      writeUsage();
      return options;
    } else throw new Error("Unknown check option: " + arg);
  }
  if (options.index && options.revision) throw new Error("--index and --revision cannot be used together.");
  return options;
}

export function parseReportOptions(args: string[]): ReportCliOptions {
  const options: ReportCliOptions = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--output") options.output = requireValue(args, ++index, "--output");
    else if (arg === "--badge") options.badge = requireValue(args, ++index, "--badge");
    else if (arg === "--pr-comment") options.prComment = requireValue(args, ++index, "--pr-comment");
    else if (arg === "--sign-key") options.signKey = requireValue(args, ++index, "--sign-key");
    else if (arg === "--verify") options.verify = requireValue(args, ++index, "--verify");
    else if (arg === "--public-key") options.publicKey = requireValue(args, ++index, "--public-key");
    else if (arg === "--allow-self-signed") options.allowSelfSigned = true;
    else if (arg === "--help" || arg === "-h") { writeUsage(); return options; }
    else throw new Error("Unknown report option: " + arg);
  }
  return options;
}

export function parseAuditOptions(args: string[]): AuditCliOptions {
  const options: AuditCliOptions = { format: "text" };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--policy") options.policyPath = requireValue(args, ++index, "--policy");
    else if (arg === "--save-baseline") options.saveBaseline = requireValue(args, ++index, "--save-baseline");
    else if (arg === "--format") {
      const value = requireValue(args, ++index, "--format");
      if (value !== "text" && value !== "json" && value !== "github" && value !== "sarif") {
        throw new Error("--format must be text, json, github, or sarif.");
      }
      options.format = value;
    } else if (arg === "--help" || arg === "-h") { writeUsage(); return options; }
    else throw new Error("Unknown audit option: " + arg);
  }
  return options;
}

export function parseArchInitOptions(args: string[]): ArchInitCliOptions {
  const options: ArchInitCliOptions = { format: "mermaid", depth: 2 };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--format") {
      const value = requireValue(args, ++index, "--format");
      if (value !== "mermaid" && value !== "drawio") throw new Error("--format must be mermaid or drawio.");
      options.format = value;
    } else if (arg === "--depth") {
      const value = Number(requireValue(args, ++index, "--depth"));
      if (!Number.isFinite(value) || value < 1) throw new Error("--depth must be a positive integer.");
      options.depth = Math.floor(value);
    } else if (arg === "--output") options.output = requireValue(args, ++index, "--output");
    else if (arg === "--help" || arg === "-h") { writeUsage(); return options; }
    else throw new Error("Unknown arch init option: " + arg);
  }
  return options;
}

export function writeCheckResult(findings: Finding[], errors: number, warnings: number, passed: boolean, format: OutputFormat): void {
  if (format === "sarif") { process.stdout.write(JSON.stringify(formatFindingsAsSarif(findings), null, 2) + "\n"); return; }
  if (format === "json") { process.stdout.write(JSON.stringify({ passed, errorCount: errors, warningCount: warnings, findings }, null, 2) + "\n"); return; }
  if (format === "github") {
    for (const finding of findings) {
      const level = finding.severity === "error" ? "error" : "warning";
      const properties = "file=" + escapeProperty(finding.file) + (finding.line ? ",line=" + finding.line : "");
      process.stdout.write("::" + level + " " + properties + "::" + escapeData(finding.message) + "\n");
    }
    process.stdout.write("Intent Contract " + (passed ? "passed" : "failed") + ": " + errors + " error(s), " + warnings + " warning(s).\n");
    return;
  }
  process.stdout.write("Intent Contract " + (passed ? "passed" : "failed") + ": " + errors + " error(s), " + warnings + " warning(s).\n");
  if (findings.length === 0) { process.stdout.write("No findings.\n"); return; }
  for (const finding of findings) {
    process.stdout.write(finding.severity.toUpperCase() + " " + finding.file + (finding.line ? ":" + finding.line : "") + " [" + (finding.rule ?? finding.detector) + "]: " + finding.message + "\n");
    if (finding.evidence) process.stdout.write("  " + finding.evidence.replace(/\r?\n/g, " ") + "\n");
  }
}

function escapeProperty(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/:/g, "%3A").replace(/,/g, "%2C");
}

function escapeData(value: string): string {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
