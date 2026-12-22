import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import ts from "typescript";

test("browser scripts use waitForAsync for asynchronous predicates", () => {
  const scripts = join(import.meta.dirname, "..", "scripts");
  const files = [scripts, join(scripts, "checks")].flatMap((dir) => readdirSync(dir)
    .filter((file) => /\.[cm]?[jt]s$/.test(file))
    .map((file) => join(dir, file)));
  const program = ts.createProgram(files, {
    allowJs: true,
    noLib: true,
    types: [],
    module: ts.ModuleKind.NodeNext,
  });
  const checker = program.getTypeChecker();
  const failures: string[] = [];

  const isAsync = (node: ts.Node, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) {
      return true;
    }
    if (ts.isParenthesizedExpression(node)) return isAsync(node.expression, seen);
    if (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) {
      return node.initializer !== undefined && isAsync(node.initializer, seen);
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      let symbol = checker.getSymbolAtLocation(node);
      if (symbol && (symbol.flags & ts.SymbolFlags.Alias)) symbol = checker.getAliasedSymbol(symbol);
      return symbol?.declarations?.some((declaration) => isAsync(declaration, seen)) ?? false;
    }
    return false;
  };

  for (const file of files) {
    const source = program.getSourceFile(file)!;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const { expression, arguments: [predicate] } = node;
        const method = ts.isPropertyAccessExpression(expression) ? expression.name.text
          : ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)
            ? expression.argumentExpression.text
            : undefined;
        if (method === "waitForFunction" && predicate && isAsync(predicate)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          failures.push(`${relative(scripts, file)}:${line + 1}: use waitForAsync for an async predicate`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});
