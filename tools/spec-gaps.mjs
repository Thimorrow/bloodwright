// Plan batches without running any spec, config or user-defined module.
import { isBuiltin } from 'node:module';
import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from '../bench/node_modules/typescript/lib/typescript.js';

const verified = new Set([
  'passed-with-local-fixtures', 'checked-with-upstream-exceptions',
  'checked-with-runner-fixtures', 'checked-with-mcp-fixtures', 'checked-with-cli-fixtures', 'checked-on-chromium',
]);

function dependencies(path, text) {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest);
  const imports = new Set();
  const fixtures = new Set();
  function visit(node) {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
      const specifier = node.moduleSpecifier.text;
      const bindings = node.importClause?.namedBindings;
      const types = !node.importClause?.name && bindings && ts.isNamedImports(bindings) &&
        bindings.elements.length && bindings.elements.every(element => element.isTypeOnly);
      if (!types && !isBuiltin(specifier))
        imports.add(specifier.startsWith('.') ? posix.join(posix.dirname(path), specifier) : specifier);
    }
    // A fixture name comes from a destructured first parameter of a test or hook.
    if (ts.isCallExpression(node)) {
      const fn = node.arguments.at(-1);
      const param = fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && fn.parameters[0];
      if (param && ts.isObjectBindingPattern(param.name) &&
          /^(test|it|[\w$]+Test)(?:\.(?:skip|fixme|only|fail|beforeEach|afterEach|beforeAll|afterAll))*$/.test(node.expression.getText(file))) {
        for (const binding of param.name.elements) {
          const key = binding.propertyName ?? binding.name;
          if (!binding.dotDotDotToken && (ts.isIdentifier(key) || ts.isStringLiteral(key))) fixtures.add(key.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return {imports, fixtures};
}

export function analyze(items, read) {
  const known = {imports:new Set(), fixtures:new Set()};
  const batches = new Map();
  const pending = [];
  let checked = 0;
  for (const [id, item] of Object.entries(items)) {
    if (!id.startsWith('spec:')) continue;
    const path = id.slice(5);
    const deps = dependencies(path, read(item.source));
    if (verified.has(item.status)) {
      ++checked;
      for (const kind of Object.keys(known)) for (const key of deps[kind]) known[kind].add(key);
    } else {
      pending.push({path, ...deps});
    }
  }
  for (const {path, imports, fixtures} of pending) {
    const suite = path.split('/')[0];
    const group = batches.get(suite) ?? {suite, files:[], shared:new Map(), candidates:[]};
    batches.set(suite, group);
    const unseen = [];
    for (const [kind, keys] of Object.entries({imports, fixtures})) {
      for (const key of keys) {
        if (known[kind].has(key)) continue;
        const name = (kind === 'imports' ? 'import ' : 'fixture ') + key;
        unseen.push(name);
        group.shared.set(name, (group.shared.get(name) ?? 0) + 1);
      }
    }
    if (!unseen.length) group.candidates.push(path);
    group.files.push({path, unseen:unseen.sort()});
  }
  const suites = [...batches.values()].sort((a,b) => b.files.length - a.files.length || a.suite.localeCompare(b.suite));
  for (const group of suites) {
    group.shared = [...group.shared].map(([key,count]) => ({key,count})).sort((a,b) => b.count - a.count || a.key.localeCompare(b.key));
    group.files.sort((a,b) => a.unseen.length - b.unseen.length || a.path.localeCompare(b.path));
    group.candidates.sort();
  }
  return {checked, remaining:pending.length, suites};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const data = JSON.parse(readFileSync(0, 'utf8'));
  const report = analyze(data.items, path => readFileSync('.reference/playwright/' + path, 'utf8'));
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.checked + ' verified files, ' + report.remaining + ' unverified.');
    console.log('Static hints only. Candidates share known imports and fixture names. No tests were run.');
    for (const {suite, files, candidates, shared} of report.suites) {
      console.log('\n' + suite + ' (' + files.length + ' pending, ' + candidates.length + ' candidates)');
      for (const {key, count} of shared.slice(0, 4)) console.log('  ' + count + ' files use ' + key);
      if (candidates.length) console.log('  ' + candidates.slice(0, 4).join(' '));
    }
  }
}
