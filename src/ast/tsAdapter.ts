import path from "node:path";
import type * as ts from "typescript";
import type {
  AstAssertionNode,
  AstImportRef,
  AstMockNode,
  AstSymbolNode,
  AstTestBlock,
  LanguageAstAdapter
} from "./adapter";
import { extractTsSymbolsWithApi, isTsJsFile } from "./tsSymbols";

const MSW_HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "all"]);

export class TsAstAdapter implements LanguageAstAdapter {
  public readonly id = "typescript-compiler-api";

  constructor(private readonly tsApi: typeof import("typescript")) {}

  public supports(file: string): boolean {
    return isTsJsFile(file);
  }

  public extractSymbols(source: string, file: string): AstSymbolNode[] {
    const sf = this.parse(source, file);
    const exportedNames = new Set<string>();
    const tsApi = this.tsApi;

    for (const stmt of sf.statements) {
      const mods = tsApi.canHaveModifiers(stmt) ? tsApi.getModifiers(stmt) : undefined;
      const hasExport = Boolean(mods?.some((m) => m.kind === tsApi.SyntaxKind.ExportKeyword));

      if (hasExport) {
        if (
          (tsApi.isFunctionDeclaration(stmt) ||
            tsApi.isClassDeclaration(stmt) ||
            tsApi.isInterfaceDeclaration(stmt) ||
            tsApi.isTypeAliasDeclaration(stmt) ||
            tsApi.isEnumDeclaration(stmt)) &&
          stmt.name
        ) {
          exportedNames.add(stmt.name.text);
        } else if (tsApi.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (tsApi.isIdentifier(decl.name)) exportedNames.add(decl.name.text);
          }
        }
      }

      // Named re-exports / export list: export { foo, bar as baz }
      if (tsApi.isExportDeclaration(stmt) && stmt.exportClause && tsApi.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exportedNames.add((el.propertyName ?? el.name).text);
          exportedNames.add(el.name.text);
        }
      }

      // export default foo / export default function foo() / export default class Foo {}
      if (tsApi.isExportAssignment(stmt) && !stmt.isExportEquals) {
        if (tsApi.isIdentifier(stmt.expression)) {
          exportedNames.add(stmt.expression.text);
        }
        exportedNames.add("default");
      } else if (
        hasExport &&
        mods?.some((m) => m.kind === tsApi.SyntaxKind.DefaultKeyword) &&
        (tsApi.isFunctionDeclaration(stmt) || tsApi.isClassDeclaration(stmt))
      ) {
        exportedNames.add("default");
        if (stmt.name) exportedNames.add(stmt.name.text);
      }

      // CommonJS: module.exports = foo | module.exports = { foo, bar } | exports.foo = ...
      if (tsApi.isExpressionStatement(stmt) && tsApi.isBinaryExpression(stmt.expression) && stmt.expression.operatorToken.kind === tsApi.SyntaxKind.EqualsToken) {
        const left = stmt.expression.left;
        const right = stmt.expression.right;
        if (tsApi.isPropertyAccessExpression(left)) {
          const lhsObj = tsApi.isIdentifier(left.expression) ? left.expression.text : "";
          if (lhsObj === "module" && left.name.text === "exports") {
            if (tsApi.isIdentifier(right)) {
              exportedNames.add(right.text);
            } else if (tsApi.isObjectLiteralExpression(right)) {
              for (const prop of right.properties) {
                if (tsApi.isShorthandPropertyAssignment(prop)) {
                  exportedNames.add(prop.name.text);
                } else if (tsApi.isPropertyAssignment(prop)) {
                  if (tsApi.isIdentifier(prop.name)) exportedNames.add(prop.name.text);
                  if (tsApi.isIdentifier(prop.initializer)) exportedNames.add(prop.initializer.text);
                }
              }
            }
          } else if (lhsObj === "exports") {
            exportedNames.add(left.name.text);
          }
        }
      }
    }

    return extractTsSymbolsWithApi(source, file, tsApi).map((sym) => ({
      ...sym,
      exported:
        exportedNames.has(sym.name) ||
        exportedNames.has(sym.qualifiedName.split(".")[0])
    }));
  }

  public extractImports(source: string, file: string): AstImportRef[] {
    const sf = this.parse(source, file);
    const imports: AstImportRef[] = [];
    const add = (node: ts.Node, expr: ts.Expression | undefined): void => {
      if (expr && this.tsApi.isStringLiteralLike(expr)) {
        imports.push({
          specifier: expr.text,
          line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
        });
      }
    };
    const visit = (node: ts.Node): void => {
      if (this.tsApi.isImportDeclaration(node) || this.tsApi.isExportDeclaration(node)) {
        add(node, node.moduleSpecifier && this.tsApi.isExpression(node.moduleSpecifier) ? node.moduleSpecifier : undefined);
      } else if (this.tsApi.isImportEqualsDeclaration(node) && this.tsApi.isExternalModuleReference(node.moduleReference)) {
        add(node, node.moduleReference.expression);
      } else if (
        this.tsApi.isCallExpression(node) &&
        node.arguments.length === 1 &&
        (node.expression.kind === this.tsApi.SyntaxKind.ImportKeyword ||
          (this.tsApi.isIdentifier(node.expression) && (node.expression.text === "require" || node.expression.text === "mock")))
      ) {
        add(node, node.arguments[0]);
      }
      this.tsApi.forEachChild(node, visit);
    };
    visit(sf);
    return imports;
  }

  public extractTestBlocks(source: string, file: string): AstTestBlock[] {
    const sf = this.parse(source, file);
    const blocks: AstTestBlock[] = [];
    const tsApi = this.tsApi;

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

  private parse(source: string, file: string): ts.SourceFile {
    const ext = path.extname(file).toLowerCase();
    const kind = ext === ".tsx" || ext === ".jsx" ? this.tsApi.ScriptKind.TSX
      : [".js", ".mjs", ".cjs"].includes(ext) ? this.tsApi.ScriptKind.JS : this.tsApi.ScriptKind.TS;
    return this.tsApi.createSourceFile(file, source, this.tsApi.ScriptTarget.Latest, true, kind);
  }
}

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

function parseExpectChain(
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

function parseAssertCall(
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

function parseCypressAssertion(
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

let cachedTsAdapter: TsAstAdapter | undefined;

export async function loadTsAstAdapter(): Promise<TsAstAdapter> {
  if (!cachedTsAdapter) {
    const tsApi = await import("typescript");
    cachedTsAdapter = new TsAstAdapter(tsApi);
  }
  return cachedTsAdapter;
}
