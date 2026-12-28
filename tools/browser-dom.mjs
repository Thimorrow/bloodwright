// Copy just the in-page DOM implementation from the pinned, lockfile-verified
// development package. Parse a string literal, never run the upstream driver.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { strict as assert } from 'node:assert';
import ts from '../bench/node_modules/typescript/lib/typescript.js';

const src = readFileSync('bench/node_modules/playwright-core/lib/coreBundle.js', 'utf8');
const section = src.split('// packages/playwright-core/src/generated/injectedScriptSource.ts\n')[1];
assert.ok(section, 'No injected script in this Playwright build');
const line = section.split('\n', 8).find(line => /^\s*source\d*\s*=/.test(line));
const ast = ts.createSourceFile('literal.js', line, ts.ScriptTarget.Latest);
const literal = ast.statements[0]?.expression?.right;
assert.ok(literal && ts.isStringLiteral(literal));
const original = literal.text;
assert.equal(createHash('sha256').update(original).digest('hex'),
    'c4a5431a065449d30ad2c2cfa4e886cdeb9911671f945463c77a917f2588adbe');
// Firefox runs no promise reactions while page scripts are disabled. Matchers
// only wait for the viewport ratio, so expect.blood measures it beforehand.
const edits = [
  ['  async expect(element, options, elements, frameVisible) {',
    '  expect(element, options, elements, frameVisible) {'],
  [': await this.expectSingleElement(element, options, frameVisible);',
    ': this.expectSingleElement(element, options, frameVisible);'],
  ['  async expectSingleElement(element, options, frameVisible) {',
    '  expectSingleElement(element, options, frameVisible) {'],
  ['const ratio = await this.viewportRatio(element);',
    'const ratio = options.viewportRatio;'],
  // The extension registers these. See splitExtension().
  ['    this.consoleApi = new ConsoleAPI(this);\n', ''],
  ['  python: PythonLocatorFactory,\n  java: JavaLocatorFactory,\n  csharp: CSharpLocatorFactory,\n  jsonl: JsonlLocatorFactory\n', ''],
];
let js = original;
for (const [before, after] of edits) {
  assert.equal(js.split(before).length, 2, 'Injected source has changed: ' + before);
  js = js.replace(before, () => after);
}

const parse = source => ts.createSourceFile('dom.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const walk = (node, visit) => { visit(node); ts.forEachChild(node, child => walk(child, visit)); };
const isFunc = n =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
  ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) ||
  ts.isConstructorDeclaration(n);
