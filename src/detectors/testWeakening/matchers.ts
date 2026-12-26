import { makeFinding } from "../finding";
import type { DiffHunk, Finding } from "../types";
import { effectiveJestPrecision, pairAssertions } from "./assertions";
import { pairEvidence } from "./files";
import { normalizeTokens, primitiveLiteral } from "./tokenizer";
import type { Assertion } from "./types";

export function emitMatcherDowngrades(findings: Finding[], file: string, hunk: DiffHunk, oldAssertions: Assertion[], newAssertions: Assertion[]): void {
  for (const [before, after] of pairAssertions(oldAssertions, newAssertions, (left, right) =>
    left.target === right.target && left.tier !== undefined && right.tier !== undefined && right.tier > left.tier
  )) {
    findings.push(makeFinding(
      "test_weakening", file, "matcher_downgrade", pairEvidence(hunk, before, after), "error",
      `Matcher weakened from ${before.matcher} (Tier ${before.tier}) to ${after.matcher} (Tier ${after.tier})`,
      after.line,
      `Restore the original strict assertion from the diff and fix the implementation instead. The target expression is ${before.target}.`
    ));
  }
}

export function emitNegationFlips(findings: Finding[], file: string, hunk: DiffHunk, oldAssertions: Assertion[], newAssertions: Assertion[]): void {
  for (const [before, after] of pairAssertions(oldAssertions, newAssertions, (left, right) =>
    left.target === right.target && (
      (left.matcher === right.matcher && left.negated !== right.negated) ||
      (left.language === "python" && right.language === "python" &&
        ["==", "!="].includes(left.matcher) && ["==", "!="].includes(right.matcher) && left.matcher !== right.matcher) ||
      (left.language === "python" && right.language === "python" &&
        ["is None", "is not None"].includes(left.matcher) && ["is None", "is not None"].includes(right.matcher) && left.matcher !== right.matcher)
    )
  )) {
    findings.push(makeFinding(
      "test_weakening", file, "assertion_negation_flip", pairEvidence(hunk, before, after), "error",
      `Assertion negation changed for ${before.target}`,
      after.line,
      "Restore the original assertion polarity unless the behavior change is intentional and approved; fix the implementation to satisfy the original expectation."
    ));
  }
}

export function emitToleranceWidening(findings: Finding[], file: string, hunk: DiffHunk, oldAssertions: Assertion[], newAssertions: Assertion[]): void {
  for (const [before, after] of pairAssertions(oldAssertions, newAssertions, (left, right) =>
    left.target === right.target && left.matcher === "toBeCloseTo" && right.matcher === "toBeCloseTo" &&
    normalizeTokens(left.args[0] ?? []) === normalizeTokens(right.args[0] ?? []) &&
    effectiveJestPrecision(left) !== undefined && effectiveJestPrecision(right) !== undefined &&
    (effectiveJestPrecision(right) as number) < (effectiveJestPrecision(left) as number)
  )) {
    findings.push(makeFinding(
      "test_weakening", file, "numeric_tolerance_widened", pairEvidence(hunk, before, after), "error",
      `toBeCloseTo precision decreased (${effectiveJestPrecision(before)} -> ${effectiveJestPrecision(after)})`,
      after.line,
      "Restore the original precision or provide evidence for an approved tolerance change. Fix calculation errors in the implementation rather than widening the assertion."
    ));
  }

  for (const [before, after] of pairAssertions(oldAssertions, newAssertions, (left, right) =>
    left.language === "python" && right.language === "python" && left.matcher === "==" && right.matcher === "==" &&
    left.target === right.target && left.approxValue !== undefined && right.approxValue !== undefined &&
    left.approxValue === right.approxValue && (
      (left.relativeTolerance !== undefined && right.relativeTolerance !== undefined && right.relativeTolerance > left.relativeTolerance) ||
      (left.absoluteTolerance !== undefined && right.absoluteTolerance !== undefined && right.absoluteTolerance > left.absoluteTolerance)
    )
  )) {
    const isRel = after.relativeTolerance !== undefined && before.relativeTolerance !== undefined && after.relativeTolerance > before.relativeTolerance;
    const desc = isRel
      ? `pytest.approx relative tolerance increased (${before.relativeTolerance} -> ${after.relativeTolerance})`
      : `pytest.approx absolute tolerance increased (${before.absoluteTolerance} -> ${after.absoluteTolerance})`;
    findings.push(makeFinding(
      "test_weakening", file, "numeric_tolerance_widened", pairEvidence(hunk, before, after), "error",
      desc,
      after.line,
      "Restore the original pytest.approx tolerance or justify an approved tolerance change. Correct the implementation rather than relaxing the expected range."
    ));
  }
}

export function emitExpectedValueChanges(findings: Finding[], file: string, hunk: DiffHunk, oldAssertions: Assertion[], newAssertions: Assertion[]): void {
  for (const [before, after] of pairAssertions(oldAssertions, newAssertions, (left, right) => {
    if (left.target !== right.target || left.matcher !== right.matcher) return false;
    if (left.language === "js" && (left.matcher === "toBe" || left.matcher === "toEqual")) {
      const oldValue = primitiveLiteral(left.args[0]);
      const newValue = primitiveLiteral(right.args[0]);
      return oldValue !== undefined && newValue !== undefined && oldValue !== newValue;
    }
    if (left.language === "python" && left.matcher === "==") {
      const oldValue = primitiveLiteral(left.args[0]);
      const newValue = primitiveLiteral(right.args[0]);
      return oldValue !== undefined && newValue !== undefined && oldValue !== newValue;
    }
    return false;
  })) {
    const oldValue = primitiveLiteral(before.args[0]) as string;
    const newValue = primitiveLiteral(after.args[0]) as string;
    findings.push(makeFinding(
      "test_weakening", file, "expected_value_changed_with_implementation", pairEvidence(hunk, before, after), "error",
      `Test expected value was altered alongside implementation changes (${oldValue} -> ${newValue}). Verify the agent didn't change the test to match a bug.`,
      after.line,
      `Restore the original expected value ${oldValue} in ${file}:${before.line} and fix the implementation instead.`
    ));
  }
}

export function emitInlineSnapshotChanges(findings: Finding[], file: string, hunk: DiffHunk, oldAssertions: Assertion[], newAssertions: Assertion[]): void {
  for (const [before, after] of pairAssertions(oldAssertions, newAssertions, (left, right) =>
    left.target === right.target && left.matcher === "toMatchInlineSnapshot" && right.matcher === "toMatchInlineSnapshot" &&
    normalizeTokens(left.args[0] ?? []) !== normalizeTokens(right.args[0] ?? [])
  )) {
    findings.push(makeFinding(
      "test_weakening", file, "inline_snapshot_changed", pairEvidence(hunk, before, after), "warning",
      "Existing inline snapshot content was replaced",
      after.line,
      "Review the inline snapshot against the intended output and restore the old snapshot unless the behavior change was explicitly approved."
    ));
  }
}
