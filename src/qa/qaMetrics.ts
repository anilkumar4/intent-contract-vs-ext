import path from "node:path";
import type { FileChange, Finding } from "../detectors/types";
import { analyzeTestImpact } from "./testImpact";

export interface QaFileMetrics {
  file: string;
  assertionDelta: number;
  matchersChanged: number;
  snapshotsChanged: number;
  mocksAdded: number;
  skipsAdded: number;
}

export interface QaIntegritySummary {
  files: QaFileMetrics[];
  untestedProductionFiles: string[];
}

export function computeQaIntegritySummary(changes: FileChange[], findings: Finding[]): QaIntegritySummary {
  const impact = analyzeTestImpact(changes, false);
  const byFile = new Map<string, QaFileMetrics>();

  const ensure = (file: string): QaFileMetrics => {
    let entry = byFile.get(file);
    if (!entry) {
      entry = { file, assertionDelta: 0, matchersChanged: 0, snapshotsChanged: 0, mocksAdded: 0, skipsAdded: 0 };
      byFile.set(file, entry);
    }
    return entry;
  };

  for (const change of changes) {
    const file = (change.newFile ?? change.file).replace(/\\/g, "/");
    if (!/\.(?:test|spec)\.[a-z0-9]+$/i.test(file) && !/(?:^|\/)test_.+\.py$|_test\.(?:py|go)$/i.test(file) && !/\.snap$/i.test(file)) {
      continue;
    }
    const row = ensure(file);
    if (/\.snap$/i.test(file)) {
      row.snapshotsChanged += 1;
      continue;
    }
    const addedAssertions = change.additions.filter((l) => /\b(?:expect|assert)\s*\(|\bassert\b/.test(l.text)).length;
    const deletedAssertions = change.deletions.filter((l) => /\b(?:expect|assert)\s*\(|\bassert\b/.test(l.text)).length;
    row.assertionDelta = addedAssertions - deletedAssertions;
    row.mocksAdded = change.additions.filter((l) => /\b(?:vi|jest)\.(?:do)?mock\s*\(|\b(?:vi|jest)\.spyOn\s*\(|\bpatch\s*\(/.test(l.text)).length;
    row.skipsAdded = change.additions.filter((l) => /\b(?:skip|only|xit|xtest|xdescribe|@Disabled|@Ignore|t\.Skip)\b/.test(l.text)).length;
  }

  for (const finding of findings) {
    const file = finding.file.replace(/\\/g, "/");
    if (finding.detector !== "test_weakening" && finding.detector !== "tautological_tests" && finding.detector !== "test_impact") continue;
    const row = ensure(file);
    if (finding.rule === "matcher_downgrade" || finding.rule === "assertion_negation_flip" || finding.rule === "assertion_dilution") {
      row.matchersChanged += 1;
    } else if (finding.rule === "inline_snapshot_changed" || finding.rule === "snapshot_modified" || finding.rule === "snapshot_deleted") {
      row.snapshotsChanged += 1;
    }
  }

  return {
    files: [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file)),
    untestedProductionFiles: impact.report.untestedProductionFiles
  };
}

export function isTestFileBasename(file: string): boolean {
  const base = path.posix.basename(file);
  return /\.(?:test|spec)\.[a-z0-9]+$/i.test(base) || /^test_.+\.py$/i.test(base) || /_test\.(?:py|go)$/i.test(base);
}
