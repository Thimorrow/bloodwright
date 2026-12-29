import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { fastResolve, loadProjectModule, projectResolver } from '../project-resolver.mjs';

function fixture(t, files) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'blood-resolver-')));
  t.after(() => rmSync(root, { recursive:true, force:true }));
  for (const [name, data] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive:true });
    writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data));
  }
  return root;
}

function resolveFrom(resolver, parent, name, condition = 'import') {
  return resolver(name, { parentURL:pathToFileURL(parent).href, conditions:[condition] }, value => value);
}

test('mapped directories resolve TypeScript sources for package main before index', t => {
  const root = fixture(t, {
    'tsconfig.json': { compilerOptions:{ paths:{ 'app/*':['./packages/*'] } } },
    'packages/lib/package.json': { main:'./src/main.js', exports:'./other.js' },
    'packages/lib/src/main.ts': '',
    'packages/lib/index.js': '',
    'packages/lib/other.js': '',
  });
  const resolver = projectResolver();
  const entry = join(root, 'test.ts');
  const main = join(root, 'packages/lib/src/main.ts');
  assert.equal(resolveFrom(resolver, entry, 'app/lib'), pathToFileURL(main).href);
  assert.equal(resolveFrom(resolver, entry, 'app/lib', 'require'), main);
});

test('a symlinked project keeps config imports separate from forced test aliases', t => {
  const root = fixture(t, {
    'source/playwright.config.ts': '',
    'source/tsconfig.json': { compilerOptions:{ paths:{ settings:['./config'] } } },
    'source/tests.json': { compilerOptions:{ paths:{ settings:['./tests'] } } },
    'source/config.ts': '',
    'source/tests.ts': '',
  });
  symlinkSync(join(root, 'source'), join(root, 'link'), 'junction');
  const resolver = projectResolver(join(root, 'link/tests.json'), join(root, 'link/playwright.config.ts'));
  const config = join(root, 'source/playwright.config.ts');
  assert.equal(resolveFrom(resolver, config, 'settings'), pathToFileURL(join(root, 'source/config.ts')).href);
  assert.equal(resolveFrom(resolver, join(root, 'source/a.test.ts'), 'settings', 'require'), join(root, 'link/tests.ts'));
});

test('baseUrl keeps Node directory main resolution when the entry is a folder', t => {
  const root = fixture(t, {
    'tsconfig.json': { compilerOptions:{ baseUrl:'.' } },
    'lib/package.json': { main:'./dist' },
    'lib/dist/index.js': '',
    'lib/index.js': '',
  });
  const result = resolveFrom(projectResolver(), join(root, 'test.ts'), 'lib');
  assert.equal(result, pathToFileURL(join(root, 'lib/dist/index.js')).href);
});

// Load modules exactly like a runner host does, but in this process.
async function withHooks(callback) {
  const hooks = registerHooks({ load:loadProjectModule, resolve:(name, context, next) => fastResolve(next)(name, context) });
  try { return await callback(path => import(pathToFileURL(path).href)); }
  finally { hooks.deregister(); }
}
const format = path => loadProjectModule(pathToFileURL(path).href, { conditions:['import'] }, () => assert.fail('unexpected next')).format;

test('imports which only types mention are dropped as TypeScript does', async t => {
  const root = fixture(t, {
    'package.json': { type:'module' },
    'types.ts': 'export interface Data { n: number }\nexport const live = 7;\nexport function call(...args: unknown[]) { return args.length; }\n',
    'mixed.ts': "import { Data, live } from './types.ts';\nexport const value: Data = { n: live };\n",
    // Mentions in comments, strings, templates and patterns are no uses.
    'text.ts': "import { Data, call } from './types.ts';\n// new Data()\nexport const value = [call('Data('), `new Data() ${call(`Data.x()`)}`, /new Data()/.source.length];\nexport type D = Data;\n",
    'explicit.ts': "import { type Data, call } from './types.ts';\nexport const value: Data = { n:call(1, 2) };\n",
  });
  await withHooks(async load => {
    assert.deepEqual((await load(join(root, 'mixed.ts'))).value, { n:7 });
    assert.deepEqual((await load(join(root, 'text.ts'))).value, [1, 'new Data() 1', 10]);
    assert.deepEqual((await load(join(root, 'explicit.ts'))).value, { n:2 });
  });
  // Ordinary specs still avoid the compiler.
  assert.equal(format(join(root, 'explicit.ts')), 'module-typescript');
  assert.equal(format(join(root, 'mixed.ts')), 'module');
});

