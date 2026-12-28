import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '../client/index.js';
import { serveTrace } from './reference-viewer.mjs';

test('viewer binds to loopback and never routes request paths to disk', async t => {
  await assert.rejects(serveTrace({host:'0.0.0.0'}), /loopback/);
  const a = await serveTrace({});
  t.after(() => a.server.close());
  const b = await serveTrace({port:a.server.address().port});
  t.after(() => b.server.close());
  assert.notEqual(a.server.address().port,b.server.address().port);
  assert.equal((await fetch(new URL('/unknown',a.url))).status,404);
  assert.equal((await fetch(a.url+'?file=unknown')).status,404);
  assert.equal((await fetch(a.url)).status,200);
});

test('record real actions, finish in a context close listener and open the archive', {
  timeout:20000, skip:!process.env.CHROMIUM,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'bw-viewer-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,'trace.zip');
  const browser = await chromium.launch();
  t.after(()=>browser.close());
  const context = await browser.newContext();
  await context.tracing.start({snapshots:true});
  const page = await context.newPage();
  await page.setContent('<button>Save</button>');
  await page.locator('button').click();
  let called = 0;
  const listener = {async runBeforeCloseBrowserContext(current) {
    if (current !== context) return;
    called++;
    await page.close();
    await context.tracing.stop({path:file});
  }};
  chromium._instrumentation.addListener(listener);
  try { await Promise.all([context.close(),context.close()]); }
  finally { chromium._instrumentation.removeListener(listener); }
  assert.equal(called,1);
  const {server,url} = await serveTrace({file});
  t.after(()=>server.close());
  const viewer = await browser.newPage();
  await viewer.goto(url);
  assert.equal(await viewer.title(),'Playwright Trace Viewer');
  assert.equal(await viewer.getByTestId('workbench-run-status').textContent(),'Trace Viewer');
  const labels = await viewer.locator('.action-title').allTextContents();
  assert.match(labels.join('\n'),/Create page[\s\S]*click[\s\S]*Close page/i);
  await viewer.getByRole('tab',{name:'Console'}).click();
  assert.equal(await viewer.getByRole('tab',{name:'Console'}).getAttribute('aria-selected'),'true');
});
