import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Use the same private session diagnostics as the upstream inspector fixtures.
process.env.BLOOD_UPSTREAM_REFERENCE = '1';
process.env.BLOOD_UPSTREAM_URL = 'http://127.0.0.1';
const { chromium } = await import('../index.js');
const native = {skip:!process.env.CHROMIUM, timeout:15000};

test('closing a registering worker detaches its CDP sessions and leaves other contexts usable', native, async t => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/sw.js' ? 'text/javascript' : 'text/html');
    res.end(req.url === '/sw.js' ? 'self.version = 1' : '<script>navigator.serviceWorker.register("/sw.js")</script>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const other = await browser.newPage();
  const context = await browser.newContext();
  const page = await context.newPage();
  const sessions = browser._connection._sessions;
  const existing = new Set(sessions.keys());
  const [worker] = await Promise.all([
    context.waitForEvent('serviceworker'),
    page.goto('http://127.0.0.1:' + server.address().port),
  ]);
  assert.equal(sessions.get(worker._id)?.kind, 'service_worker');
  const ids = [...sessions].filter(([id, target]) => !existing.has(id) && target.kind === 'service_worker').map(([id]) => id);
  await context.close();
  for (const id of ids) assert.equal(sessions.has(id), false, 'worker session still attached ' + id);
  assert.equal(sessions.has(other._id), true);
  assert.equal(await other.evaluate(() => 42), 42);
});

test('a second CDP session answers an open prompt and receives the browser reply', native, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const client = await page.context().newCDPSession(page);
  await client.send('Page.enable');
  const opened = page.waitForEvent('dialog');
  const closed = page.waitForEvent('dialogclosed');
  const answer = page.evaluate(() => prompt('value'));
  const dialog = await opened;
  assert.deepEqual(await client.send('Page.handleJavaScriptDialog', {accept:true, promptText:'hello'}), {});
  assert.equal(await closed, dialog);
  assert.equal(await answer, 'hello');
  await assert.rejects(dialog.dismiss(), /already handled/);
});

test('background pages and restricted WebUI navigation preserve the active page', native, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  await assert.rejects(context.newPage({background:1}), /boolean/);
  const first = await context.newPage();
  const second = await context.newPage({background:true});
  await assert.rejects(second.goto('view-source:chrome:///SETTINGS/help'), /Cannot navigate/);
  assert.equal(await first.evaluate(() => document.hasFocus()), true);
  if (!process.env.CHROMIUM.includes('headless-shell')) {
    for (const page of [first, second])
      await page.delegate._mainFrameSession._client.send('Emulation.setFocusEmulationEnabled', {enabled:false});
    assert.equal(await second.evaluate(() => document.visibilityState), 'hidden');
    await second.bringToFront();
    assert.equal(await first.evaluate(() => document.visibilityState), 'hidden');
  }
});

test('a named Chromium profile accepts spaces in its user agent and reports real profile conflicts', native, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'blood-chromium-profile-'));
  t.after(() => rm(profile, {recursive:true, force:true, maxRetries:5}));
  await assert.rejects(chromium.launch({args:['--user-agent=bad\r\nheader']}), /Unsupported browser argument/);
  const context = await chromium.launchPersistentContext(profile, {args:['--user-agent=Synthetic Agent']});
  try {
    assert.equal(await context.pages()[0].evaluate(() => navigator.userAgent), 'Synthetic Agent');
    if (!process.env.CHROMIUM.includes('headless-shell'))
      await assert.rejects(chromium.launchPersistentContext(profile), /profile is already in use/);
  } finally { await context.close(); }
  const reopened = await chromium.launchPersistentContext(profile);
  await reopened.close();
});
