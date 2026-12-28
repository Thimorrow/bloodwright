import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ZipArchive } from '../har-zip.js';
import { chromium } from '../index.js';
import { expect } from '../test.js';
function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(),'blood-viewer-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('native trace preserves page lifecycle, user console, assertion and wait boundaries',
  {skip:!process.env.CHROMIUM,timeout:30000}, async t => {
    const dir = workspace(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    await context.tracing.start({sources:true});
    const page = await context.newPage();
    await page.setContent('<title>local</title><script>console.debug("__blood_content_user")</script>');
    await context.tracing.group('verify');
    await expect(page).toHaveTitle('local');
    await page.waitForTimeout(5);
    await context.tracing.groupEnd();
    await page.close();
    const path = join(dir,'trace.zip');
    await context.tracing.stop({path});
    const zip = await ZipArchive.open(path);
    const events = (await zip.read('trace.trace',1 << 20)).toString().trim().split('\n').map(line => JSON.parse(line));
    const actions = events.filter(e => e.type === 'before');
    assert.equal(actions[0].method,'newPage');
    assert.equal(actions.at(-1).method,'close');
    assert.equal(actions.find(e => e.method === 'expect').params.expression,'toHaveTitle');
    assert.equal(actions.find(e => e.title === 'verify').stack[0].file,import.meta.filename);
    const wait = actions.find(e => e.method === 'waitForTimeout');
    assert.ok(events.some(e => e.type === 'after' && e.callId === wait.callId));
    assert.deepEqual(events.filter(e => e.type === 'console').map(e => e.text),['__blood_content_user']);
  });

test('completed evaluations snapshot form state and shadow styles without password values',
  {skip:!process.env.CHROMIUM,timeout:30000}, async t => {
    const dir = workspace(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const page = await context.newPage();
    await context.tracing.start({snapshots:true});
    await page.setContent('<input type=password><input type=checkbox><div></div>');
    await page.evaluate(async () => {
      await new Promise(done => setTimeout(done, 20));
      document.querySelector('[type=password]').value = 'synthetic-password';
      document.querySelector('[type=checkbox]').checked = true;
      const root = document.querySelector('div').attachShadow({mode:'open'});
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(':host { color: red }');
      root.adoptedStyleSheets = [sheet];
    });
    const path = join(dir, 'trace.zip');
    await context.tracing.stop({path});
    const zip = await ZipArchive.open(path);
    const events = (await zip.read('trace.trace', 1 << 20)).toString().trim().split('\n').map(JSON.parse);
    const evaluation = events.find(e => e.type === 'before' && e.method === 'evaluateExpression');
    const snapshot = events.find(e => e.snapshot?.callId === evaluation.callId && e.snapshot.phase === 'after');
    const html = JSON.stringify(snapshot.snapshot.html);
    assert.match(html, /__playwright_checked_":"true"/);
    assert.match(html, /__playwright_shadow_root_/);
    assert.match(html, /__playwright_style_sheet_/);
    assert.doesNotMatch(html, /synthetic-password/);
  });
