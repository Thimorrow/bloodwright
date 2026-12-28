// The crash fixtures use a concurrent wait and navigation. Parse only these
// browser operations. No module loading, user callbacks or host evaluation.
import ts from './reference-deps/node_modules/typescript/lib/typescript.js';

const reject = () => { throw Error('Unsupported crash fixture operation'); };
function call(node, method, count) {
  if (!node || !ts.isCallExpression(node) || node.expression.getText() !== method ||
      node.arguments.length !== count) reject();
  return node.arguments;
}

export function crashNavigation(source) {
  if (typeof source !== 'string' || source.length > 4096) reject();
  const file = ts.createSourceFile('fixture.ts', source, ts.ScriptTarget.Latest, true);
  const fn = file.statements[0]?.expression;
  if (file.parseDiagnostics.length || file.statements.length !== 1 || !fn || !ts.isArrowFunction(fn) ||
      fn.parameters.length !== 1 || fn.parameters[0].getText() !== 'page' || !ts.isBlock(fn.body)) reject();
  const statements = [...fn.body.statements];
  let target = 'page';
  if (ts.isVariableStatement(statements[0])) {
    const declarations = statements.shift().declarationList.declarations;
    const variable = declarations[0];
    if (declarations.length !== 1 || !ts.isIdentifier(variable.name) || !variable.initializer ||
        !ts.isAwaitExpression(variable.initializer)) reject();
    call(variable.initializer.expression, 'page.context().newPage', 0);
    target = variable.name.text;
    if (target === 'page') reject();
  }
  const op = statements[0]?.expression;
  if (statements.length !== 1 || !op || !ts.isAwaitExpression(op)) reject();
  const [tasks] = call(op.expression, 'Promise.all', 1);
  if (!ts.isArrayLiteralExpression(tasks) || tasks.elements.length !== 2) reject();
  const [wait, navigation] = tasks.elements;
  const [event] = call(wait, target + '.waitForEvent', 1);
  if (!ts.isStringLiteral(event) || event.text !== 'crash' || !ts.isCallExpression(navigation) ||
      !ts.isPropertyAccessExpression(navigation.expression) || navigation.expression.name.text !== 'catch') reject();
  const handler = navigation.arguments[0];
  if (navigation.arguments.length !== 1 || !ts.isArrowFunction(handler) || handler.parameters.length ||
      !ts.isBlock(handler.body) || handler.body.statements.length) reject();
  const [url] = call(navigation.expression.expression, target + '.goto', 1);
  if (!ts.isStringLiteral(url) || url.text !== 'chrome://crash') reject();
  return {newPage:target !== 'page', url:url.text};
}
