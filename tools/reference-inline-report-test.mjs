// Reporter, error formatting and artifact behaviour of the inline adapter.
// Browser-free: trace merging uses synthetic archives.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ZipArchive, ZipWriter } from '../client/har-zip.js';
import { mergeTraces } from './reference-artifacts.mjs';
import { runInlineTest } from './reference-inline.mjs';

async function inDirectory(body) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-report-'));
  try { return await body(dir); }
  finally { rmSync(dir, {recursive:true, force:true}); }
}

const run = (files, params, env, options) => inDirectory(async dir => {
  const result = await runInlineTest({outputPath:() => dir}, files, params, env, options);
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : undefined;
  return {...result, read:Object.fromEntries(['test-results/.last-run.json', 'test-results/a-fails/error-context.md',
    'coverage-report/coverage-final.json'].map(name => [name, read(name)]))};
});

const preamble = "import { test, expect } from '@playwright/test';\n";

test('a failure leaves its error context and the run summary', async () => {
  const result = await run({'a.spec.ts':preamble + "test('fails', () => expect(1).toBe(2));"}, {reporter:'list'});
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.read['test-results/a-fails/error-context.md'], /- Location: a\.spec\.ts:2:\d+/);
  assert.equal(JSON.parse(result.read['test-results/.last-run.json']).status, 'failed');
  assert.match(result.output, /\n    > 2 \| test\('fails'.*\n        \| +\^/);
});

test('import errors name the failing project file', async () => {
  const result = await run({
    'package.json':'{ "type": "module" }',
    'a.spec.ts':preamble + "import { foo } from './b.ts';\ntest('dummy', () => expect(foo).toBe(1));",
    'b.ts':"type Foo = number;\nconst fs = require('fs');\nexport const foo: Foo = 1;",
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /require is not defined in ES module scope/);
  assert.match(result.output, /   at b\.ts:2\n/);
  assert.match(result.output, /> 2 \| const fs = require\('fs'\);\n    \|            \^/);
});

test('--reporter selects the reporter and the coverage reporter warns without data', async () => {
  const files = {'a.spec.ts':preamble + "test('passes', () => {});",
    'playwright.config.ts':"export default { reporter: [['coverage', { outputDir: 'coverage-report' }]] };"};
  const configured = await run(files);
  assert.match(configured.output, /No code coverage was collected/);
  assert.equal(configured.read['coverage-report/coverage-final.json'], undefined);
  for (const additionalArgs of [['--reporter', 'dot'], ['--reporter=dot']]) {
    const replaced = await run(files, {}, {}, {additionalArgs});
    assert.match(replaced.output, /·/);
    assert.doesNotMatch(replaced.output, /coverage/);
  }
});

test('the traces of several contexts become one trace.zip', () => inDirectory(async dir => {
  const attachments = [];
  for (const file of ['trace.zip', 'trace-2.zip']) {
    const writer = new ZipWriter();
    await writer.add('trace.trace', Buffer.from(file));
    await writer.add('resources/shared', Buffer.from('same'));
    writeFileSync(join(dir, file), Buffer.concat([...writer.output()]));
    attachments.push({name:'trace', contentType:'application/zip', path:join(dir, file)});
  }
  attachments.push({name:'note', contentType:'text/plain'});
  const attempt = {attachments, steps:[{attachmentIndices:[1, 2]}]};
  await mergeTraces(attempt, path => path);
  assert.deepEqual(attempt.attachments.map(item => item.name), ['trace', 'note']);
  assert.deepEqual(attempt.steps[0].attachmentIndices, [0, 1]);
  assert.equal(existsSync(join(dir, 'trace-2.zip')), false);
  const zip = await ZipArchive.open(join(dir, 'trace.zip'));
  assert.deepEqual(zip.names().sort(), ['0-trace.trace', '1-trace.trace', 'resources/shared']);
}));

test('JSON keeps the original error and includes source context in formatted diagnostics', () => inDirectory(async dir => {
  const result = await runInlineTest({outputPath:() => dir}, {
    'playwright.config.ts':"export default { tag: '@global' };",
    'a.spec.ts':preamble + `test('fails @local', async () => {
      await test.step('verify value', () => {
        expect(1).toBe(2);
      });
    });`,
  });
  assert.equal(result.exitCode, 1);
  const spec = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')).suites[0].specs[0];
  assert.deepEqual(spec.tags, ['global', 'local']);
  const attempt = spec.tests[0].results[0];
  assert.doesNotMatch(attempt.error.message, /verify value/);
  assert.match(attempt.errors[0].message, /verify value/);
  assert.match(attempt.errors[0].message, /expect\(1\).toBe\(2\)/);
}));
