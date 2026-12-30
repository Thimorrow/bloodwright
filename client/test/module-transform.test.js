import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { transformModule } from '../module-transform.mjs';
import { loadProjectModule } from '../project-resolver.mjs';

const ts = createRequire(new URL('../../bench/package.json', import.meta.url))('typescript');

test('lowers decorators and keeps original stack locations', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-transform-'));
  try {
    const source = `function tag(value: unknown, context: unknown) {}
class A {
  @tag
  run() { throw Error('here'); }
}
export default () => new A().run();
`;
    const file = join(dir, 'a.ts');
    const output = transformModule(ts, pathToFileURL(file).href, source).source;
    const compiled = join(dir, 'a.mjs');
    writeFileSync(file, source);
    writeFileSync(compiled, output);
    const run = (await import(pathToFileURL(compiled).href)).default;
    assert.throws(run, error => error.stack.includes(file + ':4:'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reports the file and position of a syntax error', () => {
  const file = join(tmpdir(), 'broken.ts');
  assert.throws(() => transformModule(ts, pathToFileURL(file).href, 'const a = 1;\nconst = 2;\n'),
    error => error instanceof SyntaxError && error.message.startsWith(file + ':2:7: '));
});

test('loads css imports as empty modules in esm packages', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-transform-css-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }));
    const file = join(dir, 'index.css');
    const result = transformModule(ts, pathToFileURL(file).href, 'body { color: red; }');
    assert.deepEqual(result, { format: 'commonjs', source: '', shortCircuit: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('handles BLOOD_BUILD_EXTERNAL for ESM passthrough and CJS raw TS', () => {
  const root = mkdtempSync(join(tmpdir(), 'blood-external-'));
  const prev = process.env.BLOOD_BUILD_EXTERNAL;
  try {
    const cjsFile = join(root, 'a.spec.ts');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'commonjs' }));
    writeFileSync(cjsFile, 'let page: Page;\n');
    const esmPkg = mkdtempSync(join(tmpdir(), 'blood-external-esm-'));
    try {
      writeFileSync(join(esmPkg, 'package.json'), JSON.stringify({ type: 'module' }));
      const esmFile = join(esmPkg, 'b.test.js');
      writeFileSync(esmFile, 'export const value = 1;\n');
      let called = 0;
      const sentinel = { format: 'module', source: 'export const value = 2;\n', shortCircuit: true };
      const next = () => { called++; return sentinel; };

      process.env.BLOOD_BUILD_EXTERNAL = JSON.stringify(['*']);
      assert.equal(loadProjectModule(pathToFileURL(esmFile).href, { conditions: ['import'] }, next), sentinel);
      assert.equal(called, 1);

      process.env.BLOOD_BUILD_EXTERNAL = JSON.stringify(['**/a.spec.ts']);
      assert.deepEqual(loadProjectModule(pathToFileURL(cjsFile).href, { conditions: ['require'] }, next),
        { format: 'commonjs', source: 'let page: Page;\n', shortCircuit: true });
      assert.equal(called, 1);
    } finally {
      rmSync(esmPkg, { recursive: true, force: true });
    }
  } finally {
    if (prev === undefined) delete process.env.BLOOD_BUILD_EXTERNAL;
    else process.env.BLOOD_BUILD_EXTERNAL = prev;
    rmSync(root, { recursive: true, force: true });
  }
});

test('keeps import() in CommonJS output for functions which run in a page', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-import-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{}');
    const source = 'export const load = async () => (await import("http://127.0.0.1/a.js")).foo;\n';
    const {format, source:output} = transformModule(ts, pathToFileURL(join(dir, 'a.ts')).href, source);
    assert.equal(format, 'commonjs');
    assert.match(output, /await import\s*\("http:\/\/127\.0\.0\.1\/a\.js"\)/);
    assert.doesNotMatch(output, /__importStar\(require|__blood_import__/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('uses native module-typescript fast path for ordinary TS and falls back for enums and CJS+ESM mix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-fast-ts-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{}');
    const plain = join(dir, 'plain.ts');
    writeFileSync(plain, 'export const answer: number = 42;\n');
    const plainResult = loadProjectModule(pathToFileURL(plain).href, { conditions: ['import'] }, () => { throw Error('unexpected next'); });
    assert.equal(plainResult.format, 'module-typescript');

    const withEnum = join(dir, 'enum.ts');
    writeFileSync(withEnum, 'export enum Color { Red, Blue }\n');
    const enumResult = loadProjectModule(pathToFileURL(withEnum).href, { conditions: ['import'] }, () => { throw Error('unexpected next'); });
    assert.equal(enumResult.format, 'commonjs');

    const mixed = join(dir, 'mixed.ts');
    writeFileSync(mixed, 'import { join } from "node:path";\nexport const here = join(__dirname, "x");\n');
    const mixedResult = loadProjectModule(pathToFileURL(mixed).href, { conditions: ['import'] }, () => { throw Error('unexpected next'); });
    assert.equal(mixedResult.format, 'commonjs');

    const ctsEsm = join(dir, 'esm.cts');
    writeFileSync(ctsEsm, 'import { join } from "node:path";\nexport const p = join("a", "b");\n');
    const ctsResult = loadProjectModule(pathToFileURL(ctsEsm).href, { conditions: ['import'] }, () => { throw Error('unexpected next'); });
    assert.equal(ctsResult.format, 'commonjs');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
