import fs from "node:fs/promises";
import path from "node:path";
import { parquetWriteBuffer } from "hyparquet-writer";
import { summarizeHistory, type DriftHistoryEntry } from "./history";

export type HistoryExportFormat = "json" | "csv" | "sql" | "sqlite" | "parquet";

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

async function resolveBundledSqlWasmPath(): Promise<string> {
  const candidates = [
    path.join(__dirname, "sql-wasm.wasm"),
    path.resolve(__dirname, "../../dist/sql-wasm.wasm"),
    path.resolve(__dirname, "../../node_modules/sql.js/dist/sql-wasm.wasm")
  ];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      continue;
    }
  }
  throw new Error("Bundled sql-wasm.wasm runtime was not found.");
}

/**
 * Pure zero-native-addon text exporter for drift history supporting JSON,
 * RFC 4180 CSV, and portable SQLite/DuckDB/PostgreSQL SQL DDL + INSERT scripts.
 */
export function formatHistoryExport(entries: DriftHistoryEntry[], format: "json" | "csv" | "sql"): string {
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

  const lines = [
    "-- Intent Contract Drift History Export (SQLite / DuckDB / PostgreSQL compatible)",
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

/**
 * Generates a real binary SQLite 3 database (.sqlite / .db) using bundled pure-WASM
 * sql.js (zero native C++ addons, cross-platform across Windows, macOS & Remote Linux).
 */
export async function buildHistorySqliteBuffer(entries: DriftHistoryEntry[]): Promise<Uint8Array> {
  const sqlMod = await import("sql.js");
  const initSqlJs = typeof sqlMod === "function" ? sqlMod : sqlMod.default;
  const wasmPath = await resolveBundledSqlWasmPath();
  const wasmBinary = await fs.readFile(wasmPath);
  const SQL = await initSqlJs({
    wasmBinary: wasmBinary.buffer.slice(wasmBinary.byteOffset, wasmBinary.byteOffset + wasmBinary.byteLength)
  });
  const db = new SQL.Database();
  try {
    db.run(
      `CREATE TABLE IF NOT EXISTS intent_drift_history (
        timestamp TEXT NOT NULL,
        contract_name TEXT NOT NULL,
        error_count INTEGER NOT NULL,
        warning_count INTEGER NOT NULL,
        waiver_count INTEGER NOT NULL,
        arch_violation_count INTEGER NOT NULL,
        frozen_debt_count INTEGER NOT NULL,
        total_ms REAL
      );`
    );
    db.run("BEGIN TRANSACTION;");
    const stmt = db.prepare(
      `INSERT INTO intent_drift_history (
        timestamp, contract_name, error_count, warning_count, waiver_count, arch_violation_count, frozen_debt_count, total_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`
    );
    try {
      for (const e of entries) {
        stmt.run([
          e.timestamp,
          e.contractName,
          e.errorCount,
          e.warningCount,
          e.waiverCount,
          e.archViolationCount,
          e.frozenDebtCount,
          e.totalMs ?? null
        ]);
      }
    } finally {
      stmt.free();
    }
    db.run("COMMIT;");
    return db.export();
  } finally {
    db.close();
  }
}

/**
 * Generates a real binary Apache Parquet file (.parquet) using pure-JS hyparquet-writer
 * (zero native addons, cross-platform across Windows, macOS & Remote Linux).
 */
export function buildHistoryParquetBuffer(entries: DriftHistoryEntry[]): Uint8Array {
  const arrayBuffer = parquetWriteBuffer({
    codec: "UNCOMPRESSED",
    createdBy: "intent-contract",
    columnData: [
      { name: "timestamp", type: "STRING", nullable: false, data: entries.map((e) => e.timestamp) },
      { name: "contract_name", type: "STRING", nullable: false, data: entries.map((e) => e.contractName) },
      { name: "error_count", type: "INT32", nullable: false, data: Int32Array.from(entries.map((e) => e.errorCount)) },
      { name: "warning_count", type: "INT32", nullable: false, data: Int32Array.from(entries.map((e) => e.warningCount)) },
      { name: "waiver_count", type: "INT32", nullable: false, data: Int32Array.from(entries.map((e) => e.waiverCount)) },
      { name: "arch_violation_count", type: "INT32", nullable: false, data: Int32Array.from(entries.map((e) => e.archViolationCount)) },
      { name: "frozen_debt_count", type: "INT32", nullable: false, data: Int32Array.from(entries.map((e) => e.frozenDebtCount)) },
      { name: "total_ms", type: "DOUBLE", nullable: true, data: entries.map((e) => (e.totalMs ?? null)) }
    ]
  });
  return new Uint8Array(arrayBuffer);
}

export async function writeHistoryExport(
  entries: DriftHistoryEntry[],
  format: HistoryExportFormat,
  outputPath: string
): Promise<string> {
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  if (format === "sqlite") {
    await fs.writeFile(outputPath, await buildHistorySqliteBuffer(entries));
  } else if (format === "parquet") {
    await fs.writeFile(outputPath, buildHistoryParquetBuffer(entries));
  } else {
    await fs.writeFile(outputPath, formatHistoryExport(entries, format), "utf8");
  }
  return outputPath;
}
