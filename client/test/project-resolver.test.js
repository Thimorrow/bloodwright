import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { projectResolver } from '../project-resolver.mjs';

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
