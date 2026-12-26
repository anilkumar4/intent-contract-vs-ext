import fs from "node:fs/promises";
import path from "node:path";
import { summarizeHistory, type DriftHistoryEntry } from "./history";

export type HistoryExportFormat = "json" | "csv" | "sql";

function escapeCsvCell(value: string | number | undefined): string {
  const text = value === undefined ? "" : String(value);
  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, "\"\"")}"`;
  }
  return text;
}

function escapeSqlLiteral(value: string | number | undefined): string {
  if (value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Pure zero-dependency exporter for drift history supporting JSON, RFC 4180 CSV,
 * and portable SQLite/DuckDB/PostgreSQL SQL DDL + INSERT scripts (including a
 * commented DuckDB COPY-to-Parquet recipe without native addon VSIX bloat).
 */
export function formatHistoryExport(entries: DriftHistoryEntry[], format: HistoryExportFormat): string {
  const summary = summarizeHistory(entries);
  if (format === "json") {
    return JSON.stringify({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      summary,
      entries
    }, null, 2) + "\n";
  }

  if (format === "csv") {
    const header = [
      "timestamp",
      "contractName",
      "errorCount",
      "warningCount",
      "waiverCount",
      "archViolationCount",
      "frozenDebtCount",
      "totalMs"
    ].join(",");
    const rows = entries.map((e) => [
      escapeCsvCell(e.timestamp),
      escapeCsvCell(e.contractName),
      escapeCsvCell(e.errorCount),
      escapeCsvCell(e.warningCount),
      escapeCsvCell(e.waiverCount),
      escapeCsvCell(e.archViolationCount),
      escapeCsvCell(e.frozenDebtCount),
      escapeCsvCell(e.totalMs)
    ].join(","));
    return [header, ...rows].join("\n") + "\n";
  }

  // SQL DDL + INSERT seed (SQLite / DuckDB / PostgreSQL compatible)
  const lines = [
    "-- Intent Contract Drift History Export (SQLite / DuckDB / PostgreSQL compatible)",
    "-- To materialize Parquet offline with DuckDB:",
    "--   duckdb -c \"READ 'drift.sql'; COPY intent_drift_history TO 'drift.parquet' (FORMAT PARQUET);\"",
    "CREATE TABLE IF NOT EXISTS intent_drift_history (",
    "  timestamp TEXT NOT NULL,",
    "  contract_name TEXT NOT NULL,",
    "  error_count INTEGER NOT NULL,",
    "  warning_count INTEGER NOT NULL,",
    "  waiver_count INTEGER NOT NULL,",
    "  arch_violation_count INTEGER NOT NULL,",
    "  frozen_debt_count INTEGER NOT NULL,",
    "  total_ms REAL",
    ");",
    "BEGIN;"
  ];
  for (const e of entries) {
    lines.push(
      `INSERT INTO intent_drift_history (timestamp, contract_name, error_count, warning_count, waiver_count, arch_violation_count, frozen_debt_count, total_ms) VALUES (` +
      `${escapeSqlLiteral(e.timestamp)}, ${escapeSqlLiteral(e.contractName)}, ${escapeSqlLiteral(e.errorCount)}, ` +
      `${escapeSqlLiteral(e.warningCount)}, ${escapeSqlLiteral(e.waiverCount)}, ${escapeSqlLiteral(e.archViolationCount)}, ` +
      `${escapeSqlLiteral(e.frozenDebtCount)}, ${escapeSqlLiteral(e.totalMs)});`
    );
  }
  lines.push("COMMIT;", "");
  return lines.join("\n");
}

export async function writeHistoryExport(
  entries: DriftHistoryEntry[],
  format: HistoryExportFormat,
  outputPath: string
): Promise<string> {
  const content = formatHistoryExport(entries, format);
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, content, "utf8");
  return outputPath;
}
