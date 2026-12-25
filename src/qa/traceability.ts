import type { Finding } from "../detectors/types";
import { makeFinding } from "../detectors/finding";

export interface RequirementCheckResult {
  matched: string[];
  missing: string[];
  findings: Finding[];
}

export function checkRequirementTraceability(
  requirements: string[],
  testSources: Array<{ file: string; content: string }>
): RequirementCheckResult {
  const uniqueReqs = [...new Set(requirements.map((r) => r.trim()).filter(Boolean))];
  if (uniqueReqs.length === 0) return { matched: [], missing: [], findings: [] };

  const matched: string[] = [];
  const missing: string[] = [];
  const findings: Finding[] = [];

  for (const req of uniqueReqs) {
    const found = testSources.some((src) => src.content.includes(req));
    if (found) {
      matched.push(req);
    } else {
      missing.push(req);
      findings.push(makeFinding(
        "test_weakening", "tests", "missing_requirement_test", req, "warning",
        `Requirement "${req}" has no matching test title or tag in the repository tests.`,
        1,
        `Add a test referencing "${req}" in its name or description.`,
        `req:${req}`
      ));
    }
  }
  return { matched, missing, findings };
}
