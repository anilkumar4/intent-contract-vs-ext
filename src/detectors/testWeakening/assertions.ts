import { tierOne, tierThree, tierTwo, type Assertion, type Language, type Side, type Token } from "./types";
import {
  changedLineIn,
  changedToken,
  findCallOpen,
  matchesAt,
  matchingIndex,
  normalizeTokens,
  precision,
  primitiveLiteral,
  splitArguments,
  topLevelIndex
} from "./tokenizer";

export function parseAssertions(tokens: Token[], language: Language, side: Side): Assertion[] {
  return language === "js" ? parseJavascriptAssertions(tokens, side) : parsePythonAssertions(tokens, side);
}

function parseJavascriptAssertions(tokens: Token[], side: Side): Assertion[] {
  const assertions: Assertion[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].value !== "expect" || tokens[index + 1]?.value !== "(") continue;
    const targetEnd = matchingIndex(tokens, index + 1, "(", ")");
    if (targetEnd < 0) continue;
    const targetTokens = tokens.slice(index + 2, targetEnd);
    let cursor = targetEnd + 1;
    let negated = false;
    let matcher: string | undefined;
    let args: Token[][] = [];
    let end = targetEnd;
    while (tokens[cursor]?.value === "." && tokens[cursor + 1]?.kind === "identifier") {
      const name = tokens[cursor + 1].value;
      if (name === "not") {
        negated = !negated;
        cursor += 2;
        continue;
      }
      if (["resolves", "rejects", "eventually"].includes(name)) {
        cursor += 2;
        continue;
      }
      if (tokens[cursor + 2]?.value !== "(") break;
      const argsEnd = matchingIndex(tokens, cursor + 2, "(", ")");
      if (argsEnd < 0) break;
      matcher = name;
      args = splitArguments(tokens.slice(cursor + 3, argsEnd));
      end = argsEnd;
      break;
    }
    if (!matcher || !isKnownMatcher(matcher)) continue;
    const source = tokens.slice(index, end + 1);
    const changed = source.some((token) => token.change === side);
    if (!changed) continue;
    assertions.push({
      language: "js",
      target: normalizeTokens(targetTokens),
      matcher,
      tier: matcherTier(matcher),
      args,
      negated,
      line: changedLineIn(source, side) ?? tokens[index].line,
      changed,
      source
    });
  }
  return assertions;
}

function parsePythonAssertions(tokens: Token[], side: Side): Assertion[] {
  const assertions: Assertion[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].value !== "assert" || tokens[index - 1]?.value === ".") continue;
    let end = index + 1;
    let depth = 0;
    while (end < tokens.length) {
      const value = tokens[end].value;
      if (tokens[end].line > tokens[index].line && depth === 0) break;
      if (["(", "[", "{"].includes(value)) depth += 1;
      if ([")", "]", "}"].includes(value)) depth = Math.max(0, depth - 1);
      if (value === ";" && depth === 0) break;
      end += 1;
    }
    let expression = tokens.slice(index + 1, end);
    const comma = topLevelIndex(expression, ",");
    if (comma >= 0) expression = expression.slice(0, comma);
    let negated = false;
    if (expression[0]?.value === "not") {
      negated = true;
      expression = expression.slice(1);
    }
    const operatorIndex = findPythonOperator(expression);
    let targetTokens: Token[];
    let matcher: string;
    let args: Token[][];
    let approxValue: string | undefined;
    let relativeTolerance: number | undefined;
    let absoluteTolerance: number | undefined;

    if (operatorIndex >= 0) {
      const operator = pythonOperatorAt(expression, operatorIndex);
      targetTokens = expression.slice(0, operatorIndex);
      const right = expression.slice(operatorIndex + operator.width);
      matcher = operator.name;
      args = [right];
      if (matcher === "is not None") negated = true;
      if (matcher === "!=") negated = true;
      const approx = parsePytestApprox(right);
      if (approx) {
        approxValue = approx.expected;
        relativeTolerance = approx.relativeTolerance;
        absoluteTolerance = approx.absoluteTolerance;
      }
    } else if (isCallExpression(expression, "bool")) {
      targetTokens = expression;
      matcher = "bool";
      args = [];
    } else {
      targetTokens = expression;
      matcher = "truthy";
      args = [];
    }
    const source = tokens.slice(index, end);
    const changed = source.some((token) => token.change === side);
    if (!changed) continue;
    assertions.push({
      language: "python",
      target: normalizeTokens(targetTokens),
      matcher,
      tier: matcherTier(matcher),
      args,
      negated,
      line: changedLineIn(source, side) ?? tokens[index].line,
      changed,
      source,
      ...(approxValue === undefined ? {} : { approxValue }),
      ...(relativeTolerance === undefined ? {} : { relativeTolerance }),
      ...(absoluteTolerance === undefined ? {} : { absoluteTolerance })
    });
  }
  return assertions;
}

