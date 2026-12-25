import { createHash } from "node:crypto";
import type { DetectorId, Finding, Severity } from "./types";

function hashParts(parts: unknown[]): string {
  return createHash("sha256")
    .update(JSON.stringify(parts))
    .digest("hex")
    .slice(0, 24);
}

export function makeFinding(
  detector: DetectorId,
  file: string,
  rule: string,
  evidence: string,
  severity: Severity,
  message: string,
  line?: number,
  remediation?: string,
  anchor?: string
): Finding {
  const normalizedFile = file.replace(/\\/g, "/");
  const legacyId = hashParts([detector, normalizedFile, rule, evidence]);
  const id = anchor !== undefined ? hashParts([detector, normalizedFile, rule, anchor]) : legacyId;
  const evidenceHash = hashParts([evidence]);
  return {
    id,
    ...(id !== legacyId ? { legacyId } : {}),
    evidenceHash,
    detector,
    rule,
    severity,
    file: normalizedFile,
    ...(line === undefined ? {} : { line }),
    message,
    evidence,
    ...(remediation ? { remediation } : {})
  };
}
