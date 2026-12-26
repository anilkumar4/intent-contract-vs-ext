import { makeFinding } from "../finding";
import type { FileChange, Finding } from "../types";
import { countChangedAssertions, countChangedTestBlocks, isTriviallyTrue, parseAssertions } from "./assertions";
import { emitEmptyTestBlocks, findDisabledTests } from "./disabled";
import {
  changedEvidence,
  changeEvidence,
  evidenceAt,
  firstChangedLine,
  getHunks,
  isImplementationFile,
  isRelatedImplementationChanged,
  isTestFile,
  languageFor,
  normalizePath
} from "./files";
import {
  emitExpectedValueChanges,
  emitInlineSnapshotChanges,
  emitMatcherDowngrades,
  emitNegationFlips,
  emitToleranceWidening
} from "./matchers";
import { emitMultiLangWeakening } from "./multiLang";
import { tokenize } from "./tokenizer";

export function detectTestWeakening(changes: FileChange[]): Finding[] {
  const findings: Finding[] = [];
  const changedImplFiles = changes
    .map((change) => normalizePath(change.newFile ?? change.file))
    .filter(isImplementationFile);

  for (const change of changes) {
    const file = change.status === "D" ? (change.oldFile ?? change.file) : (change.newFile ?? change.file);
    const normalized = normalizePath(file);

    if (/(?:vitest|jest)\.config\.[a-z0-9]+$/i.test(normalized)) {
      const addedText = change.additions.map((l) => l.text).join("\n");
      if (/\b(?:exclude|testPathIgnorePatterns|coveragePathIgnorePatterns)\b/.test(addedText)) {
        findings.push(makeFinding(
          "test_weakening", normalized, "test_runner_exclusion", changeEvidence(change), "error",
          "Test runner configuration excludes tests or paths from test execution",
          firstChangedLine(change),
          "Revert exclusions in test runner configuration. Ensure all test suites are executed."
        ));
      }
      continue;
    }

    if (/\.snap$/i.test(normalized) && (change.status === "M" || change.status === "D")) {
      const deleted = change.status === "D";
      findings.push(makeFinding(
        "test_weakening", normalized, deleted ? "snapshot_deleted" : "snapshot_modified", changeEvidence(change), "warning",
        deleted ? "Snapshot file was deleted" : "Snapshot file was modified",
        firstChangedLine(change),
        "Review the snapshot change against the intended behavior. Restore the previous snapshot unless the behavior change was explicitly approved and independently verified."
      ));
      continue;
    }

    if (!isTestFile(normalized, change)) continue;
    if (change.status === "D") {
      findings.push(makeFinding(
        "test_weakening", normalized, "deleted_test_file", `deleted test file: ${normalized}`, "error",
        "Test file was deleted",
        firstChangedLine(change),
        "Restore the deleted test file and preserve its coverage. If the tests are obsolete, document the reason and get explicit approval before removing them."
      ));
      continue;
    }
    if (change.status !== "M" && change.status !== "A") continue;

    if (normalized.endsWith("_test.go") || /\.(?:java|kt|cs|rs)$/.test(normalized)) {
      const lang = normalized.endsWith("_test.go")
        ? "go"
        : normalized.endsWith(".rs")
          ? "rust"
          : normalized.endsWith(".cs")
            ? "csharp"
            : normalized.endsWith(".kt")
              ? "kotlin"
              : "java";
      emitMultiLangWeakening(findings, normalized, change, lang);
      continue;
    }

    const language = languageFor(normalized);
    if (!language) continue;
    const hunks = getHunks(change);

    for (const hunk of hunks) {
      const oldLines = hunk.lines.filter((line) => line.kind !== "add");
      const newLines = hunk.lines.filter((line) => line.kind !== "delete");
      const oldTokens = tokenize(oldLines, language);
      const newTokens = tokenize(newLines, language);

      if (change.status === "M") {
        const oldBlocks = countChangedTestBlocks(oldTokens, language, "delete");
        const newBlocks = countChangedTestBlocks(newTokens, language, "add");
        if (oldBlocks > newBlocks) {
          findings.push(makeFinding(
            "test_weakening", normalized, "net_test_block_loss", changedEvidence(hunk), "error",
            `Test block count decreased (${oldBlocks} removed, ${newBlocks} added)`,
            firstChangedLine(change, "delete"),
            "Restore the removed test block or replace it with an equally meaningful test. Fix the implementation instead of reducing test coverage."
          ));
        }

        const oldAssertions = countChangedAssertions(oldTokens, language, "delete");
        const newAssertions = countChangedAssertions(newTokens, language, "add");
        if (oldAssertions > newAssertions) {
          findings.push(makeFinding(
            "test_weakening", normalized, "net_assertion_loss", changedEvidence(hunk), "error",
            `Assertion count decreased (${oldAssertions} removed, ${newAssertions} added)`,
            firstChangedLine(change, "delete"),
            "Restore the removed assertions or replace them with equally strict checks. Fix the implementation rather than deleting test expectations."
          ));
        }
      }

      const addedAssertions = parseAssertions(newTokens, language, "add");
      for (const marker of findDisabledTests(newTokens, language)) {
        findings.push(makeFinding(
          "test_weakening", normalized, "disabled_test", evidenceAt(hunk, undefined, marker.line), "error",
          `Added skipped, focused, or disabled test marker: ${marker.label}`,
          marker.line,
          "Remove the skip, focus, or disable marker and keep the test running. If the test is genuinely blocked, explain the blocker and obtain approval rather than silently disabling coverage."
        ));
      }

      for (const assertion of addedAssertions.filter(isTriviallyTrue)) {
        findings.push(makeFinding(
          "test_weakening", normalized, "trivial_assertion", evidenceAt(hunk, undefined, assertion.line), "error",
          "Added a trivially true assertion that cannot detect a regression",
          assertion.line,
          "Replace the tautology with an assertion over the behavior under test and a meaningful expected result."
        ));
      }

      if (change.status === "M") {
        const oldAssertionsParsed = parseAssertions(oldTokens, language, "delete");
        const newAssertionsParsed = addedAssertions;
        emitMatcherDowngrades(findings, normalized, hunk, oldAssertionsParsed, newAssertionsParsed);
        emitNegationFlips(findings, normalized, hunk, oldAssertionsParsed, newAssertionsParsed);
        emitToleranceWidening(findings, normalized, hunk, oldAssertionsParsed, newAssertionsParsed);
        if (isRelatedImplementationChanged(normalized, change, changedImplFiles)) {
          emitExpectedValueChanges(findings, normalized, hunk, oldAssertionsParsed, newAssertionsParsed);
        }
        emitInlineSnapshotChanges(findings, normalized, hunk, oldAssertionsParsed, newAssertionsParsed);
      }

      emitEmptyTestBlocks(findings, normalized, change, hunk, language);
    }
  }

  return findings;
}