function findPythonOperator(tokens: Token[]): number {
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (depth === 0 && ["==", "!=", "in"].includes(value)) return index;
    if (depth === 0 && value === "is") return index;
    if (["(", "[", "{"].includes(value)) depth += 1;
    if ([")", "]", "}"].includes(value)) depth = Math.max(0, depth - 1);
  }
  return -1;
}

function pythonOperatorAt(tokens: Token[], index: number): { name: string; width: number } {
  if (tokens[index].value === "is" && tokens[index + 1]?.value === "not" && tokens[index + 2]?.value === "None") {
    return { name: "is not None", width: 3 };
  }
  if (tokens[index].value === "is" && tokens[index + 1]?.value === "None") return { name: "is None", width: 2 };
  return { name: tokens[index].value, width: 1 };
}

function parsePytestApprox(tokens: Token[]): { expected: string; relativeTolerance?: number; absoluteTolerance?: number } | undefined {
  if (!matchesAt(tokens, 0, ["pytest", ".", "approx", "("])) return undefined;
  const open = 3;
  const close = matchingIndex(tokens, open, "(", ")");
  if (close < 0) return undefined;
  const args = splitArguments(tokens.slice(open + 1, close));
  const expected = normalizeTokens(args[0] ?? []);
  let relativeTolerance: number | undefined;
  let absoluteTolerance: number | undefined;
  for (const arg of args.slice(1)) {
    const equals = arg.findIndex((token) => token.value === "=");
    if (equals > 0) {
      const paramName = arg[equals - 1].value;
      const valueStr = arg.slice(equals + 1).map((t) => t.value).join("");
      const value = Number(valueStr);
      if (Number.isFinite(value)) {
        if (paramName === "rel") relativeTolerance = value;
        if (paramName === "abs") absoluteTolerance = value;
      }
    }
  }
  return {
    expected,
    ...(relativeTolerance === undefined ? {} : { relativeTolerance }),
    ...(absoluteTolerance === undefined ? {} : { absoluteTolerance })
  };
}

function isCallExpression(tokens: Token[], name: string): boolean {
  return tokens[0]?.value === name && tokens[1]?.value === "(" && matchingIndex(tokens, 1, "(", ")") === tokens.length - 1;
}

export function isTriviallyTrue(assertion: Assertion): boolean {
  if (assertion.language === "js") {
    const actual = normalizeTokens(assertion.source.slice(2, matchingIndex(assertion.source, 1, "(", ")")));
    const expectedRaw = normalizeTokens(assertion.args[0] ?? []);
    const expected = primitiveLiteral(assertion.args[0]);
    if (assertion.matcher === "toBeTruthy") return (!assertion.negated && actual === "true") || (assertion.negated && ["false", "null", "undefined", "0", "\"\"", "''"].includes(actual));
    if (assertion.matcher === "toBeFalsy") return (!assertion.negated && ["false", "null", "undefined", "0", "\"\"", "''"].includes(actual)) || (assertion.negated && actual === "true");
    if (assertion.matcher === "toBeNull") return (!assertion.negated && actual === "null") || (assertion.negated && actual !== "" && ["undefined", "true", "false"].includes(actual));
    if (assertion.matcher === "toBeUndefined") return !assertion.negated && actual === "undefined";
    if (assertion.matcher === "toBe" || assertion.matcher === "toEqual" || assertion.matcher === "toStrictEqual") {
      if (!assertion.negated && actual.length > 0 && actual === expectedRaw) return true;
      if (!assertion.negated && expected !== undefined && expected === actual && ["true", "false", "1", "null"].includes(actual)) return true;
    }
    return false;
  }

  const actual = assertion.target;
  const expectedRaw = normalizeTokens(assertion.args[0] ?? []);
  if (assertion.matcher === "truthy") return (!assertion.negated && actual === "True") || (assertion.negated && actual === "False");
  if (assertion.matcher === "is None") return !assertion.negated && actual === "None";
  if (assertion.matcher === "==") {
    const expected = primitiveLiteral(assertion.args[0]);
    if (!assertion.negated && actual.length > 0 && actual === expectedRaw) return true;
    return !assertion.negated && expected !== undefined && expected === actual && ["True", "False", "1", "None"].includes(actual);
  }
  return false;
}