test('quoted require calls keep a source with imports in CommonJS', async t => {
  const root = fixture(t, {
    'package.json': {},
    'data.json': { n:3 },
    'mixed.ts': "import { sep } from 'node:path';\nconst data = require('./data.json');\nexport const value = [sep.length, data.n];\n",
    'plain.ts': "const { sep } = require('node:path');\nmodule.exports = { value: sep.length as number };\n",
    // The word in a comment is no call.
    'module.ts': "// require('x')\nimport { join } from 'node:path';\nexport const value: string = join('a', 'b');\n",
  });
  await withHooks(async load => {
    assert.deepEqual((await load(join(root, 'mixed.ts'))).value, [1, 3]);
    assert.equal((await load(join(root, 'plain.ts'))).default.value, 1);
  });
  assert.equal(format(join(root, 'plain.ts')), 'commonjs-typescript');
  assert.equal(format(join(root, 'module.ts')), 'module-typescript');
});

test('only static JSON dependencies need CommonJS lowering', async t => {
  const root = fixture(t, {
    'package.json': {},
    'data.json': { n:3 },
    'export.ts': "export { default as data } from /* fixture */ './data.json';",
    'side.ts': "import './data.json'; export const ok = true;",
    'text.ts': "export const file = './data.json';",
  });
  await withHooks(async load => {
    assert.deepEqual((await load(join(root, 'export.ts'))).default.data, { n:3 });
    assert.equal((await load(join(root, 'side.ts'))).default.ok, true);
  });
  assert.equal(format(join(root, 'text.ts')), 'module-typescript');
});

test('syntax which needs generated code falls back to the compiler', async t => {
  const root = fixture(t, {
    'package.json': { type:'module' },
    'assertion.ts': 'export const value = <number>42;\nexport const list = [<string>"a", (<any>value) + 1];\n',
    'property.ts': 'export class A { constructor(a = (() => 1)(), readonly b = a + 1) {} }\nexport const value = new A().b;\n',
    'compare.ts': 'let n = 1;\nexport const value = n++ < 3 && 1 << 2 < 9 && (n + 4) / 2 < 5;\n',
  });
  await withHooks(async load => {
    const { value, list } = await load(join(root, 'assertion.ts'));
    assert.deepEqual([value, list], [42, ['a', 43]]);
    assert.equal((await load(join(root, 'property.ts'))).value, 2);
    assert.equal((await load(join(root, 'compare.ts'))).value, true);
  });
  assert.equal(format(join(root, 'compare.ts')), 'module-typescript');
});

test('a target behind a comment still selects the class field semantics', async t => {
  const source = `let calls = 0;
    class Base { set name(value: string) { calls++; } }
    class Derived extends Base { name = 'x'; }
    new Derived();
    export const value = calls;`;
  const root = fixture(t, {
    'package.json': { type:'module' },
    'old/tsconfig.json': '{"compilerOptions":{"target": /* comment */ "ES2015"}}',
    'old/a.ts': source,
    'new/tsconfig.json': '{ // "extends" and "references" are only words here\n"compilerOptions":{"target": /* "ES5" */ "es2022",}}',
    'new/a.ts': source,
  });
  await withHooks(async load => {
    assert.equal((await load(join(root, 'old/a.ts'))).value, 1);
    assert.equal((await load(join(root, 'new/a.ts'))).value, 0);
  });
  assert.equal(format(join(root, 'new/a.ts')), 'module-typescript');
});

test('a helper is one module through its real path and a symlink', async t => {
  const root = fixture(t, { 'package.json': { type:'module' }, 'real/helper.ts': 'export const token = {};\n' });
  symlinkSync(join(root, 'real'), join(root, 'link'), 'junction');
  await withHooks(async load => {
    const { token } = await load(join(root, 'real/helper.ts'));
    assert.equal((await load(join(root, 'link/helper.ts'))).token, token);
    // A query still asks for an instance of its own.
    assert.notEqual((await import(pathToFileURL(join(root, 'real/helper.ts')).href + '?again')).token, token);
  });
});

test('auto-accessors and local type exports are lowered before loading', async t => {
  const root = fixture(t, {
    'package.json': {type:'module'},
    'auto.ts': 'export class C { accessor value: number = 1; }',
    'local.ts': 'interface Data { n: number }; export { Data }; export const value = 1;',
  });
  await withHooks(async load => {
    const { C } = await load(join(root, 'auto.ts'));
    assert.equal(new C().value, 1);
    assert.deepEqual(Object.keys(await load(join(root, 'local.ts'))), ['value']);
  });
});

test('CommonJS TypeScript keeps its format with a query or fragment', async t => {
  const root = fixture(t, {'package.json':{}, 'a.ts':'module.exports = { value: 7 as number };'});
  const url = pathToFileURL(join(root, 'a.ts')).href;
  await withHooks(async () => {
    for (const suffix of ['?v=1', '#first'])
      assert.equal((await import(url + suffix)).default.value, 7);
  });
});
