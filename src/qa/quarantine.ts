import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { Finding } from "../detectors/types";
import { makeFinding } from "../detectors/finding";

const QuarantineEntrySchema = z.object({
  test_id: z.string().min(1),
  file: z.string().min(1).optional(),
  owner: z.string().min(1),
  ticket: z.string().min(1),
  reason: z.string().min(1).optional(),
  expires_at: z.string().min(1)
}).strict();

const QuarantineLedgerSchema = z.object({
  quarantine: z.array(QuarantineEntrySchema)
}).strict();

export type QuarantineEntry = z.infer<typeof QuarantineEntrySchema>;

export interface EvaluatedQuarantine {
  active: QuarantineEntry[];
  expired: QuarantineEntry[];
  invalid: Array<{ test_id: string; reason: string }>;
  findings: Finding[];
}

export async function loadQuarantineLedger(root: string, filePath = ".intent/quarantine.yaml"): Promise<QuarantineEntry[]> {
  const resolved = path.resolve(root, filePath);
  const rel = path.relative(root, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Quarantine ledger path escapes repository root: ${filePath}`);
  }
  let raw: string;
  try {
    raw = await fs.readFile(resolved, "utf8");
  } catch (err: unknown) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  const parsed = parseYaml(raw);
  if (parsed === null || parsed === undefined) return [];
  const validated = QuarantineLedgerSchema.parse(parsed);
  return validated.quarantine;
}

export function evaluateQuarantineLedger(entries: QuarantineEntry[], now = Date.now()): EvaluatedQuarantine {
  const active: QuarantineEntry[] = [];
  const expired: QuarantineEntry[] = [];
  const invalid: Array<{ test_id: string; reason: string }> = [];
  const findings: Finding[] = [];

  for (const entry of entries) {
    const expiryMs = Date.parse(entry.expires_at);
    const targetFile = entry.file ? entry.file.replace(/\\/g, "/") : ".intent/quarantine.yaml";
    if (!Number.isFinite(expiryMs)) {
      invalid.push({ test_id: entry.test_id, reason: `Invalid expires_at timestamp "${entry.expires_at}"` });
      findings.push(makeFinding(
        "test_impact", targetFile, "quarantine_invalid", entry.test_id, "error",
        `Quarantined test "${entry.test_id}" has invalid expires_at timestamp "${entry.expires_at}".`,
        1,
        "Provide a valid ISO-8601 expiration timestamp in .intent/quarantine.yaml.",
        `quarantine_invalid:${entry.test_id}`
      ));
      continue;
    }
    if (expiryMs <= now) {
      expired.push(entry);
      findings.push(makeFinding(
        "test_impact", targetFile, "quarantine_expired", `${entry.test_id} (${entry.ticket}, owner: ${entry.owner})`, "error",
        `Quarantined test "${entry.test_id}" expired on ${entry.expires_at} and must be fixed or re-evaluated (owner: ${entry.owner}, ticket: ${entry.ticket}).`,
        1,
        "Fix the flaky test and remove it from .intent/quarantine.yaml, or get approval to extend its ticket TTL.",
        `quarantine_expired:${entry.test_id}`
      ));
    } else {
      active.push(entry);
    }
  }

  return { active, expired, invalid, findings };
}
