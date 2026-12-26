import { MultiLangStructuralAdapter } from "../../ast/multiLangAdapter";
import { makeFinding } from "../finding";
import type { FileChange, Finding } from "../types";
import { changeEvidence, firstChangedLine } from "./files";

export function emitMultiLangWeakening(
  findings: Finding[],
  file: string,
  change: FileChange,
  lang: "go" | "java" | "kotlin" | "csharp" | "rust"
): void {
  const skipPattern = lang === "go"
    ? /\bt\.(?:Skip|Skipf|SkipNow)\s*\(/
    : lang === "rust"
      ? /#\[\s*ignore\b/
      : lang === "csharp"
        ? /\bSkip\s*=|\[\s*Ignore\b|\bAssert\.Ignore\s*\(/
        : /@(?:Disabled|Ignore)\b|\bAssumptions\.assumeTrue\s*\(\s*false\b/;

  for (const added of change.additions) {
    if (skipPattern.test(added.text)) {
      findings.push(makeFinding(
        "test_weakening", file, "disabled_test", added.text.trim(), "error",
        `Added skipped or disabled test marker in ${lang} test (${added.text.trim()})`,
        added.newLine ?? 1,
        "Remove the skip/ignore marker and fix the underlying test failure.",
        `${lang}_skip:${added.newLine ?? 1}`
      ));
    }
  }

  const assertionRegex = lang === "go"
    ? /\b(?:assert|require)\.[A-Za-z0-9_]+\s*\(|\bt\.(?:Errorf|Fatalf|Error|Fatal)\s*\(/g
    : lang === "rust"
      ? /\b(?:assert_eq!|assert_ne!|assert!|matches!)\s*\(/g
      : lang === "csharp"
        ? /\b(?:Assert\.[A-Za-z0-9_]+|Should\(\)\.[A-Za-z0-9_]+)\s*\(/g
        : /\b(?:Assertions\.)?(?:assert[A-Z]\w*|assertThat|verify)\s*\(/g;

  const blockRegex = lang === "go"
    ? /\bfunc\s+Test[A-Za-z0-9_]*\s*\(/g
    : lang === "rust"
      ? /#\[\s*(?:tokio::)?test\b/g
      : lang === "csharp"
        ? /\[\s*(?:Fact|Theory|Test|TestMethod)\b/g
        : /@(?:Test|ParameterizedTest)\b/g;

  const countMatches = (lines: Array<{ text: string }>, re: RegExp): number =>
    lines.reduce((total, l) => total + (l.text.match(re)?.length ?? 0), 0);

  if (change.status === "M") {
    const oldBlocks = countMatches(change.deletions, blockRegex);
    const newBlocks = countMatches(change.additions, blockRegex);
    if (oldBlocks > newBlocks) {
      findings.push(makeFinding(
        "test_weakening", file, "net_test_block_loss", changeEvidence(change), "error",
        `Test block count decreased (${oldBlocks} removed, ${newBlocks} added)`,
        firstChangedLine(change, "delete"),
        "Restore the removed test block or replace it with an equally meaningful test."
      ));
    }

    const oldAssertions = countMatches(change.deletions, assertionRegex);
    const newAssertions = countMatches(change.additions, assertionRegex);
    if (oldAssertions > newAssertions) {
      findings.push(makeFinding(
        "test_weakening", file, "net_assertion_loss", changeEvidence(change), "error",
        `Assertion count decreased (${oldAssertions} removed, ${newAssertions} added)`,
        firstChangedLine(change, "delete"),
        "Restore the removed assertions instead of deleting test expectations."
      ));
    }

    const strictRe = lang === "go"
      ? /\b(?:assert|require)\.Equal\s*\(/
      : lang === "rust"
        ? /\bassert_eq!\s*\(/
        : lang === "csharp"
          ? /\bAssert\.Equal\s*\(/
          : /\b(?:Assertions\.)?assertEquals\s*\(/;
    const weakRe = lang === "go"
      ? /\b(?:assert|require)\.(?:NotNil|True)\s*\(/
      : lang === "rust"
        ? /\bassert!\s*\(/
        : lang === "csharp"
          ? /\bAssert\.(?:NotNull|True)\s*\(/
          : /\b(?:Assertions\.)?assert(?:NotNull|True)\s*\(/;

    if (change.deletions.some((d) => strictRe.test(d.text)) && change.additions.some((a) => weakRe.test(a.text)) &&
      !change.additions.some((a) => strictRe.test(a.text))) {
      findings.push(makeFinding(
        "test_weakening", file, "matcher_downgrade", changeEvidence(change), "error",
        `Strict equality assertion was downgraded to a weaker check in ${lang} test`,
        firstChangedLine(change, "add"),
        "Restore the strict equality assertion and fix the implementation."
      ));
    }

    const deltaRe = lang === "go"
      ? /\bInDelta\s*\([^,]+,[^,]+,[^,]+,\s*(\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i
      : /\bassertEquals\s*\([^,]+,[^,]+,\s*(\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i;
    const oldDelta = change.deletions.map((d) => deltaRe.exec(d.text)?.[1]).find(Boolean);
    const newDelta = change.additions.map((a) => deltaRe.exec(a.text)?.[1]).find(Boolean);
    if (oldDelta && newDelta && Number(newDelta) > Number(oldDelta)) {
      findings.push(makeFinding(
        "test_weakening", file, "numeric_tolerance_widened", `${oldDelta} -> ${newDelta}`, "error",
        `Numeric assertion tolerance widened (${oldDelta} → ${newDelta}) in ${lang} test`,
        firstChangedLine(change, "add"),
        "Restore the original tolerance and fix calculation accuracy."
      ));
    }
  }

  // AST-based empty test block & skip check when full file content is available
  if (change.afterContent !== undefined) {
    const adapter = new MultiLangStructuralAdapter();
    const afterBlocks = adapter.extractTestBlocks(change.afterContent, file);
    const beforeBlocks = change.beforeContent !== undefined
      ? adapter.extractTestBlocks(change.beforeContent, file)
      : [];
    const beforeSkipped = new Set(beforeBlocks.filter((b) => b.skipped).map((b) => b.name));
    const beforeEmpty = new Set(beforeBlocks.filter((b) => b.assertions.length === 0).map((b) => b.name));
    const changedLines = new Set(change.additions.map((a) => a.newLine).filter((n): n is number => n !== undefined));
    const existingSkipLines = new Set(findings.filter((f) => f.file === file && f.rule === "disabled_test").map((f) => f.line));

    for (const block of afterBlocks) {
      const touched = change.status === "A" || [...changedLines].some((ln) => ln >= block.startLine && ln <= block.endLine);
      if (block.skipped && !beforeSkipped.has(block.name) && !existingSkipLines.has(block.startLine) && touched) {
        findings.push(makeFinding(
          "test_weakening", file, "disabled_test", `${block.name} (skipped)`, "error",
          `Added skipped or disabled test marker in ${lang} test "${block.name}"`,
          block.startLine,
          "Remove the skip/ignore marker and fix the underlying test failure.",
          `${lang}_skip:${block.startLine}`
        ));
      }
      const isNewlyEmpty = change.beforeContent !== undefined ? !beforeEmpty.has(block.name) : true;
      if (block.assertions.length === 0 && (touched || (isNewlyEmpty && change.beforeContent === undefined))) {
        findings.push(makeFinding(
          "test_weakening", file, "empty_test_block", `${block.name} (no assertions)`, "error",
          `Empty test block "${block.name}" contains no assertions`,
          block.startLine,
          "Add meaningful assertions to this test block."
        ));
      }
    }
  }
}
