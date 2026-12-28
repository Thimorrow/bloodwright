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
];
let js = original;
for (const [before, after] of edits) {
  assert.equal(js.split(before).length, 2, 'Injected matcher source has changed: ' + before);
  js = js.replace(before, () => after);
}

// Deterministically strip comments, shorten lexical identifiers in eval-free
// scopes, and remove excess whitespace outside string, template and regex
// literals without changing runtime behavior.
const RESERVED = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else',
  'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof',
  'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void',
  'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected',
  'public', 'await', 'async', 'of', 'as', 'get', 'set', 'from', 'arguments', 'eval', 'undefined', 'NaN', 'Infinity',
  // Outer identifiers from SELECT_HEAD / SELECT_TAIL in selectors.blood.
  'probe', 'browserName', 'customEngines', 'isUnderTest', 'scriptsDisabled', 'testIdAttributeName',
  'isUtilityWorld', 'isInteractive', 'module', 'exports', 'dom', 'compile', 'parse', 'validateFrames',
  'Event', 'MouseEvent', 'KeyboardEvent', 'InputEvent', 'CustomEvent', 'Node', 'Map', 'Set',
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

function mangleLexicalIdentifiers(source) {
  const sf = ts.createSourceFile('dom.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const isFunc = n =>
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) ||
    ts.isConstructorDeclaration(n);
  const isScopeNode = n =>
    ts.isSourceFile(n) || isFunc(n) || ts.isBlock(n) || ts.isForStatement(n) ||
    ts.isForInStatement(n) || ts.isForOfStatement(n) || ts.isCatchClause(n) ||
    ts.isSwitchStatement(n) || ts.isClassDeclaration(n) || ts.isClassExpression(n);
  const makeScope = (node, parent, isFn) => ({
    node, parent, isFn,
    fnScope: isFn ? null : (parent ? parent.fnScope : null),
    bindings: new Map(),
    usedNames: new Set(),
    children: [],
    hasEval: false,
  });
  const root = makeScope(sf, null, true);
  root.fnScope = root;
  const scopeOf = new Map([[sf, root]]);
  const addBinding = (scope, nameNode, kind) => {
    const target = kind === 'var' || kind === 'fn' ? scope.fnScope : scope;
    let b = target.bindings.get(nameNode.text);
    if (!b) { b = { name: nameNode.text, decls: [], refs: [] }; target.bindings.set(nameNode.text, b); }
    b.decls.push(nameNode);
  };
  const bindPattern = (pat, scope, kind) => {
    if (ts.isIdentifier(pat)) addBinding(scope, pat, kind);
    else if (ts.isObjectBindingPattern(pat) || ts.isArrayBindingPattern(pat)) {
      for (const el of pat.elements) if (ts.isBindingElement(el)) bindPattern(el.name, scope, kind);
    }
  };
  const pass1 = (node, scope) => {
    let cur = scope;
    if (node !== sf && isScopeNode(node)) {
      if (ts.isFunctionDeclaration(node) && node.name) addBinding(scope, node.name, 'fn');
      if (ts.isClassDeclaration(node) && node.name) addBinding(scope, node.name, 'let');
      cur = makeScope(node, scope, isFunc(node));
      if (isFunc(node)) cur.fnScope = cur;
      scope.children.push(cur);
      scopeOf.set(node, cur);
      if (isFunc(node)) {
        if (ts.isFunctionExpression(node) && node.name) addBinding(cur, node.name, 'let');
        for (const param of node.parameters) bindPattern(param.name, cur, 'param');
      } else if (ts.isClassExpression(node) && node.name) {
        addBinding(cur, node.name, 'let');
      } else if (ts.isCatchClause(node) && node.variableDeclaration) {
        bindPattern(node.variableDeclaration.name, cur, 'let');
      }
    } else if (ts.isVariableDeclarationList(node)) {
      const kind = (node.flags & ts.NodeFlags.Const) ? 'const' : (node.flags & ts.NodeFlags.Let) ? 'let' : 'var';
      for (const d of node.declarations) bindPattern(d.name, cur, kind);
    }
    if (ts.isWithStatement(node) || (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval')) {
      for (let s = cur; s; s = s.parent) s.hasEval = true;
    }
    ts.forEachChild(node, ch => pass1(ch, cur));
  };
  pass1(sf, root);

  const declSet = new Set();
  const collectDecls = s => {
    for (const b of s.bindings.values()) for (const d of b.decls) declSet.add(d);
    for (const c of s.children) collectDecls(c);
  };
  collectDecls(root);

  const isRefIdentifier = n => {
    if (!ts.isIdentifier(n) || declSet.has(n)) return false;
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return false;
    if (ts.isPropertyAssignment(p) && p.name === n) return false;
    if (ts.isMethodDeclaration(p) && p.name === n) return false;
    if (ts.isGetAccessorDeclaration(p) && p.name === n) return false;
    if (ts.isSetAccessorDeclaration(p) && p.name === n) return false;
    if (ts.isPropertyDeclaration(p) && p.name === n) return false;
    if (ts.isLabeledStatement(p) && p.label === n) return false;
    if ((ts.isBreakStatement(p) || ts.isContinueStatement(p)) && p.label === n) return false;
    if (ts.isBindingElement(p) && p.propertyName === n) return false;
    return true;
  };
  const pass2 = (node, scope) => {
    const cur = scopeOf.get(node) || scope;
    if (isRefIdentifier(node)) {
      const name = node.text;
      let found = null;
      for (let s = cur; s; s = s.parent) {
        s.usedNames.add(name);
        if (!found && s.bindings.has(name)) found = s.bindings.get(name);
      }
      if (found) found.refs.push(node);
    }
    ts.forEachChild(node, ch => pass2(ch, cur));
  };
  pass2(sf, root);

  const edits = [];
  const assignNames = (scope, forbidden) => {
    const localForbidden = new Set(forbidden);
    for (const name of scope.usedNames) localForbidden.add(name);
    if (!scope.hasEval) {
      const cands = [...scope.bindings.values()]
        .filter(b => b.name.length > 1 && !RESERVED.has(b.name))
        .sort((a, b) => (b.decls.length + b.refs.length) * b.name.length - (a.decls.length + a.refs.length) * a.name.length);
      let idx = 0;
      for (const b of cands) {
        let next;
        do { next = nthName(idx++); } while (RESERVED.has(next) || localForbidden.has(next) || scope.bindings.has(next));
        if (next.length >= b.name.length) continue;
        localForbidden.add(next);
        for (const d of b.decls) {
          if (d.parent && ts.isBindingElement(d.parent) && !d.parent.propertyName && d.parent.parent && ts.isObjectBindingPattern(d.parent.parent)) {
            edits.push([d.getStart(sf), d.getEnd(), `${b.name}:${next}`]);
          } else {
            edits.push([d.getStart(sf), d.getEnd(), next]);
          }
        }
        for (const r of b.refs) {
          if (r.parent && ts.isShorthandPropertyAssignment(r.parent) && r.parent.name === r) {
            edits.push([r.getStart(sf), r.getEnd(), `${b.name}:${next}`]);
          } else {
            edits.push([r.getStart(sf), r.getEnd(), next]);
          }
        }
      }
    }
    for (const c of scope.children) assignNames(c, localForbidden);
  };
  assignNames(root, new Set());
  edits.sort((a, b) => b[0] - a[0]);
  let out = source;
  for (const [s, e, rep] of edits) out = out.slice(0, s) + rep + out.slice(e);
  return out;
}

function compactScript(source) {
  const sf = ts.createSourceFile('dom.js', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
  const printed = mangleLexicalIdentifiers(printer.printFile(sf));
  const parsed = ts.createSourceFile('dom2.js', printed, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const spans = [];
  const visit = node => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ||
        ts.isRegularExpressionLiteral(node)) {
      spans.push([node.getStart(parsed), node.getEnd()]);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  spans.sort((a, b) => a[0] - b[0]);
  const compactChunk = chunk => chunk
    .replace(/^[ \t]+/gm, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n+/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *([{}()[\];,:]) */g, '$1')
    .replace(/ *(=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\+=|-=|\*=|\/=|%=) */g, '$1')
    .replace(/ *= */g, '=')
    .replace(/([;{},])\n/g, '$1')
    .replace(/\n([}\])])/g, '$1');
  let out = '';
  let pos = 0;
  for (const [start, end] of spans) {
    if (start > pos) out += compactChunk(printed.slice(pos, start));
    out += printed.slice(start, end);
    pos = end;
  }
  if (pos < printed.length) out += compactChunk(printed.slice(pos));
  return out;
}

js = compactScript(js);
new Function('module', js);
assert.ok(!js.includes('"###'));
const output = [
  'namespace playwright', '',
  '// Generated by tools/browser-dom.mjs from Playwright 1.66.1, packages/injected.',
  '// Copyright (c) Microsoft Corporation. Apache-2.0. See LICENSE and NOTICE.',
  '// Local change: matchers return synchronously and the caller measures the viewport ratio.',
  '// Only this code runs inside the tab. Blood owns the session and protocol.',
  'const DOM_SCRIPT: str = r###"' + js + '"###', '',
].join('\n');
if (process.argv.includes('--check'))
  assert.ok(readFileSync('injected.blood', 'utf8') === output, 'Browser DOM helper has drifted');
else writeFileSync('injected.blood', output);
