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

export class TsAstAdapter implements LanguageAstAdapter {
  public readonly id = "typescript-compiler-api";

  constructor(private readonly tsApi: typeof import("typescript")) {}

  public supports(file: string): boolean {
    return isTsJsFile(file);
  }

  public extractSymbols(source: string, file: string): AstSymbolNode[] {
    const sf = this.parse(source, file);
    const exportedNames = new Set<string>();
    for (const stmt of sf.statements) {
      const mods = this.tsApi.canHaveModifiers(stmt) ? this.tsApi.getModifiers(stmt) : undefined;
      if (mods?.some((m) => m.kind === this.tsApi.SyntaxKind.ExportKeyword)) {
        if ((this.tsApi.isFunctionDeclaration(stmt) || this.tsApi.isClassDeclaration(stmt) || this.tsApi.isInterfaceDeclaration(stmt) || this.tsApi.isTypeAliasDeclaration(stmt) || this.tsApi.isEnumDeclaration(stmt)) && stmt.name) {
          exportedNames.add(stmt.name.text);
        } else if (this.tsApi.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (this.tsApi.isIdentifier(decl.name)) exportedNames.add(decl.name.text);
          }
        }
      }
    }
    return extractTsSymbolsWithApi(source, file, this.tsApi).map((sym) => ({
      ...sym,
      exported: exportedNames.has(sym.name) || exportedNames.has(sym.qualifiedName.split(".")[0])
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
      return "";
    };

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
          // Detect module mocks: vi.mock("..."), jest.mock("...")
          if ((name === "vi.mock" || name === "jest.mock" || name === "vi.doMock" || name === "jest.doMock") && node.arguments.length >= 1) {
            const first = node.arguments[0];
            if (tsApi.isStringLiteralLike(first)) {
              mocks.push({ kind: "module_mock", target: first.text, line: lineOf(node.getStart(sf)) });
            }
          }
          // Detect spyOn: vi.spyOn(obj, "method"), jest.spyOn(obj, "method")
          if ((name === "vi.spyOn" || name === "jest.spyOn") && node.arguments.length >= 2) {
            const obj = node.arguments[0].getText(sf);
            const prop = tsApi.isStringLiteralLike(node.arguments[1]) ? node.arguments[1].text : node.arguments[1].getText(sf);
            mocks.push({ kind: "spy", target: `${obj}.${prop}`, line: lineOf(node.getStart(sf)) });
          }

          // Detect expect(...).[not.][resolves|rejects.]matcher(...)
          const assertion = parseExpectChain(node, sf, tsApi, cond, inTry);
          if (assertion) {
            assertions.push(assertion);
          }
        }
        tsApi.forEachChild(node, (child) => visit(child, cond, inTry));
      };
      visit(body, inConditional, inTryCatch);
    };

    const visitTop = (node: ts.Node): void => {
      if (tsApi.isCallExpression(node)) {
        const name = calleeName(node.expression);
        const testCallee = /^(?:it|test|xit|xtest|fit|ftest)(?:\.(?:skip|only|concurrent|each|todo))*(?:\.skip|\.only)?$/;
        if (testCallee.test(name) && node.arguments.length >= 2) {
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
              skipped: /\b(?:skip|xit|xtest|todo)\b/.test(name),
              focused: /\b(?:only|fit|ftest)\b/.test(name),
              assertions,
              mocks
            });
            return;
          }
        }
      }
      tsApi.forEachChild(node, visitTop);
    };
    visitTop(sf);
    return blocks;
  }

  private parse(source: string, file: string): ts.SourceFile {
    const ext = path.extname(file).toLowerCase();
    const kind = ext === ".tsx" || ext === ".jsx" ? this.tsApi.ScriptKind.TSX
      : [".js", ".mjs", ".cjs"].includes(ext) ? this.tsApi.ScriptKind.JS : this.tsApi.ScriptKind.TS;
    return this.tsApi.createSourceFile(file, source, this.tsApi.ScriptTarget.Latest, true, kind);
  }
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

  while (tsApi.isPropertyAccessExpression(curr)) {
    const prop = curr.name.text;
    if (prop === "not") negated = !negated;
    else if (prop === "resolves" || prop === "rejects") isAsyncChain = true;
    else return undefined;
    curr = curr.expression;
  }

  if (!tsApi.isCallExpression(curr) || !tsApi.isIdentifier(curr.expression) || curr.expression.text !== "expect") {
    return undefined;
  }

  const target = curr.arguments.map((a) => a.getText(sf)).join(", ");
  // Check whether this async expectation is awaited, returned, or chained with void/catch.
  let isAwaitedOrReturned = false;
  let parent: ts.Node | undefined = call.parent;
  while (parent && (tsApi.isParenthesizedExpression(parent) || tsApi.isAsExpression(parent))) {
    parent = parent.parent;
  }
  if (parent) {
    if (tsApi.isAwaitExpression(parent) || tsApi.isReturnStatement(parent) || tsApi.isArrowFunction(parent)) {
      isAwaitedOrReturned = true;
    } else if (tsApi.isPropertyAccessExpression(parent) && (parent.name.text === "then" || parent.name.text === "catch")) {
      isAwaitedOrReturned = true;
    }
  }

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

let cachedTsAdapter: TsAstAdapter | undefined;

export async function loadTsAstAdapter(): Promise<TsAstAdapter> {
  if (!cachedTsAdapter) {
    const tsApi = await import("typescript");
    cachedTsAdapter = new TsAstAdapter(tsApi);
  }
  return cachedTsAdapter;
}