// True for a variable, false for the name of a property or label.
const isReference = n => {
  if (!ts.isIdentifier(n)) return false;
  const p = n.parent;
  if ((ts.isPropertyAccessExpression(p) || ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) ||
    ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n) return false;
  if ((ts.isLabeledStatement(p) || ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === n) return false;
  return !(ts.isBindingElement(p) && p.propertyName === n);
};

// Every document compiles the core. The extension follows it in DOM_SCRIPT and
// is only sent to a document that needs it, so these must not be used by the
// core, by the probe functions, or by an engine that a selector can name.
const EXTENSION = ['Highlight', 'ConsoleAPI', 'parseAriaSnapshot', 'findNewElement',
  'PythonLocatorFactory', 'JavaLocatorFactory', 'CSharpLocatorFactory', 'JsonlLocatorFactory'];
const EXTENSION_METHODS = ['ariaSnapshotForRecorder', 'createHighlight', 'addMaskedElements', '_ensureHighlight',
  'setHighlights', 'setScreencastAnnotation', 'restoreScreencastCursor', 'hideScreencastCursor', 'addUserOverlay',
  'getUserOverlay', 'removeUserOverlay', 'setUserOverlaysVisible', 'hideHighlight', 'markTargetElements', 'extend',
  'getElementBorderWidth', 'describeIFrameStyle', 'blurNode', 'setInputFiles', 'setupHitTargetInterceptor',
  'getAllElementsMatchingExpectAriaTemplate'];
// Only the constructor of UtilityScript is reachable: its instance is dropped
// after reading `builtins`, and Blood has its own evaluation and serialization.
const UNREACHABLE_METHODS = ['evaluate', 'jsonValue', '_jsonValueNoThrow'];
// SELECT_HEAD captures these before page code can replace them. The extension
// is compiled outside that scope and has to receive them as well.
const CAPTURED = ['Event', 'MouseEvent', 'KeyboardEvent', 'InputEvent', 'CustomEvent', 'Node', 'Map', 'Set'];

function splitExtension(source) {
  const sf = parse(source);
  const declared = new Map();
  const roots = [];
  for (const statement of sf.statements) {
    if (ts.isVariableStatement(statement)) {
      assert.equal(statement.declarationList.declarations.length, 1);
      declared.set(statement.declarationList.declarations[0].name.text, statement);
    } else if (ts.isFunctionDeclaration(statement)) declared.set(statement.name.text, statement);
    else {
      assert.ok(ts.isExpressionStatement(statement));
      // A bare identifier has no effect. Everything else runs with the core.
      if (!ts.isIdentifier(statement.expression)) roots.push(statement);
    }
  }
  const cut = [];
  const methods = [];
  const take = (name, list, into) => {
    const type = declared.get(name).declarationList.declarations[0].initializer;
    assert.ok(ts.isClassExpression(type));
    for (const method of list) {
      const found = type.members.filter(m => ts.isMethodDeclaration(m) && m.name.text === method);
      assert.equal(found.length, 1, 'Unknown method ' + method);
      cut.push(found[0]);
      into?.push(found[0]);
    }
  };
  take('InjectedScript', EXTENSION_METHODS, methods);
  take('UtilityScript', UNREACHABLE_METHODS);

  const uses = (node, found = new Set()) => {
    if (cut.includes(node)) return found;
    if (isReference(node) && declared.has(node.text)) found.add(node.text);
    ts.forEachChild(node, child => { uses(child, found); });
    return found;
  };
  const reach = (names, stop) => {
    const seen = new Set();
    const visit = name => {
      if (seen.has(name) || stop.has(name)) return;
      seen.add(name);
      uses(declared.get(name)).forEach(visit);
    };
    names.forEach(visit);
    return seen;
  };
  const core = reach(roots.flatMap(s => [...uses(s)]), new Set(EXTENSION));
  const bodies = methods.flatMap(m => { const all = new Set(); ts.forEachChild(m, c => { uses(c, all); }); return [...all]; });
  const extension = reach([...EXTENSION, ...bodies], core);
  const coreNodes = [...roots, ...[...core].map(name => declared.get(name))];
  const lent = new Set();
  const borrow = set => set.forEach(name => { if (core.has(name)) lent.add(name); });
  extension.forEach(name => borrow(uses(declared.get(name))));
  borrow(new Set([...bodies, 'InjectedScript', 'generators']));
  const late = [...new Set(coreNodes.flatMap(n => [...uses(n)]))].filter(name => extension.has(name));

  // The extension receives values, so nothing it shares may be reassigned.
  walk(sf, n => {
    const target = ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment ? n.left :
      ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n) ? n.operand : undefined;
    if (target && ts.isIdentifier(target)) assert.ok(!lent.has(target.text) && !late.includes(target.text), 'Shared state: ' + target.text);
  });
  const text = node => {
    let out = source.slice(node.getFullStart(), node.getEnd());
    for (const method of cut.filter(m => m.pos >= node.getFullStart() && m.end <= node.getEnd()).sort((a, b) => b.pos - a.pos))
      out = out.slice(0, method.pos - node.getFullStart()) + out.slice(method.end - node.getFullStart());
    return out;
  };
  const inOrder = names => sf.statements.filter(s => names.has(s));
  const coreText = inOrder(new Set(coreNodes)).map(text).join('\n');
  const extensionNodes = inOrder(new Set([...extension].map(name => declared.get(name))));
  const extensionText = extensionNodes.map(text).join('\n') + methods.map(m => m.getText(sf)).join('\n');
  walk(parse(coreText), n => {
    if (ts.isPropertyAccessExpression(n)) assert.ok(!EXTENSION_METHODS.includes(n.name.text), 'The core uses ' + n.name.text);
  });
  const captured = CAPTURED.filter(name => new RegExp('\\b' + name + '\\b').test(extensionText));
  const lend = [...captured, ...lent].sort();
  return coreText + `
var ${late.join(', ')};
module.link = extension => { [${late.join(', ')}] = extension(${lend.join(', ')}); };
module.link((${lend.join(', ')}) => {
  ${extensionNodes.map(text).join('\n')}
  const { constructor, ...methods } = Object.getOwnPropertyDescriptors((class {
    get consoleApi() { return this._consoleApi || (this._consoleApi = new ConsoleAPI(this)); }
    ${methods.map(m => m.getText(sf)).join('\n')}
  }).prototype);
  Object.defineProperties(InjectedScript.prototype, methods);
  Object.assign(generators, { python: PythonLocatorFactory, java: JavaLocatorFactory, csharp: CSharpLocatorFactory, jsonl: JsonlLocatorFactory });
  return [${late.join(', ')}];
});
`;
}

