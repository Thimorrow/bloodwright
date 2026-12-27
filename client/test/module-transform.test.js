import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { transformModule } from '../module-transform.mjs';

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
