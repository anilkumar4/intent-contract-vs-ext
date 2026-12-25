import path from "node:path";
import type { Contract, FileChange, Finding } from "./types";
import { makeFinding } from "./finding";

const DESTRUCTIVE_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /\bDROP\s+TABLE\b/i, rule: "migration_drop_table", label: "DROP TABLE" },
  { regex: /\bDROP\s+COLUMN\b/i, rule: "migration_drop_column", label: "DROP COLUMN" },
  { regex: /\bTRUNCATE\s+(?:TABLE\s+)?[A-Za-z_"`]/i, rule: "migration_truncate", label: "TRUNCATE" },
  { regex: /\bop\.drop_table\s*\(/i, rule: "migration_drop_table", label: "op.drop_table()" },
  { regex: /\bop\.drop_column\s*\(/i, rule: "migration_drop_column", label: "op.drop_column()" },
  { regex: /\bdropTable\s*\(/i, rule: "migration_drop_table", label: "dropTable()" },
  { regex: /\bdropColumn\s*\(/i, rule: "migration_drop_column", label: "dropColumn()" }
];

const DDL_PATTERN = /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|COLUMN|SCHEMA|VIEW)\b/i;
const ROLLBACK_MARKER = /(?:--\s*(?:down|rollback|migrate:down)|def\s+downgrade\b|exports\.down\b)/i;

export function detectDestructiveMigrations(changes: FileChange[], contract: Contract): Finding[] {
  if (!contract.forbid.includes("destructive_migrations")) return [];
  const findings: Finding[] = [];

  for (const change of changes) {
    if (change.status === "D") continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (!isMigrationFile(file)) continue;

    for (const added of change.additions) {
      const text = added.text.trim();
      if (!text || text.startsWith("--") || text.startsWith("#") || text.startsWith("//")) continue;
      for (const pattern of DESTRUCTIVE_PATTERNS) {
        if (!pattern.regex.test(text)) continue;
        findings.push(makeFinding(
          "migrations", file, pattern.rule, text, "error",
          `Destructive migration detected (${pattern.label}) in ${file}.`,
          added.newLine ?? 1,
          "Use an expand-and-contract migration pattern or explicitly approve and verify backup/rollback steps.",
          `${pattern.rule}:${text.slice(0, 64)}`
        ));
      }
    }

    const isSql = path.posix.extname(file).toLowerCase() === ".sql";
    if (isSql && change.afterContent && DDL_PATTERN.test(change.afterContent) && !ROLLBACK_MARKER.test(change.afterContent)) {
      findings.push(makeFinding(
        "migrations", file, "migration_missing_rollback", "DDL change without down/rollback section", "warning",
        `SQL migration ${file} contains DDL changes without a rollback / '-- down' section.`,
        1,
        "Add a corresponding '-- down' / rollback section or confirm rollback strategy before applying.",
        `missing_rollback:${file}`
      ));
    }
  }
  return findings;
}

export function isMigrationFile(file: string): boolean {
  const normalized = file.replace(/\\/g, "/");
  const lower = normalized.toLowerCase();
  if (lower.endsWith(".sql")) return true;
  if (lower === "prisma/schema.prisma" || lower.endsWith("/schema.prisma")) return true;
  if (/(?:^|\/)(?:migrations|alembic|db\/migrate|flyway|liquibase)\//i.test(normalized)) return true;
  return false;
}
