import path from "node:path";
import picomatch from "picomatch";
import type { Contract, Finding, FileChange, HighRiskPack } from "./types";
import { makeFinding } from "./finding";
import { isLockfile } from "./dependencies";
import { changedLine, diffEvidence } from "./diffEvidence";

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "AWS access key", regex: /\b(AKIA[0-9A-Z]{16})\b/ },
  { label: "GitHub token", regex: /\b(gh[pousr]_[A-Za-z0-9_]{36,})\b/ },
  { label: "Slack token", regex: /\b(xox[baprs]-[A-Za-z0-9-]{10,})\b/ },
  { label: "API secret key", regex: /\b(sk-[A-Za-z0-9_-]{20,})\b/ },
  { label: "Google API key", regex: /\b(AIza[0-9A-Za-z_-]{35})\b/ },
  { label: "Private key block", regex: /(-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----)/ }
];

const HIGH_ENTROPY_ASSIGN_RE = /\b(?:api_?key|secret|password|passwd|auth_?token|access_?token|client_?secret)\b\s*[:=]\s*["']([A-Za-z0-9+/=_-]{24,})["']/i;

function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function redactSecret(secret: string): string {
  if (secret.length <= 8) return "****";
  return `${secret.slice(0, 4)}****${secret.slice(-4)}`;
}

export function detectHighRiskFiles(changes: FileChange[], contract: Contract): Finding[] {
  const scanSecrets = Boolean(contract.high_risk?.secrets);
  const checkFiles = contract.forbid.includes("high_risk_files");
  if (!checkFiles && !scanSecrets) return [];
  const findings: Finding[] = [];
  for (const change of changes) {
    if (checkFiles) {
      const paths = change.status === "R"
        ? [change.oldFile, change.newFile].filter((value): value is string => Boolean(value))
        : [change.file];
      for (const file of new Set(paths)) {
        const rule = highRiskRule(file, contract);
        if (!rule) continue;
        findings.push(makeFinding(
          "high_risk_files", file, rule, diffEvidence(change), "error",
          `High-risk file changed: ${file}`,
          changedLine(change),
          "Review this high-risk change with the contract owner and restore the baseline unless the change was explicitly approved.",
          file
        ));
      }
    }
    if (scanSecrets && change.status !== "D") {
      const file = (change.newFile ?? change.file).replace(/\\/g, "/");
      for (const added of change.additions) {
        const lineText = added.text;
        let matched = false;
        for (const pat of SECRET_PATTERNS) {
          const hit = pat.regex.exec(lineText);
          if (!hit) continue;
          const redacted = redactSecret(hit[1]);
          findings.push(makeFinding(
            "high_risk_files", file, "secret_leak", redacted, "error",
            `Potential secret detected (${pat.label}: ${redacted}) in ${file}.`,
            added.newLine ?? 1,
            "Remove the hardcoded secret immediately, rotate it if committed, and load it from an environment variable or secret manager.",
            `secret:${file}:${added.newLine ?? 1}:${pat.label}`
          ));
          matched = true;
          break;
        }
        if (matched) continue;
        const assign = HIGH_ENTROPY_ASSIGN_RE.exec(lineText);
        if (assign && shannonEntropy(assign[1]) >= 4.0) {
          const redacted = redactSecret(assign[1]);
          findings.push(makeFinding(
            "high_risk_files", file, "secret_leak", redacted, "error",
            `High-entropy secret assignment detected (${redacted}) in ${file}.`,
            added.newLine ?? 1,
            "Move the secret out of source control into a secret manager or environment variable.",
            `secret:${file}:${added.newLine ?? 1}:entropy`
          ));
        }
      }
    }
  }
  return findings;
}

export function highRiskRule(file: string, contract?: Contract): string | undefined {
  const normalized = file.replace(/\\/g, "/");
  const basename = path.posix.basename(normalized);
  const guards = contract?._guards;

  // Upstream policy high-risk includes and packs cannot be bypassed by task high_risk.exclude.
  if (guards) {
    if (guards.upstreamHighRiskInclude.some((pattern) => picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true }))) {
      return "custom_high_risk";
    }
    for (const pack of guards.upstreamHighRiskPacks) {
      const rule = matchHighRiskPack(normalized, basename, pack);
      if (rule) return rule;
    }
  }

  if (contract?.high_risk?.exclude?.some((pattern) => picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true }))) {
    return undefined;
  }
  if (contract?.high_risk?.include?.some((pattern) => picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true }))) {
    return "custom_high_risk";
  }

  const packs = contract?.high_risk?.packs;
  if (packs && packs.length > 0) {
    for (const pack of packs) {
      const rule = matchHighRiskPack(normalized, basename, pack);
      if (rule) return rule;
    }
    return undefined;
  }

  // Default v1 behavior when high_risk.packs is omitted: check all built-in rules (except opt-in migrations/api_schemas).
  return matchHighRiskPack(normalized, basename, "ci_cd")
    ?? matchHighRiskPack(normalized, basename, "secrets")
    ?? matchHighRiskPack(normalized, basename, "iac")
    ?? matchHighRiskPack(normalized, basename, "containers")
    ?? matchHighRiskPack(normalized, basename, "agent_configs")
    ?? (isLockfile(normalized) ? "lockfile" : undefined);
}

