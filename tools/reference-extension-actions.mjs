// Convert reviewed fixture expressions to data for the already-approved tab.
// No evaluation of the supplied JavaScript or access to host objects.
import ts from './reference-deps/node_modules/typescript/lib/typescript.js';
import { textValue } from '../client/locators.js';

function reject() { throw Error('Unsupported extension page action'); }
function invocation(node, method, count) {
  if (!node || !ts.isCallExpression(node) || node.arguments.length !== count ||
      !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== method) reject();
  return node.expression.expression;
}
function identifier(node, name) {
  if (!node || !ts.isIdentifier(node) || node.text !== name) reject();
}
function string(node) {
  if (!ts.isStringLiteralLike(node)) reject();
  return node.text;
}
function field(node, name) {
  if (!ts.isObjectLiteralExpression(node) || node.properties.length !== 1) reject();
  const prop = node.properties[0];
  if (!ts.isPropertyAssignment(prop) || prop.name.text !== name) reject();
  return prop.initializer;
}
function awaited(node) {
  if (!node || !ts.isAwaitExpression(node)) reject();
  return node.expression;
}

export function extensionAction({code, filename}, origin) {
  if (filename || typeof code !== 'string' || code.length > 16384) reject();
  const file = ts.createSourceFile('extension.js', '(' + code + ')', ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  if (file.parseDiagnostics.length || file.statements.length !== 1) reject();
  const wrapper = file.statements[0].expression;
  if (!wrapper || !ts.isParenthesizedExpression(wrapper)) reject();
  const fn = wrapper.expression;
  if (!ts.isArrowFunction(fn) || fn.parameters.length !== 1 || !ts.isIdentifier(fn.parameters[0].name)) reject();
  const page = fn.parameters[0].name.text;
  const body = fn.body;
  if (!ts.isBlock(body)) {
    const click = ts.isAwaitExpression(body) ? body.expression : body;
    const roleCall = invocation(click, 'click', click.arguments?.length);
    if (click.arguments.length > 1) reject();
    const options = {};
    if (click.arguments.length) {
      const timeout = field(click.arguments[0], 'timeout');
      if (!ts.isNumericLiteral(timeout)) reject();
      const ms = Number(timeout.text);
      if (!Number.isInteger(ms) || ms < 1 || ms > 10000) reject();
      options.timeout = ms;
    }
    identifier(invocation(roleCall, 'getByRole', 2), page);
    const role = string(roleCall.arguments[0]);
    if (!/^[\w-]+$/.test(role)) reject();
    const label = string(field(roleCall.arguments[1], 'name'));
    return {name:'browser_click', arguments:{...options, target:'internal:role=' + role + '[name=' + textValue(label, false, true) + ']'}};
  }
  if (body.statements.length !== 2) reject();
  const [declaration, action] = body.statements;
  if (!ts.isVariableStatement(declaration) || declaration.declarationList.declarations.length !== 1) reject();
  const {name, initializer} = declaration.declarationList.declarations[0];
  if (!ts.isIdentifier(name) || !initializer) reject();
  if (ts.isExpressionStatement(action)) {
    const create = awaited(initializer);
    identifier(invocation(invocation(create, 'newPage', 1), 'context', 0), page);
    if (field(create.arguments[0], 'background').kind !== ts.SyntaxKind.TrueKeyword) reject();
    const goto = awaited(action.expression);
    identifier(invocation(goto, 'goto', 1), name.text);
    const url = new URL(string(goto.arguments[0]));
    if (url.origin !== origin || url.username || url.password) reject();
    return {name:'browser_tabs', arguments:{action:'new', background:true, url:url.href}};
  }
  if (!ts.isReturnStatement(action) || !ts.isBinaryExpression(initializer) ||
      initializer.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken) reject();
  const first = initializer.left;
  if (!ts.isElementAccessExpression(first) || !ts.isNumericLiteral(first.argumentExpression) || first.argumentExpression.text !== '0') reject();
  identifier(invocation(first.expression, 'workers', 0), page);
  const wait = awaited(initializer.right);
  identifier(invocation(wait, 'waitForEvent', 1), page);
  if (string(wait.arguments[0]) !== 'worker') reject();
  const evaluate = awaited(action.expression);
  identifier(invocation(evaluate, 'evaluate', 1), name.text);
  const callback = evaluate.arguments[0];
  if (!ts.isArrowFunction(callback) || callback.parameters.length || !ts.isPropertyAccessExpression(callback.body)) reject();
  identifier(callback.body.expression, 'self');
  const property = callback.body.name.text;
  if (!['workerName', 'name'].includes(property)) reject();
  return {name:'_extension_worker_label', arguments:{property}};
}
