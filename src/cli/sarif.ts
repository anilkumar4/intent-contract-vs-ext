import packageManifest from "../../package.json";
import type { Finding } from "../detectors/types";

export interface SarifLog {
  $schema: string;
  version: "2.1.0";
  runs: Array<{
    tool: {
      driver: {
        name: string;
        version: string;
        informationUri: string;
        rules: Array<{
          id: string;
          name: string;
          shortDescription: { text: string };
          helpUri: string;
          defaultConfiguration: { level: "error" | "warning" };
        }>;
      };
    };
    results: Array<{
      ruleId: string;
      level: "error" | "warning";
      message: { text: string };
      partialFingerprints?: { intentFindingId: string };
      properties?: { severity: "error" | "warning"; detector: string; rule: string };
      locations: Array<{
        physicalLocation: {
          artifactLocation: { uri: string; uriBaseId: string };
          region?: { startLine: number };
        };
      }>;
    }>;
  }>;
}

const DOCS_HELP_URI = "https://github.com/anilkumar4/intent-contract-vs-ext/blob/master/docs/vibe-coding-guide.md";

export function formatFindingsAsSarif(findings: Finding[], toolVersion = packageManifest.version): SarifLog {
  const rulesMap = new Map<string, SarifLog["runs"][number]["tool"]["driver"]["rules"][number]>();
  const results: SarifLog["runs"][number]["results"] = [];

  for (const finding of findings) {
    const ruleName = finding.rule ?? "violation";
    const ruleId = `intent-contract/${finding.detector}/${ruleName}`;
    const level: "error" | "warning" = finding.severity === "error" ? "error" : "warning";
    if (!rulesMap.has(ruleId)) {
      rulesMap.set(ruleId, {
        id: ruleId,
        name: `${finding.detector}:${ruleName}`,
        shortDescription: { text: finding.remediation ?? finding.message },
        helpUri: DOCS_HELP_URI,
        defaultConfiguration: { level }
      });
    }
    const physicalLocation: SarifLog["runs"][number]["results"][number]["locations"][number]["physicalLocation"] = {
      artifactLocation: { uri: finding.file.replace(/\\/g, "/"), uriBaseId: "%SRCROOT%" }
    };
    if (typeof finding.line === "number" && finding.line >= 1) {
      physicalLocation.region = { startLine: finding.line };
    }
    results.push({
      ruleId,
      level,
      message: { text: finding.message },
      partialFingerprints: { intentFindingId: finding.id },
      properties: { severity: finding.severity, detector: finding.detector, rule: ruleName },
      locations: [{ physicalLocation }]
    });
  }

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Intent Contract",
            version: toolVersion,
            informationUri: "https://github.com/anilkumar4/intent-contract-vs-ext",
            rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id))
          }
        },
        results
      }
    ]
  };
}
