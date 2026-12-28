// Parse a small declarative subset of trusted fixture hooks. Never import or
// evaluate the module, call a computed member, or expose a host object to it.
import { readFileSync } from 'node:fs';
import ts from './reference-deps/node_modules/typescript/lib/typescript.js';

function unsupported() { throw Error('Unsupported init-page hook'); }
function literal(node) {
  if (ts.isStringLiteral(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand))
    return -Number(node.operand.text);
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
  if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map(p => {
    if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) unsupported();
    return [p.name.text, literal(p.initializer)];
  }));
  unsupported();
}

function thrown(statement) {
  if (!ts.isThrowStatement(statement)) unsupported();
  const e = statement.expression;
  if (!ts.isNewExpression(e) || e.expression.getText() !== 'Error' || e.arguments?.length !== 1) unsupported();
  return Error(literal(e.arguments[0]));
}

export async function initializePage(page, files) {
  for (const file of files ?? []) {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const [item] = source.statements;
    if (source.parseDiagnostics.length || source.statements.length !== 1 || !ts.isExportAssignment(item) ||
        item.isExportEquals || !ts.isArrowFunction(item.expression) || !ts.isBlock(item.expression.body)) unsupported();
    for (const statement of item.expression.body.statements) {
      if (ts.isThrowStatement(statement)) throw thrown(statement);
      if (!ts.isExpressionStatement(statement)) unsupported();
      const expr = statement.expression;
      if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          expr.left.getText() === 'page.screenshot' && ts.isArrowFunction(expr.right) &&
          ts.isBlock(expr.right.body) && expr.right.body.statements.length === 1) {
        const error = thrown(expr.right.body.statements[0]);
        page.screenshot = async () => { throw error; };
        continue;
      }
      if (!ts.isAwaitExpression(expr) || !ts.isCallExpression(expr.expression)) unsupported();
      const call = expr.expression;
      if (call.arguments.length !== 1) unsupported();
      const value = literal(call.arguments[0]);
      switch (call.expression.getText()) {
        case 'page.setContent': await page.setContent(value); break;
        case 'page.context().grantPermissions': await page.context().grantPermissions(value); break;
        case 'page.context().setGeolocation': await page.context().setGeolocation(value); break;
        default: unsupported();
      }
    }
  }
}