export function isUpstreamProtectedHighRiskFile(file: string, contract: Contract): boolean {
  const guards = contract._guards;
  if (!guards) return false;
  const normalized = file.replace(/\\/g, "/");
  const basename = path.posix.basename(normalized);
  if (guards.upstreamHighRiskInclude.some((pattern) => picomatch.isMatch(normalized, pattern.replace(/\\/g, "/"), { dot: true }))) {
    return true;
  }
  return guards.upstreamHighRiskPacks.some((pack) => Boolean(matchHighRiskPack(normalized, basename, pack)));
}

function matchHighRiskPack(normalized: string, basename: string, pack: HighRiskPack): string | undefined {
  switch (pack) {
    case "ci_cd":
      if (normalized.startsWith(".github/workflows/")) return "ci_workflow";
      if (normalized === ".github/CODEOWNERS" || normalized === "CODEOWNERS" || normalized === "docs/CODEOWNERS") return "codeowners";
      if (normalized.startsWith(".github/actions/") || /^\.github\/.*action\.ya?ml$/i.test(normalized)) return "ci_workflow";
      if (normalized === ".github/dependabot.yml" || normalized === ".github/dependabot.yaml") return "dependabot";
      if (normalized === ".gitlab-ci.yml") return "gitlab_ci";
      if (basename === "Jenkinsfile" || basename.startsWith("Jenkinsfile.")) return "jenkins_ci";
      if (normalized === "azure-pipelines.yml" || normalized === "azure-pipelines.yaml") return "azure_pipelines";
      if (normalized.startsWith(".circleci/")) return "circleci";
      if (normalized.startsWith(".husky/")) return "git_hooks";
      if (basename === ".npmrc") return "npmrc";
      if (normalized === ".vscode/tasks.json") return "vscode_tasks";
      if (normalized === ".vscode/settings.json") return "vscode_settings";
      return undefined;
    case "secrets":
      if (normalized.split("/").some((part) => part.startsWith(".env"))) return "environment_file";
      if (/\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(basename)) return "secret_material";
      if (/(?:^|\/)(?:secrets?|credentials?)(?:\.|\/)/i.test(normalized)) return "secret_file";
      return undefined;
    case "iac":
      if (basename.endsWith(".tf") || basename.endsWith(".tfvars") || basename.endsWith(".tfvars.json")) return "terraform";
      if (basename.endsWith(".bicep")) return "bicep";
      if (normalized.startsWith("k8s/") || normalized.startsWith("kubernetes/") || /\.(?:k8s|kubernetes)\.ya?ml$/i.test(basename)) return "kubernetes";
      if (normalized.startsWith("helm/") || basename === "Chart.yaml") return "helm";
      if (normalized.startsWith("infra/") || normalized.startsWith("pulumi/")) return "iac_config";
      return undefined;
    case "containers":
      if (/^Dockerfile/i.test(basename)) return "dockerfile";
      if (/^docker-compose/i.test(basename)) return "docker_compose";
      if (basename === "compose.yml" || basename === "compose.yaml") return "docker_compose";
      return undefined;
    case "migrations":
      if (/\.sql$/i.test(basename)) return "migration_sql";
      if (/(?:^|\/)(?:migrations|alembic|db\/migrate|flyway|liquibase)\//i.test(normalized)) return "migration_file";
      if (basename === "schema.prisma") return "prisma_schema";
      return undefined;
    case "api_schemas":
      if (/(?:^|\.)(?:openapi|swagger)\.ya?ml$/i.test(basename) || /(?:^|\.)(?:openapi|swagger)\.json$/i.test(basename)) return "openapi_schema";
      if (/\.(?:graphql|gql)$/i.test(basename)) return "graphql_schema";
      if (/\.proto$/i.test(basename)) return "proto_schema";
      return undefined;
    case "agent_configs":
      if (normalized === ".mcp.json" || normalized === ".cursor/mcp.json" || normalized === ".vscode/mcp.json") return "mcp_config";
      if (normalized.startsWith(".cursor/rules/") || normalized.endsWith(".mdc") || normalized === ".cursorrules") return "agent_rules";
      if (normalized === "CLAUDE.md" || normalized === "AGENTS.md" || normalized === ".github/copilot-instructions.md") return "agent_instructions";
      if (normalized.startsWith(".agents/")) return "agent_config";
      return undefined;
  }
}
