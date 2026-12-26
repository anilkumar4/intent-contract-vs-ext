import type * as ts from "typescript";
import type { AstAssertionNode, AstMockNode, AstTestBlock } from "../adapter";
import { parseAssertCall, parseCypressAssertion, parseExpectChain } from "./assertions";

const MSW_HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all"]);

export function extractTsTestBlocks(sf: ts.SourceFile, tsApi: typeof import("typescript")): AstTestBlock[] {
  const blocks: AstTestBlock[] = [];
  const lineOf = (pos: number): number => sf.getLineAndCharacterOfPosition(pos).line + 1;

  const calleeName = (expr: ts.Expression): string => {
    if (tsApi.isIdentifier(expr)) return expr.text;
    if (tsApi.isPropertyAccessExpression(expr)) return `${calleeName(expr.expression)}.${expr.name.text}`;
    // Handle curried helpers like test.each([...])("name", fn) or it.skipIf(cond)("name", fn)
    if (tsApi.isCallExpression(expr)) return calleeName(expr.expression);
    return "";
  };

  const isSuiteCall = (name: string): boolean =>
    /^(?:describe|xdescribe|fdescribe)(?:\.(?:skip|only|concurrent|each|skipIf|runIf|todo))*$/.test(name);

  const isTestCall = (name: string): boolean =>
    /^(?:it|test|xit|xtest|fit|ftest)(?:\.(?:skip|only|concurrent|each|skipIf|runIf|fixme|failing|todo))*$/.test(name);

  const inspectBlockBody = (body: ts.Node, assertions: AstAssertionNode[], mocks: AstMockNode[], inConditional: boolean, inTryCatch: boolean): void => {
    const visit = (node: ts.Node, cond: boolean, inTry: boolean): void => {
      if (tsApi.isIfStatement(node) || tsApi.isConditionalExpression(node) || tsApi.isSwitchStatement(node)) {
        tsApi.forEachChild(node, (child) => visit(child, true, inTry));
        return;
      }
      if (tsApi.isTryStatement(node)) {
        visit(node.tryBlock, cond, true);
        if (node.catchClause) visit(node.catchClause, cond, inTry);
        if (node.finallyBlock) visit(node.finallyBlock, cond, inTry);
        return;
      }

      if (tsApi.isCallExpression(node)) {
        const name = calleeName(node.expression);
        // Module mocks: vi.mock/doMock, jest.mock/doMock
        if ((name === "vi.mock" || name === "jest.mock" || name === "vi.doMock" || name === "jest.doMock") && node.arguments.length >= 1) {
          const first = node.arguments[0];
          if (tsApi.isStringLiteralLike(first)) {
            mocks.push({ kind: "module_mock", target: first.text, line: lineOf(node.getStart(sf)) });
          }
        }
        // Spies / stubs: vi.spyOn, jest.spyOn, sinon.stub/spy/mock
        if ((name === "vi.spyOn" || name === "jest.spyOn" || name === "sinon.stub" || name === "sinon.spy") && node.arguments.length >= 2) {
          const obj = node.arguments[0].getText(sf);
          const prop = tsApi.isStringLiteralLike(node.arguments[1]) ? node.arguments[1].text : node.arguments[1].getText(sf);
          mocks.push({ kind: "spy", target: `${obj}.${prop}`, line: lineOf(node.getStart(sf)) });
        } else if ((name === "sinon.stub" || name === "sinon.spy" || name === "sinon.mock") && node.arguments.length === 1) {
          mocks.push({ kind: "spy", target: node.arguments[0].getText(sf), line: lineOf(node.getStart(sf)) });
        }
        // Network mocks: nock("https://..."), MSW http.get/post/... / rest.get/... / server.use(...)
        if (name === "nock" && node.arguments.length >= 1) {
          const first = node.arguments[0];
          const target = tsApi.isStringLiteralLike(first) ? first.text : first.getText(sf);
          mocks.push({ kind: "module_mock", target: `nock:${target}`, line: lineOf(node.getStart(sf)) });
        } else if (/^(?:http|rest)\.([a-z]+)$/.test(name) && node.arguments.length >= 1) {
          const method = name.split(".")[1];
          if (MSW_HTTP_METHODS.has(method)) {
            const first = node.arguments[0];
            const target = tsApi.isStringLiteralLike(first) ? first.text : first.getText(sf);
            mocks.push({ kind: "module_mock", target: `msw:${method}:${target}`, line: lineOf(node.getStart(sf)) });
          }
        } else if (name === "server.use" && node.arguments.length >= 1) {
          mocks.push({ kind: "module_mock", target: "msw:server.use", line: lineOf(node.getStart(sf)) });
        }

        const assertion = parseExpectChain(node, sf, tsApi, cond, inTry)
          ?? parseAssertCall(node, name, sf, tsApi, cond, inTry)
          ?? parseCypressAssertion(node, name, sf, tsApi, cond, inTry);
        if (assertion) {
          assertions.push(assertion);
        }
      }
      tsApi.forEachChild(node, (child) => visit(child, cond, inTry));
    };
    visit(body, inConditional, inTryCatch);
  };

  const visitTop = (node: ts.Node, suiteSkipped: boolean, suiteFocused: boolean): void => {
    if (tsApi.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (isSuiteCall(name) && node.arguments.length >= 2) {
        const fnArg = node.arguments[1];
        const nextSkipped = suiteSkipped || /\b(?:skip|skipIf|xdescribe|todo)\b/.test(name);
        const nextFocused = suiteFocused || /\b(?:only|fdescribe)\b/.test(name);
        if (tsApi.isArrowFunction(fnArg) || tsApi.isFunctionExpression(fnArg)) {
          visitTop(fnArg.body, nextSkipped, nextFocused);
          return;
        }
      }
      if (isTestCall(name) && node.arguments.length >= 2) {
        const titleArg = node.arguments[0];
        const fnArg = node.arguments[1];
        const title = tsApi.isStringLiteralLike(titleArg) ? titleArg.text : titleArg.getText(sf);
        if (tsApi.isArrowFunction(fnArg) || tsApi.isFunctionExpression(fnArg)) {
          const assertions: AstAssertionNode[] = [];
          const mocks: AstMockNode[] = [];
          inspectBlockBody(fnArg.body, assertions, mocks, false, false);
          blocks.push({
            name: title,
            startLine: lineOf(node.getStart(sf)),
            endLine: lineOf(node.getEnd()),
            skipped: suiteSkipped || /\b(?:skip|skipIf|fixme|xit|xtest|todo)\b/.test(name),
            focused: suiteFocused || /\b(?:only|fit|ftest)\b/.test(name),
            assertions,
            mocks
          });
          return;
        }
      }
    }
    tsApi.forEachChild(node, (child) => visitTop(child, suiteSkipped, suiteFocused));
  };
  visitTop(sf, false, false);
  return blocks;
}