// The upstream build lowers `a?.b` and `a ?? b` for old engines. Restore them.
// A temporary is only removed when the pattern accounts for all of its uses.
function restoreOptionalChains(source) {
  const isNull = n => n.kind === ts.SyntaxKind.NullKeyword;
  const isVoid = n => ts.isVoidExpression(n);
  const plain = n => ts.isParenthesizedExpression(n) ? plain(n.expression) : n;
  for (;;) {
    const sf = parse(source);
    const changes = [];
    const onlyUse = (name, node) => {
      for (let fn = node.parent; fn; fn = fn.parent) {
        if (!isFunc(fn) || !fn.body || !ts.isBlock(fn.body)) continue;
        const list = fn.body.statements.find(s => ts.isVariableStatement(s) && s.declarationList.declarations.some(d => d.name.text === name));
        if (!list) continue;
        let count = 0;
        walk(fn, n => { if (ts.isIdentifier(n) && n.text === name) count++; });
        return count === 3; // Its declaration, the assignment and this use.
      }
      return false;
    };
    const visit = node => {
      const before = changes.length;
      ts.forEachChild(node, visit);
      if (changes.length !== before || !ts.isConditionalExpression(node) || !ts.isBinaryExpression(node.condition) || !isNull(node.condition.right)) return;
      const {condition, whenTrue, whenFalse} = node;
      const tested = plain(condition.left);
      const assigned = ts.isBinaryExpression(tested) && tested.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      const name = assigned ? tested.left : tested;
      if (!ts.isIdentifier(name) || (assigned && !onlyUse(name.text, node))) return;
      const value = assigned ? tested.right : tested;
      if (condition.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken && isVoid(whenTrue)) {
        let base = whenFalse, link;
        while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base) || ts.isCallExpression(base)) { link = base; base = base.expression; }
        if (!link || !ts.isIdentifier(base) || base.text !== name.text) return;
        let tail = source.slice(base.getEnd(), whenFalse.getEnd()).trimStart();
        tail = ts.isPropertyAccessExpression(link) ? '?' + tail : '?.' + tail;
        const simple = ts.isIdentifier(value) || ts.isPropertyAccessExpression(value) || ts.isCallExpression(value) || ts.isElementAccessExpression(value);
        // Parentheses end a chain, so keep them where another access follows.
        const outer = ts.isParenthesizedExpression(node.parent) && !ts.isPropertyAccessExpression(node.parent.parent) &&
          !ts.isElementAccessExpression(node.parent.parent) && !ts.isCallExpression(node.parent.parent) ? node.parent : node;
        const from = value.getText(sf);
        changes.push([outer.getStart(sf), outer.getEnd(), ' ' + (simple ? from : '(' + from + ')') + tail + ' ']);
      } else if (condition.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken && ts.isIdentifier(whenTrue) && whenTrue.text === name.text) {
        const wrap = n => ts.isBinaryExpression(n) || ts.isConditionalExpression(n) || ts.isArrowFunction(n) ? '(' + n.getText(sf) + ')' : n.getText(sf);
        const bare = ts.isExpressionStatement(node.parent) || ts.isParenthesizedExpression(node.parent) || ts.isVariableDeclaration(node.parent) || ts.isPropertyAssignment(node.parent);
        const text = wrap(value) + ' ?? ' + wrap(whenFalse);
        changes.push([node.getStart(sf), node.getEnd(), bare ? text : '(' + text + ')']);
      }
    };
    visit(sf);
    if (!changes.length) break;
    for (const [start, end, text] of changes.sort((a, b) => b[0] - a[0])) source = source.slice(0, start) + text + source.slice(end);
  }
  // Drop the temporaries which have lost their uses.
  const sf = parse(source);
  const drops = [];
  walk(sf, fn => {
    if (!isFunc(fn) || !fn.body || !ts.isBlock(fn.body)) return;
    for (const s of fn.body.statements) {
      if (!ts.isVariableStatement(s) || s.declarationList.declarations.some(d => d.initializer || !/^_[a-z]\d*$/.test(d.name.text))) continue;
      const kept = s.declarationList.declarations.map(d => d.name.text).filter(name => {
        let count = 0;
        walk(fn, n => { if (ts.isIdentifier(n) && n.text === name) count++; });
        return count > 1;
      });
      drops.push([s.getStart(sf), s.getEnd(), kept.length ? `var ${kept.join(', ')};` : '']);
    }
  });
  for (const [start, end, text] of drops.sort((a, b) => b[0] - a[0])) source = source.slice(0, start) + text + source.slice(end);
  return source;
}

