import path from "node:path";
import type * as ts from "typescript";
import { loadTypeScriptApi } from "../../util/typescriptLoader";
import type { AstImportRef, AstSymbolNode, AstTestBlock, LanguageAstAdapter } from "../adapter";
import { extractTsSymbolsWithApi, isTsJsFile } from "../tsSymbols";
import { extractTsTestBlocks } from "./tests";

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

      if (tsApi.isExportDeclaration(stmt) && stmt.exportClause && tsApi.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exportedNames.add((el.propertyName ?? el.name).text);
          exportedNames.add(el.name.text);
        }
      }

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
    return extractTsTestBlocks(this.parse(source, file), this.tsApi);
  }

  private parse(source: string, file: string): ts.SourceFile {
    const ext = path.extname(file).toLowerCase();
    const kind = ext === ".tsx" || ext === ".jsx" ? this.tsApi.ScriptKind.TSX
      : [".js", ".mjs", ".cjs"].includes(ext) ? this.tsApi.ScriptKind.JS : this.tsApi.ScriptKind.TS;
    return this.tsApi.createSourceFile(file, source, this.tsApi.ScriptTarget.Latest, true, kind);
  }
}

let cachedTsAdapter: TsAstAdapter | undefined;

export async function loadTsAstAdapter(): Promise<TsAstAdapter> {
  if (!cachedTsAdapter) {
    const tsApi = await loadTypeScriptApi();
    cachedTsAdapter = new TsAstAdapter(tsApi);
  }
  return cachedTsAdapter;
}