export function countChangedTestBlocks(tokens: Token[], language: Language, side: Side): number {
  let count = 0;
  if (language === "python") {
    for (let index = 0; index < tokens.length - 2; index += 1) {
      if (tokens[index].value === "def" && tokens[index + 1].kind === "identifier" && tokens[index + 1].value.startsWith("test_") && changedToken(tokens, index, index + 2, side)) count += 1;
    }
    return count;
  }
  for (let index = 0; index < tokens.length; index += 1) {
    if (!["it", "test", "describe", "xit", "xtest", "xdescribe"].includes(tokens[index].value)) continue;
    const open = findCallOpen(tokens, index + 1);
    if (open >= 0 && changedToken(tokens, index, open + 1, side)) count += 1;
  }
  return count;
}

export function countChangedAssertions(tokens: Token[], language: Language, side: Side): number {
  let count = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const value = tokens[index].value;
    if (language === "js") {
      if ((value === "expect" || value === "expectTypeOf") && tokens[index + 1]?.value === "(" && changedToken(tokens, index, index + 2, side)) count += 1;
      else if (value === "assert" && tokens[index + 1]?.value === "." && changedToken(tokens, index, index + 2, side)) count += 1;
    } else {
      if (value === "assert" && tokens[index - 1]?.value !== "." && changedToken(tokens, index, index + 1, side)) count += 1;
      else if (value === "pytest" && matchesAt(tokens, index, ["pytest", ".", "raises", "("]) && changedToken(tokens, index, index + 4, side)) count += 1;
      else if (value === "self" && tokens[index + 1]?.value === "." && /^assert/.test(tokens[index + 2]?.value ?? "") && changedToken(tokens, index, index + 3, side)) count += 1;
    }
  }
  return count;
}

export function pairAssertions(
  before: Assertion[],
  after: Assertion[],
  predicate: (left: Assertion, right: Assertion) => boolean
): Array<[Assertion, Assertion]> {
  const used = new Set<number>();
  const pairs: Array<[Assertion, Assertion]> = [];
  for (const left of before) {
    let best = -1;
    let distance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < after.length; index += 1) {
      if (used.has(index) || !predicate(left, after[index])) continue;
      const nextDistance = Math.abs(left.line - after[index].line);
      if (nextDistance < distance) {
        best = index;
        distance = nextDistance;
      }
    }
    if (best >= 0) {
      used.add(best);
      pairs.push([left, after[best]]);
    }
  }
  return pairs;
}

export function isKnownMatcher(name: string): boolean {
  return tierOne.has(name) || tierTwo.has(name) || tierThree.has(name) || name === "toMatchInlineSnapshot";
}

export function matcherTier(name: string): 1 | 2 | 3 | undefined {
  if (tierOne.has(name)) return 1;
  if (tierTwo.has(name)) return 2;
  if (tierThree.has(name)) return 3;
  return undefined;
}

export function effectiveJestPrecision(assertion: Assertion): number | undefined {
  if (assertion.args.length < 2 || assertion.args[1].length === 0) return 2;
  return precision(assertion.args[1]);
}
