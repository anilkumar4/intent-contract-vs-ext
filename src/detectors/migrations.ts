import crypto from "node:crypto";
import type { Contract, FileChange, Finding } from "./types";
import { makeFinding } from "./finding";

const SQL_DESTRUCTIVE_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /\bDROP\s+TABLE\b/i, rule: "migration_drop_table", label: "DROP TABLE" },
  { regex: /\bDROP\s+COLUMN\b/i, rule: "migration_drop_column", label: "DROP COLUMN" },
  { regex: /\bDROP\s+DATABASE\b/i, rule: "migration_drop_database", label: "DROP DATABASE" },
  { regex: /\bDROP\s+SCHEMA\b/i, rule: "migration_drop_schema", label: "DROP SCHEMA" },
  { regex: /\bDROP\s+INDEX\b/i, rule: "migration_drop_index", label: "DROP INDEX" },
  { regex: /\bTRUNCATE\s+(?:TABLE\s+)?[A-Za-z_"`]/i, rule: "migration_truncate", label: "TRUNCATE" },
  { regex: /\bALTER\s+COLUMN\b[\s\S]*?\b(?:TYPE|SET\s+DATA\s+TYPE)\b/i, rule: "migration_alter_column_type", label: "ALTER COLUMN TYPE" },
  { regex: /\bRENAME\s+(?:TABLE|COLUMN|TO)\b/i, rule: "migration_rename", label: "RENAME TABLE/COLUMN" }
];

const CODE_DESTRUCTIVE_PATTERNS: Array<{ regex: RegExp; rule: string; label: string }> = [
  { regex: /\bop\.drop_table\s*\(/i, rule: "migration_drop_table", label: "op.drop_table()" },
  { regex: /\bop\.drop_column\s*\(/i, rule: "migration_drop_column", label: "op.drop_column()" },
  { regex: /\bdropTable\s*\(/i, rule: "migration_drop_table", label: "dropTable()" },
  { regex: /\bdropColumn\s*\(/i, rule: "migration_drop_column", label: "dropColumn()" },
  { regex: /\bmigrations\.DeleteModel\s*\(/, rule: "migration_drop_table", label: "Django DeleteModel" },
  { regex: /\bmigrations\.RemoveField\s*\(/, rule: "migration_drop_column", label: "Django RemoveField" },
  { regex: /\bmigrations\.Rename(?:Model|Field)\s*\(/, rule: "migration_rename", label: "Django RenameModel/Field" }
];

const DDL_PATTERN = /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|INDEX|COLUMN|SCHEMA|DATABASE|VIEW)\b/i;
const ROLLBACK_MARKER = /(?:--\s*(?:down|rollback|migrate:down)|def\s+downgrade\b|exports\.down\b)/i;

function anchorHash(rule: string, text: string): string {
  const digest = crypto.createHash("sha256").update(text).digest("hex").slice(0, 12);
  return `${rule}:${digest}`;
}

function stripSqlCommentsPreserveNewlines(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/--[^\n]*/g, (line) => " ".repeat(line.length));
}

function detectSqlStatements(file: string, beforeSql: string, afterSql: string, additions: FileChange["additions"]): Finding[] {
  const findings: Finding[] = [];
  const cleanedAfter = stripSqlCommentsPreserveNewlines(afterSql);
  const cleanedBefore = stripSqlCommentsPreserveNewlines(beforeSql);
  const priorSet = new Set(
    cleanedBefore.split(";").map((s) => s.replace(/\s+/g, " ").trim().toLowerCase()).filter(Boolean)
  );
  const addedLines = new Set(additions.map((a) => a.newLine).filter((n): n is number => n !== undefined));

  let cursor = 0;
  for (const part of cleanedAfter.split(";")) {
    const startOffset = cursor;
    cursor += part.length + 1;
    const normalized = part.replace(/\s+/g, " ").trim();
    if (!normalized) continue;
    if (priorSet.has(normalized.toLowerCase())) continue;

    const startLine = afterSql.slice(0, startOffset).split(/\n/).length;
    const endLine = startLine + part.split(/\n/).length - 1;
    if (addedLines.size > 0 && ![...addedLines].some((l) => l >= startLine && l <= endLine)) {
      continue;
    }

    for (const pattern of SQL_DESTRUCTIVE_PATTERNS) {
      if (!pattern.regex.test(part)) continue;
      findings.push(makeFinding(
        "migrations", file, pattern.rule, normalized, "error",
        `Destructive migration detected (${pattern.label}) in ${file}.`,
        startLine,
        "Use an expand-and-contract migration pattern or explicitly approve and verify backup/rollback steps.",
        anchorHash(pattern.rule, `${file}:${startLine}:${normalized}`)
      ));
    }
    if (/\bDELETE\s+FROM\s+[A-Za-z_"`]/i.test(part) && !/\bWHERE\b/i.test(part)) {
      findings.push(makeFinding(
        "migrations", file, "migration_delete_without_where", normalized, "error",
        `Destructive migration detected (DELETE FROM without WHERE) in ${file}.`,
        startLine,
        "Add a WHERE predicate or document an approved full-table purge.",
        anchorHash("migration_delete_without_where", `${file}:${startLine}:${normalized}`)
      ));
    }
  }
  return findings;
}

function parsePrismaModels(schema: string): Map<string, Map<string, { optional: boolean; hasDefault: boolean }>> {
  const models = new Map<string, Map<string, { optional: boolean; hasDefault: boolean }>>();
  const modelRe = /\bmodel\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g;
  for (const match of schema.matchAll(modelRe)) {
    const modelName = match[1];
    const fields = new Map<string, { optional: boolean; hasDefault: boolean }>();
    for (const rawLine of match[2].split(/\r?\n/)) {
      const line = rawLine.replace(/\/\/.*$/, "").trim();
      if (!line || line.startsWith("@@")) continue;
      const fm = /^([A-Za-z_]\w*)\s+([A-Za-z_][\w[\]]*(\?)?)/.exec(line);
      if (!fm) continue;
      fields.set(fm[1], { optional: Boolean(fm[3]), hasDefault: /@default\s*\(/.test(line) });
    }
    models.set(modelName, fields);
  }
  return models;
}

function comparePrismaSchemas(file: string, before: string, after: string): Finding[] {
  const prev = parsePrismaModels(before);
  const next = parsePrismaModels(after);
  const findings: Finding[] = [];
  for (const [modelName, prevFields] of prev) {
    const nextFields = next.get(modelName);
    if (!nextFields) {
      findings.push(makeFinding(
        "migrations", file, "migration_drop_table", `model ${modelName} removed`, "error",
        `Destructive Prisma schema change: model "${modelName}" was removed.`,
        1,
        "Deprecate and drain the table using expand-and-contract before removing the Prisma model.",
        anchorHash("prisma_drop_model", modelName)
      ));
      continue;
    }
    for (const fieldName of prevFields.keys()) {
      if (!nextFields.has(fieldName)) {
        findings.push(makeFinding(
          "migrations", file, "migration_drop_column", `${modelName}.${fieldName} removed`, "error",
          `Destructive Prisma schema change: field "${modelName}.${fieldName}" was removed.`,
          1,
          "Stop reading/writing the column in code before dropping it from schema.prisma.",
          anchorHash("prisma_drop_field", `${modelName}.${fieldName}`)
        ));
      }
    }
    for (const [fieldName, nextInfo] of nextFields) {
      if (!prevFields.has(fieldName) && !nextInfo.optional && !nextInfo.hasDefault) {
        findings.push(makeFinding(
          "migrations", file, "migration_required_field_added", `${modelName}.${fieldName}`, "warning",
          `Risky Prisma schema change: required field "${modelName}.${fieldName}" added without optional '?' or @default().`,
          1,
          "Make the field optional or add @default(...) for zero-downtime migration.",
          anchorHash("prisma_req_field", `${modelName}.${fieldName}`)
        ));
      }
    }
  }
  return findings;
}

export function detectDestructiveMigrations(changes: FileChange[], contract: Contract): Finding[] {
  if (!contract.forbid.includes("destructive_migrations")) return [];
  const findings: Finding[] = [];

  for (const change of changes) {
    if (change.status === "D") continue;
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (!isMigrationFile(file)) continue;
    const lower = file.toLowerCase();

    if (lower.endsWith(".prisma") && change.beforeContent !== undefined && change.afterContent !== undefined) {
      findings.push(...comparePrismaSchemas(file, change.beforeContent, change.afterContent));
      continue;
    }

    if (lower.endsWith(".sql") && change.afterContent !== undefined) {
      findings.push(...detectSqlStatements(file, change.beforeContent ?? "", change.afterContent, change.additions));
      const cleaned = stripSqlCommentsPreserveNewlines(change.afterContent);
      if (DDL_PATTERN.test(cleaned) && !ROLLBACK_MARKER.test(change.afterContent)) {
        findings.push(makeFinding(
          "migrations", file, "migration_missing_rollback", "DDL change without down/rollback section", "warning",
          `SQL migration ${file} contains DDL changes without a rollback / '-- down' section.`,
          1,
          "Add a corresponding '-- down' / rollback section or confirm rollback strategy before applying.",
          `missing_rollback:${file}`
        ));
      }
      continue;
    }

    for (const added of change.additions) {
      const text = added.text.trim();
      if (!text || text.startsWith("--") || text.startsWith("#") || text.startsWith("//")) continue;
      for (const pattern of [...SQL_DESTRUCTIVE_PATTERNS, ...CODE_DESTRUCTIVE_PATTERNS]) {
        if (!pattern.regex.test(text)) continue;
        findings.push(makeFinding(
          "migrations", file, pattern.rule, text, "error",
          `Destructive migration detected (${pattern.label}) in ${file}.`,
          added.newLine ?? 1,
          "Use an expand-and-contract migration pattern or explicitly approve and verify backup/rollback steps.",
          anchorHash(pattern.rule, `${file}:${added.newLine ?? 1}:${text}`)
        ));
      }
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
