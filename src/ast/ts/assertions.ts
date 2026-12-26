import type * as ts from "typescript";
import type { AstAssertionNode } from "../adapter";

function isExpressionAwaitedOrReturned(node: ts.Node, tsApi: typeof import("typescript")): boolean {
  let curr: ts.Node | undefined = node;
  let parent: ts.Node | undefined = node.parent;
  while (parent) {
    if (tsApi.isParenthesizedExpression(parent) || tsApi.isAsExpression(parent)) {
      curr = parent;
      parent = parent.parent;
      continue;
    }
    if (tsApi.isAwaitExpression(parent) || tsApi.isReturnStatement(parent) || tsApi.isArrowFunction(parent)) {
      return true;
    }
    if (tsApi.isPropertyAccessExpression(parent) && (parent.name.text === "then" || parent.name.text === "catch")) {
      return true;
    }
    // Support await Promise.all([expect(...).resolves.toBe(1), ...])
    if (tsApi.isArrayLiteralExpression(parent) && parent.parent && tsApi.isCallExpression(parent.parent)) {
      const callee = parent.parent.expression;
      if (
        tsApi.isPropertyAccessExpression(callee) &&
        tsApi.isIdentifier(callee.expression) &&
        callee.expression.text === "Promise" &&
        (callee.name.text === "all" || callee.name.text === "allSettled")
      ) {
        return isExpressionAwaitedOrReturned(parent.parent, tsApi);
      }
    }
    // Support expect(...).to.eventually.equal(...) or chained wrappers
    if (tsApi.isCallExpression(parent) && parent.expression === curr) {
      curr = parent;
      parent = parent.parent;
      continue;
    }
    break;
  }
  return false;
}

export function parseExpectChain(
  call: ts.CallExpression,
  sf: ts.SourceFile,
  tsApi: typeof import("typescript"),
  inConditional: boolean,
  inTryCatch: boolean
): AstAssertionNode | undefined {
  if (!tsApi.isPropertyAccessExpression(call.expression)) return undefined;
  const matcher = call.expression.name.text;
  let curr: ts.Expression = call.expression.expression;
  let negated = false;
  let isAsyncChain = false;
  const chaiConnectors = new Set(["to", "be", "been", "is", "that", "which", "and", "has", "have", "with", "at", "of", "same", "but", "does", "still"]);

  while (tsApi.isPropertyAccessExpression(curr)) {
    const prop = curr.name.text;
    if (prop === "not") negated = !negated;
    else if (prop === "resolves" || prop === "rejects" || prop === "eventually") isAsyncChain = true;
    else if (chaiConnectors.has(prop)) {
      // Chai fluent connector property
    } else {
      return undefined;
    }
    curr = curr.expression;
  }

  if (!tsApi.isCallExpression(curr)) return undefined;
  const rootExpr = curr.expression;
  const isExpect = tsApi.isIdentifier(rootExpr) && rootExpr.text === "expect";
  const isExpectHelper =
    tsApi.isPropertyAccessExpression(rootExpr) &&
    tsApi.isIdentifier(rootExpr.expression) &&
    rootExpr.expression.text === "expect" &&
    (rootExpr.name.text === "soft" || rootExpr.name.text === "poll");
  const isChaiExpect =
    tsApi.isPropertyAccessExpression(rootExpr) &&
    tsApi.isIdentifier(rootExpr.expression) &&
    rootExpr.expression.text === "chai" &&
    rootExpr.name.text === "expect";
  if (!isExpect && !isExpectHelper && !isChaiExpect) return undefined;

  if (isExpectHelper && rootExpr.name.text === "poll") isAsyncChain = true;
  const target = curr.arguments.map((a) => a.getText(sf)).join(", ");
  const isAwaitedOrReturned = isExpressionAwaitedOrReturned(call, tsApi);

  return {
    line: sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1,
    target,
    matcher,
    negated,
    isAsyncChain,
    isAwaitedOrReturned,
    inConditional,
    inTryCatch,
    rawText: call.getText(sf)
  };
}

export function parseAssertCall(
  call: ts.CallExpression,
  name: string,
  sf: ts.SourceFile,
  tsApi: typeof import("typescript"),
  inConditional: boolean,
  inTryCatch: boolean
): AstAssertionNode | undefined {
  const isNodeOrChaiAssert = name === "assert" || /^assert\.[A-Za-z_]\w*$/.test(name);
  if (!isNodeOrChaiAssert || call.arguments.length === 0) return undefined;
  const matcher = name === "assert" ? "assert" : name.slice("assert.".length);
  const isAsyncChain = matcher === "rejects" || matcher === "doesNotReject";
  return {
    line: sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1,
    target: call.arguments[0].getText(sf),
    matcher,
    negated: /(?:not|Not|doesNot|isFalse)/.test(matcher),
    isAsyncChain,
    isAwaitedOrReturned: isExpressionAwaitedOrReturned(call, tsApi),
    inConditional,
    inTryCatch,
    rawText: call.getText(sf)
  };
}

export function parseCypressAssertion(
  call: ts.CallExpression,
  name: string,
  sf: ts.SourceFile,
  tsApi: typeof import("typescript"),
  inConditional: boolean,
  inTryCatch: boolean
): AstAssertionNode | undefined {
  if (!tsApi.isPropertyAccessExpression(call.expression)) return undefined;
  const prop = call.expression.name.text;
  if (prop !== "should" && prop !== "and") return undefined;
  if (!name.startsWith("cy.") && !call.expression.expression.getText(sf).startsWith("cy.")) return undefined;
  const chainer = call.arguments[0] && tsApi.isStringLiteralLike(call.arguments[0]) ? call.arguments[0].text : prop;
  return {
    line: sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1,
    target: call.expression.expression.getText(sf),
    matcher: `should(${chainer})`,
    negated: /^not\./.test(chainer),
    isAsyncChain: false,
    isAwaitedOrReturned: true,
    inConditional,
    inTryCatch,
    rawText: call.getText(sf)
  };
}
