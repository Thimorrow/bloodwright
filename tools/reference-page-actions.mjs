// Reviewed MCP fixtures only. Interpret a small set of page actions. Never
// compile the supplied text or give it references to host objects or modules.
import ts from './reference-deps/node_modules/typescript/lib/typescript.js';
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const limit = 64 * 1024;
const reject = () => { throw Error('Unsupported local page action'); };
const kinds = ts.SyntaxKind;

async function readCode(root, name) {
  if (!/^[\w-]+\.js$/.test(name)) reject();
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) reject();
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export function pageActions(page, root, origin) {
  const events = [];
  let generation = 0;
  let routeError;
  const log = (type, text, persistent = false) => events.push({type, text, generation, persistent});
  page.on('console', message => log(message.type(), message.text()));
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) ++generation; });

  function messages({level, all} = {}) {
    const list = events.filter(e => all || e.persistent || e.generation === generation);
    const count = type => list.filter(e => e.type === type).length;
    const lines = list.filter(e => !level || e.type === level).map(e => '[' + e.type.toUpperCase() + '] ' + e.text);
    return ['Total messages: ' + list.length + ' (Errors: ' + count('error') + ', Warnings: ' + count('warning') + ')', ...lines].join('\n');
  }

  // The page realm may only request relative URLs on the current fixture.
  async function fetchLocal(path) {
    if (typeof path !== 'string' || !path.startsWith('/') || new URL(path, origin).origin !== origin ||
        new URL(page.url()).origin !== origin) reject();
    const text = await page.evaluate(async path => {
      const res = await fetch(path, {mode:'same-origin', redirect:'error'});
      return res.text();
    }, path);
    return api({text:() => text, json:() => JSON.parse(text)});
  }

  const methods = new WeakMap();
  function api(entries) {
    const token = Object.create(null);
    methods.set(token, new Map(Object.entries(entries)));
    return token;
  }
  function listen(target, event, callback) {
    if (event !== 'requestfinished' || typeof callback !== 'function') reject();
    target.once(event, () => callback().catch(error => log('error', String(error), true)));
  }
  const context = api({once:(event, fn) => listen(page.context(), event, fn)});
  const browserPage = api({
    title:() => page.title(), context:() => context,
    getByRole(role, options) {
      if (typeof role !== 'string' || options && typeof options.name !== 'string') reject();
      const locator = page.getByRole(role, options);
      return api({click:() => locator.click({timeout:5000})});
    },
    once:(event, fn) => listen(page, event, fn),
    waitForEvent(event) {
      if (event !== 'requestfinished') reject();
      return page.waitForEvent(event, {timeout:5000}).then(() => undefined);
    },
    evaluate:callback => callback(),
    unroute:pattern => page.unroute(pattern),
    route:async (pattern, handler) => {
      if (typeof pattern !== 'string' || typeof handler !== 'function') reject();
      await page.route(pattern, async route => {
        try {
          const request = api({url:() => route.request().url()});
          await handler(api({request:() => request, fulfill:({body}) => {
            if (typeof body !== 'string') reject();
            return route.fulfill({body});
          }}));
        } catch (error) {
          routeError = error;
          await route.abort().catch(() => {});
        }
      });
    },
  });
  const globals = new Map(Object.entries({
    fetch:fetchLocal, JSON:api({stringify:value => JSON.stringify(value)}),
    Promise:api({all:values => Promise.all(values)}),
    setTimeout:(fn, ms) => {
      if (typeof fn !== 'function' || !Number.isInteger(ms) || ms < 0 || ms > 1000) reject();
      return new Promise((resolve, fail) => setTimeout(() => Promise.resolve().then(fn).then(resolve, fail), ms));
    },
    URL:url => api({pathname:new URL(url).pathname}), Error:msg => Error(msg), TypeError:msg => TypeError(msg),
    Buffer:value => Buffer.from(value), crypto:api({randomUUID}), AbortController:() => new AbortController(),
    TextEncoder:() => new TextEncoder(),
  }));

  async function execute({code, filename}) {
    if (!code && !filename) throw Error('At least one of "code" or "filename" must be provided.');
    if (filename) code = await readCode(root, filename);
    if (typeof code !== 'string' || code.length > limit) reject();
    const file = ts.createSourceFile('action.js', '(' + code + ')', ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    if (file.parseDiagnostics.length || file.statements.length !== 1) reject();
    let budget = 1000;
    async function read(node, scope) {
      if (!node || --budget < 0) reject();
      if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return read(node.expression, scope);
      if (ts.isStringLiteralLike(node)) return node.text;
      if (ts.isNumericLiteral(node)) return Number(node.text);
      if (node.kind === kinds.NullKeyword) return null;
      if (node.kind === kinds.TrueKeyword || node.kind === kinds.FalseKeyword) return node.kind === kinds.TrueKeyword;
      if (ts.isIdentifier(node)) {
        if (!scope.has(node.text)) throw ReferenceError(node.text + ' is not defined');
        return scope.get(node.text);
      }
      if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression)) return typeof scope.get(node.expression.text);
      if (ts.isTemplateExpression(node)) {
        let s = node.head.text;
        for (const part of node.templateSpans) s += String(await read(part.expression, scope)) + part.literal.text;
        return s;
      }
      if (ts.isObjectLiteralExpression(node)) {
        const value = Object.create(null);
        for (const prop of node.properties) {
          if (!ts.isPropertyAssignment(prop) || !ts.isIdentifier(prop.name) && !ts.isStringLiteral(prop.name)) reject();
          value[prop.name.text] = await read(prop.initializer, scope);
        }
        return value;
      }
      if (ts.isArrayLiteralExpression(node)) return Promise.all(node.elements.map(item => read(item, scope)));
      if (ts.isArrowFunction(node)) return async (...args) => {
        if (--budget < 0) reject();
        const local = new Map(scope);
        node.parameters.forEach((p, i) => {
          if (!ts.isIdentifier(p.name)) reject();
          local.set(p.name.text, args[i]);
        });
        if (!ts.isBlock(node.body)) return read(node.body, local);
        for (const statement of node.body.statements) {
          if (ts.isReturnStatement(statement)) return statement.expression && read(statement.expression, local);
          if (ts.isThrowStatement(statement)) throw await read(statement.expression, local);
          if (ts.isExpressionStatement(statement)) await read(statement.expression, local);
          else if (ts.isVariableStatement(statement)) {
            for (const d of statement.declarationList.declarations) {
              if (!ts.isIdentifier(d.name)) reject();
              local.set(d.name.text, await read(d.initializer, local));
            }
          } else reject();
        }
      };
      if (ts.isPropertyAccessExpression(node)) {
        const object = await read(node.expression, scope);
        const members = methods.get(object);
        if (!members?.has(node.name.text)) reject();
        return members.get(node.name.text);
      }
      if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
        if (ts.isPropertyAccessExpression(node.expression) && ['then','catch'].includes(node.expression.name.text)) {
          const fn = await read(node.arguments[0], scope);
          const promise = read(node.expression.expression, scope);
          return node.expression.name.text === 'then' ? promise.then(fn) : promise.catch(() => fn());
        }
        const fn = await read(node.expression, scope);
        const args = await Promise.all((node.arguments ?? []).map(arg => read(arg, scope)));
        if (ts.isNewExpression(node) && fn === globals.get('Promise'))
          return new Promise((resolve, fail) => args[0](resolve).catch(fail));
        if (typeof fn !== 'function') reject();
        return fn(...args);
      }
      reject();
    }
    const action = file.statements[0].expression?.expression;
    if (!action || !ts.isArrowFunction(action)) reject();
    const first = events.length;
    routeError = undefined;
    const fn = await read(action, globals);
    const value = await fn(browserPage).catch(error => { throw routeError ?? error; });
    if (routeError) throw routeError;
    const sections = {'Ran Playwright code':'```js\n' + (filename ? '// Run code from ' + filename : 'await (' + code + ')(page);') + '\n```'};
    if (value !== undefined) sections.Result = JSON.stringify(value);
    if (events.length > first) {
      const name = 'console-' + randomUUID() + '.log';
      await writeFile(join(root, name), events.slice(first).map(e => '[' + e.type.toUpperCase() + '] ' + e.text).join('\n'), {flag:'wx', mode:0o600});
      sections.Events = 'New console entries: ' + name;
    }
    return sections;
  }
  return {execute, messages};
}
