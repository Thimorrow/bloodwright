import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ZipArchive, ZipWriter } from '../client/har-zip.js';
import { interactiveProcess } from './reference-live.mjs';
import { cliCommand, runInlineTest } from './reference-inline.mjs';

for (const merge of [false, true]) {
  test('HTML embeds the worker id, attachments and retry history, merge=' + merge, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'blood-html-check-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const result = await runInlineTest({outputPath:() => dir}, {
      'a.spec.ts':`
        import {test, expect} from '@playwright/test';
        test('retry', async ({}, info) => {
          await info.attach('identity', {body:info.testId});
          expect(info.retry).toBe(1);
        });
      `,
    }, {reporter:'html', retries:1}, {PLAYWRIGHT_HTML_DO_NOT_INLINE_ASSETS:'1'}, {}, merge);
    assert.equal(result.exitCode, 0, result.output);
    const html = readFileSync(join(dir, 'playwright-report/index.html'), 'utf8');
    assert.match(html, /src="\.\/report.js"/);
    const archive = new ZipArchive(Buffer.from(html.match(/base64,([^<]+)<\/template>/)[1], 'base64'));
    const read = async name => JSON.parse(await archive.read(name, 1 << 20));
    const summary = await read('report.json');
    assert.equal(summary.stats.flaky, 1);
    const [entry] = (await read(summary.files[0].fileId + '.json')).tests;
    assert.deepEqual(entry.results.map(r => r.status), ['failed','passed']);
    for (const attempt of entry.results)
      assert.equal(attempt.attachments.find(a => a.name === 'identity').body, entry.testId);
  });
}

test('HTML output rejects symlinked viewer files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-html-check-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  symlinkSync(join(dir, 'other'), join(dir, 'index.html'));
  await assert.rejects(runInlineTest({outputPath:() => dir}, {
    'a.spec.ts':"import {test} from '@playwright/test'; test('pass', () => {});",
  }, {reporter:'html'}, {PLAYWRIGHT_HTML_OUTPUT_DIR:'.'}), /Inline symlink/);
});

test('show-report serves only archive entries and requires a root index', {timeout:10000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-show-check-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const zip = new ZipWriter();
  const file = join(dir, 'report.zip');
  const start = () => {
    writeFileSync(file, Buffer.concat([...zip.output()]));
    return interactiveProcess(cliCommand[1], ['show-report', file], {cwd:dir, env:{}});
  };
  await zip.add('nested/index.html', Buffer.from('nested'));
  const invalid = start();
  assert.equal((await invalid.exited).exitCode, 1);
  assert.match(invalid.output, /top level/);
  await zip.add('index.html', Buffer.from('root'));
  const server = start();
  try {
    await server.waitForOutput('Serving HTML report at ');
    const url = server.output.trim().split(' ').at(-1);
    assert.equal(await (await fetch(url)).text(), 'root');
    assert.equal(await (await fetch(url + '/nested/index.html')).text(), 'nested');
    assert.equal((await fetch(url + '/report.zip')).status, 404);
  } finally { await server.dispose(); }
});

for (const merge of [false, true]) {
  test('HTML groups imported declarations by spec but links to each module in execution order, merge=' + merge, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'blood-html-order-'));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const result = await runInlineTest({outputPath:() => dir}, {
      'sample.spec.ts':"import './long'; import './short';",
      'long.ts':"import {test} from '@playwright/test';\n\ntest('alpha', () => {});",
      'short.ts':"import {test} from '@playwright/test';\ntest('beta', () => {});",
    }, {reporter:'html'}, {}, {}, merge);
    assert.equal(result.exitCode, 0, result.output);
    const html = readFileSync(join(dir, 'playwright-report/index.html'), 'utf8');
    const archive = new ZipArchive(Buffer.from(html.match(/base64,([^<]+)<\/template>/)[1], 'base64'));
    const read = async name => JSON.parse(await archive.read(name, 1 << 20));
    const {files} = await read('report.json');
    assert.deepEqual(files.map(f => f.fileName), ['sample.spec.ts']);
    const {tests} = await read(files[0].fileId + '.json');
    assert.deepEqual(tests.map(({title, location}) => [title, location.file, location.line]),
      [['alpha', 'long.ts', 3], ['beta', 'short.ts', 2]]);
  });
}