// Names that surround the library in SELECT_HEAD and SELECT_TAIL. The library
// must neither hide them nor rename those of its own that they refer to.
const RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else',
  'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof',
  'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void',
  'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected',
  'public', 'await', 'async', 'of', 'as', 'get', 'set', 'from', 'arguments', 'eval', 'undefined', 'NaN', 'Infinity',
  'probe', 'browserName', 'customEngines', 'isUnderTest', 'scriptsDisabled', 'testIdAttributeName',
  'isUtilityWorld', 'isInteractive', 'extension', 'module', 'exports', 'dom', 'compile', 'parse', 'validateFrames',
  'hasOpaqueFrame', 'query', 'select', 'stringifySelector', ...CAPTURED,
]);

const CHARS0 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_$';
const CHARS1 = CHARS0 + '0123456789';
function nthName(n) {
  let s = CHARS0[n % CHARS0.length];
  n = Math.floor(n / CHARS0.length);
  while (n > 0) {
    n--;
    s += CHARS1[n % CHARS1.length];
    n = Math.floor(n / CHARS1.length);
  }
  return s;
}

// Shorten variables. A scope only avoids the names which are visible in it and
// used there or further inside, so that most locals fit into one character.
function mangleLexicalIdentifiers(source) {
  const sf = parse(source);
  const opens = n => isFunc(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
    ts.isCatchClause(n) || ts.isCaseBlock(n) || ts.isClassExpression(n) || ts.isClassDeclaration(n) ||
    // The parameters share the scope of a function's or handler's body.
    (ts.isBlock(n) && !isFunc(n.parent) && !ts.isCatchClause(n.parent));
  const makeScope = (parent, isFn) => {
    const scope = {parent, bindings:new Map(), used:new Set(), children:[]};
    scope.fn = isFn ? scope : parent.fn;
    parent?.children.push(scope);
    return scope;
  };
  const root = makeScope(null, true);
  const scopeOf = new Map([[sf, root]]);
  const declarations = new Set();
  const bind = (scope, name) => {
    let binding = scope.bindings.get(name.text);
    if (!binding) scope.bindings.set(name.text, binding = {name:name.text, nodes:[], constant:false});
    declarations.add(name);
    binding.nodes.push(name);
  };
  const bindPattern = (pattern, scope) => {
    if (ts.isIdentifier(pattern)) bind(scope, pattern);
    else for (const element of pattern.elements) if (ts.isBindingElement(element)) bindPattern(element.name, scope);
  };
  const declare = (node, scope) => {
    let inner = scope;
    if (node !== sf && opens(node)) {
      if (ts.isFunctionDeclaration(node)) {
        // A nested block would also need the legacy hoisting of its functions.
        assert.equal(scope, scope.fn, 'Function declared in a block');
        bind(scope, node.name);
      }
      assert.ok(!ts.isClassDeclaration(node));
      scopeOf.set(node, inner = makeScope(scope, isFunc(node)));
      if ((ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) bind(inner, node.name);
      if (isFunc(node)) node.parameters.forEach(p => bindPattern(p.name, inner));
      if (ts.isCatchClause(node) && node.variableDeclaration) bindPattern(node.variableDeclaration.name, inner);
    } else if (ts.isVariableDeclarationList(node)) {
      const target = node.flags & ts.NodeFlags.BlockScoped ? scope : scope.fn;
      node.declarations.forEach(d => bindPattern(d.name, target));
      if (node.flags & ts.NodeFlags.Const) node.declarations.forEach(d => walk(d.name, n => {
        if (declarations.has(n)) scope.bindings.get(n.text).constant = true;
      }));
    }
    assert.ok(!ts.isWithStatement(node));
    assert.ok(!(ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval'));
    ts.forEachChild(node, child => declare(child, inner));
  };
  declare(sf, root);
  // Declarations count as uses too: `var` may not cross a `let` of its name.
  const resolve = (node, scope) => {
    const inner = scopeOf.get(node) ?? scope;
    if (isReference(node)) {
      const crossed = [];
      let at = inner;
      for (; at && !at.bindings.has(node.text); at = at.parent) crossed.push(at);
      const binding = at?.bindings.get(node.text);
      if (binding && !declarations.has(node)) binding.nodes.push(node);
      const p = node.parent;
      const written = (ts.isBinaryExpression(p) && p.left === node && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) || ts.isPostfixUnaryExpression(p) ||
        (ts.isPrefixUnaryExpression(p) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken));
      assert.ok(!(written && binding?.constant), 'Assignment to a constant'); // compactScript() prints `let`.
      for (const s of at ? [...crossed, at] : crossed) s.used.add(binding ?? node.text);
    }
    ts.forEachChild(node, child => resolve(child, inner));
  };
  resolve(sf, root);
  const assign = scope => {
    const taken = new Set();
    const own = [...scope.bindings.values()];
    for (const item of scope.used) {
      if (typeof item === 'string') taken.add(item);
      else if (item.short) taken.add(item.short); // An outer variable, named before.
    }
    for (const binding of own) if (RESERVED.has(binding.name)) taken.add(binding.short = binding.name);
    let next = 0;
    for (const binding of own.filter(b => !b.short).sort((a, b) => b.nodes.length - a.nodes.length)) {
      do { binding.short = nthName(next++); } while (RESERVED.has(binding.short) || taken.has(binding.short));
      taken.add(binding.short);
    }
    scope.children.forEach(assign);
  };
  assign(root);
  const edits = [];
  const collect = scope => {
    for (const {name, short, nodes} of scope.bindings.values()) {
      if (short === name) continue;
      for (const node of nodes) {
        const p = node.parent;
        const shorthand = (ts.isShorthandPropertyAssignment(p) && p.name === node) ||
          (ts.isBindingElement(p) && p.name === node && !p.propertyName && !p.dotDotDotToken && ts.isObjectBindingPattern(p.parent));
        edits.push([node.getStart(sf), node.getEnd(), shorthand ? `${name}:${short}` : short]);
      }
    }
    scope.children.forEach(collect);
  };
  collect(root);
  let out = '', position = 0;
  for (const [start, end, text] of edits.sort((a, b) => a[0] - b[0])) {
    assert.ok(start >= position, 'Overlapping edits');
    out += source.slice(position, start) + text;
    position = end;
  }
  return out + source.slice(position);
}

// Print the syntax tree token by token, with a separator only where two tokens
// would run together. Every statement ends in a semicolon or brace in the
// source, so no line break is needed.
function compactScript(source) {
  const sf = parse(source);
  let out = '';
  const emit = text => {
    const last = out[out.length - 1], first = text[0];
    if (out && (/[\w$]/.test(last) && /[\w$\\]/.test(first) || (first === '+' || first === '-') && last === first ||
      first === '/' && last === '/' || /\d/.test(last) && first === '.' && /(?:^|[^\w$.])\d+$/.test(out))) out += ' ';
    // One wider character would make V8 store the entire script as UTF-16.
    out += text.replace(/[^\n -~]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  };
  const quote = text => {
    // DOM_SCRIPT travels inside JSON, which escapes double quotes.
    const body = text.slice(1, -1);
    return text[0] === '"' && !body.includes("'") ? "'" + body.replace(/\\"/g, '"') + "'" : text;
  };
  const isPlain = s => ts.isExpressionStatement(s) || ts.isReturnStatement(s) || ts.isThrowStatement(s) ||
    ts.isBreakStatement(s) || ts.isContinueStatement(s);
  const endsPlain = s => isPlain(s) || ts.isVariableStatement(s) || (ts.isBlock(s) ? s.statements.length === 1 && endsPlain(s.statements[0]) :
    ts.isIfStatement(s) ? endsPlain(s.elseStatement ?? s.thenStatement) :
    (ts.isForStatement(s) || ts.isForInStatement(s) || ts.isForOfStatement(s) || ts.isWhileStatement(s)) && endsPlain(s.statement));
  const print = node => {
    if (node.kind === ts.SyntaxKind.TrueKeyword) return emit('!0');
    if (node.kind === ts.SyntaxKind.FalseKeyword) return emit('!1');
    if (node.kind === ts.SyntaxKind.ConstKeyword) return emit('let'); // The mangler has checked that nothing assigns to it.
    if (ts.isStringLiteral(node)) return emit(quote(node.getText(sf)));
    if (ts.isArrowFunction(node)) {
      const [only] = node.parameters;
      node.modifiers?.forEach(print);
      if (node.parameters.length === 1 && ts.isIdentifier(only.name) && !only.initializer && !only.dotDotDotToken) print(only.name);
      else {
        emit('(');
        node.parameters.forEach((p, i) => { if (i) emit(','); print(p); });
        emit(')');
      }
      emit('=>');
      const [statement] = ts.isBlock(node.body) && node.body.statements.length === 1 ? node.body.statements : [];
      if (!statement || !ts.isReturnStatement(statement) || !statement.expression) return print(node.body);
      const value = statement.expression;
      let first = value;
      while (first.getChildCount(sf)) first = first.getChildAt(0, sf);
      const wrap = first.kind === ts.SyntaxKind.OpenBraceToken || ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.CommaToken;
      if (wrap) emit('(');
      print(value);
      if (wrap) emit(')');
      return;
    }
    // Keep the braces of `if (a) {if (b) c} else d`.
    const p = node.parent;
    if (ts.isBlock(node) && node.statements.length === 1 && isPlain(node.statements[0]) &&
      (ts.isIfStatement(p) || ts.isForStatement(p) || ts.isForInStatement(p) || ts.isForOfStatement(p) || ts.isWhileStatement(p)))
      return print(node.statements[0]);
    const children = node.getChildren(sf);
    if (!children.length) {
      if (node.kind !== ts.SyntaxKind.EndOfFileToken && node.getWidth(sf)) emit(node.getText(sf));
      return;
    }
    const statements = ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node) || ts.isDefaultClause(node) ? node.statements : undefined;
    if (!statements) return children.forEach(print);
    for (const child of children) {
      if (child.kind !== ts.SyntaxKind.SyntaxList || child.pos !== statements.pos) { print(child); continue; }
      statements.forEach((statement, i) => {
        const kind = s => ts.isVariableStatement(s) ? s.declarationList.flags & ts.NodeFlags.BlockScoped ? 'let' : 'var' : '';
        if (i && kind(statement) && kind(statement) === kind(statements[i - 1])) {
          assert.equal(out.at(-1), ';');
          out = out.slice(0, -1);
          emit(',');
          for (const part of statement.declarationList.getChildren(sf).slice(1)) print(part);
          emit(';');
        } else print(statement);
      });
      // The last semicolon is optional before a brace, unless it is a whole statement.
      const last = statements[statements.length - 1];
      if (ts.isBlock(node) && last && out.endsWith(';') && endsPlain(last)) out = out.slice(0, -1);
    }
  };
  print(sf);
  return out;
}

js = compactScript(mangleLexicalIdentifiers(restoreOptionalChains(splitExtension(js))));
new Function('module', js);
assert.ok(!js.includes('"###') && !/[^\n -~]/.test(js), 'Expected plain ASCII');
const LINK = 'module.link(';
const core = js.lastIndexOf(LINK);
assert.ok(core > 0 && js.endsWith(');'));
assert.ok(js.slice(0, core).includes('function stringifySelector('));
const output = [
  'namespace playwright', '',
  '// Generated by tools/browser-dom.mjs from Playwright 1.66.1, packages/injected.',
  '// Copyright (c) Microsoft Corporation. Apache-2.0. See LICENSE and NOTICE.',
  '// Local change: matchers return synchronously and the caller measures the viewport ratio.',
  '// Only this code runs inside the tab. Blood owns the session and protocol.',
  'const DOM_SCRIPT: str = r###"' + js + '"###', '',
  '// Highlights, the console and recorder helpers and the locators of other languages',
  '// follow the core as the argument of one call. Most documents never need them.',
  `const DOM_CORE_END: u64 = ${core}`,
  `const DOM_EXTENSION_START: u64 = ${core + LINK.length}`,
  `const DOM_EXTENSION_END: u64 = ${js.length - 2}`, '',
].join('\n');
if (process.argv.includes('--check'))
  assert.ok(readFileSync('injected.blood', 'utf8') === output, 'Browser DOM helper has drifted');
else writeFileSync('injected.blood', output);
