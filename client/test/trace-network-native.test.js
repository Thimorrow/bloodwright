import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ZipArchive } from '../har-zip.js';
import { chromium } from '../index.js';
import { renderSnapshotHtml } from '../cli/trace.js';

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'blood-trace-network-'));
  const path = join(dir, 'trace.zip');
  t.after(() => rm(dir, {recursive:true, force:true}));
  const server = createServer(({url}, res) => {
    switch (url) {
      case '/start': return res.writeHead(301, {location:'/middle'}).end();
      case '/middle': return res.writeHead(302, {location:'/pixel.png'}).end();
      case '/pixel.png': return res.writeHead(200, {'content-type':'image/png'}).end(pixel);
      case '/delay': return setTimeout(() => res.end('done'), 1100);
      case '/pending': return;
      case '/worker.js': return res.writeHead(200, {'content-type':'text/javascript'}).end('self.skipWaiting()');
      default: return res.writeHead(200, {'content-type':'text/html'}).end(url === '/images' ? '<img src="/start">' : 'ok');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.tracing.start({snapshots:true});
  async function finish() {
    await context.tracing.stop({path});
    const zip = await ZipArchive.open(path);
    const lines = (await zip.read('trace.network', 1e6)).toString().trim().split('\n');
    const entries = lines.map(line => JSON.parse(line).snapshot);
    const trace = (await zip.read('trace.trace', 1e6)).toString().trim().split('\n').map(line => JSON.parse(line));
    return {zip, trace, find: url => entries.find(e => e.request.url === origin + url)};
  }
  return {page, context, origin, finish};
}

test('Chromium traces each redirect and stores the final image bytes', async t => {
  const {page, origin, finish} = await fixture(t);
  await page.goto(origin + '/images');
  const {zip, find} = await finish();
  for (const [url, status, target] of [['/start', 301, '/middle'], ['/middle', 302, '/pixel.png']]) {
    const {response} = find(url);
    assert.equal(response.status, status);
    assert.equal(response.redirectURL, origin + target);
    assert.equal(response.content._file, undefined);
  }
  assert.deepEqual(await zip.read(find('/pixel.png').response.content._file, 1024), pixel);
});

test('Chromium traces the start and duration before body collection and records navigation cancellation', async t => {
  const {page, origin, finish} = await fixture(t);
  await page.goto(origin + '/first');
  await page.evaluate(() => fetch('/delay').then(r => r.text()));
  const pending = page.waitForRequest(origin + '/pending');
  await page.evaluate(() => { fetch('/pending').catch(() => {}); });
  await pending;
  await page.goto(origin + '/second');
  const {find, trace} = await finish();
  const delayed = find('/delay');
  assert.ok(delayed.time > 1000);
  const start = delayed._monotonicTime - trace[0].monotonicTime;
  assert.ok(start >= 0 && start < 1000, 'request start in ms: ' + start);
  assert.ok(delayed._monotonicTime + 1000 < find('/pending')._monotonicTime);
  assert.equal(find('/pending').response.status, -1);
  assert.equal(find('/pending').response.content._file, undefined);
});

test('Chromium distinguishes service worker requests from page requests', async t => {
  const {page, context, origin, finish} = await fixture(t);
  await page.goto(origin + '/page');
  const created = context.waitForEvent('serviceworker');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/worker.js');
    await navigator.serviceWorker.ready;
  });
  const worker = await created;
  await worker.evaluate(() => fetch('/from-worker').then(r => r.text()));
  const {find} = await finish();
  assert.ok(find('/page').pageref);
  assert.equal(find('/page')._serviceWorkerRef, undefined);
  assert.ok(find('/from-worker')._serviceWorkerRef);
  assert.equal(find('/from-worker').pageref, undefined);
});

test('explicit continuation keeps the snapshot URL and automatic passthrough stays unmarked', async t => {
  const {page, origin, finish} = await fixture(t);
  await page.route('**/start', route => route.continue({url:origin + '/pixel.png'}));
  await page.goto(origin + '/images');
  const {zip, find} = await finish();
  assert.equal(find('/images')._wasContinued, undefined);
  const image = find('/start');
  assert.equal(image._wasContinued, true);
  assert.equal(image.response.status, 200);
  assert.deepEqual(await zip.read(image.response.content._file, 1024), pixel);
});

test('Chromium traces the loaded frame tree, CSSOM and actual click without live markup', async t => {
  const {page, origin, finish} = await fixture(t);
  await page.goto(origin + '/');
  await page.setContent(`<style>button { color: red }</style>
    <iframe srcdoc="<input value='child'><script>void 0</script>"></iframe>
    <button onclick="void 0">Click</button>`);
  await page.evaluate(() => { document.styleSheets[0].cssRules[0].style.color = 'blue'; });
  await page.locator('button').click({position:{x:4,y:5}});
  const {trace} = await finish();
  const click = trace.find(e => e.type === 'before' && e.method === 'click');
  const snapshots = trace.filter(e => e.type === 'frame-snapshot' && e.snapshot.callId === click.callId &&
    e.snapshot.phase === 'before').map(e => e.snapshot);
  const main = snapshots.find(s => s.isMainFrame);
  const child = snapshots.find(s => !s.isMainFrame);
  const history = trace.filter(e => e.type === 'frame-snapshot').map(e => e.snapshot);
  const markup = renderSnapshotHtml(history, history.indexOf(main), {callId:click.callId, phase:'before'});
  assert.ok(markup.includes('frameId=' + encodeURIComponent(child.frameId)));
  assert.match(markup, /color: blue/);
  assert.match(markup, /__playwright_target__/);
  assert.doesNotMatch(markup, /srcdoc|onclick/);
  assert.match(JSON.stringify(child.html), /__playwright_value_":"child"/);
  assert.doesNotMatch(JSON.stringify(child.html), /SCRIPT/);
  const input = trace.find(e => e.type === 'input' && e.callId === click.callId);
  assert.ok(Number.isFinite(input.point.x) && Number.isFinite(input.point.y));
});

test('Chromium records isolated child documents without loading them again', async t => {
  const {page, origin, finish} = await fixture(t);
  await page.goto(origin + '/');
  await page.setContent(`<iframe sandbox srcdoc="<button>Isolated</button>"></iframe>
    <iframe src="data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%3E%3Cpath%20d='M0%200L4%204'/%3E%3C/svg%3E"></iframe>`);
  assert.equal(await page.evaluate(() => Array.from(document.querySelectorAll('iframe')).every(f => !f.contentDocument)), true);
  const {trace} = await finish();
  const action = trace.find(e => e.type === 'before' && e.method === 'evaluateExpression');
  const docs = trace.filter(e => e.type === 'frame-snapshot' && e.snapshot.callId === action.callId &&
    e.snapshot.phase === 'before' && !e.snapshot.isMainFrame).map(e => e.snapshot);
  assert.equal(new Set(docs.map(d => d.frameId)).size, 2);
  assert.ok(docs.some(d => JSON.stringify(d.html).includes('Isolated')));
  assert.ok(docs.some(d => JSON.stringify(d.html).includes('M0 0L4 4')));
});

test('Chromium caches style baselines across snapshots while reflecting DOM and CSSOM edits', async t => {
  const {page, origin, finish} = await fixture(t);
  await page.goto(origin + '/');
  await page.setContent(`<script>
      const NativeCSSStyleSheet = window.CSSStyleSheet;
      window.__nativeSheet = new NativeCSSStyleSheet();
      window.__nativeSheet.replaceSync(':host { color: teal }');
      window.__replaceSyncCount = 0;
      window.CSSStyleSheet = class extends NativeCSSStyleSheet {
        replaceSync(text) {
          window.__replaceSyncCount += 1;
          return super.replaceSync(text);
        }
      };
    </script>
    <style id="s">/* keep */ .box { color: red }</style>
    <div id="h1"></div><div id="h2"></div>
    <button class="box">Click</button>`);
  await page.locator('button').click();
  await page.locator('button').click();
  await page.locator('button').click();
  const countAfterClicks = await page.evaluate(() => window.__replaceSyncCount);
  assert.equal(countAfterClicks, 1);

  await page.evaluate(() => {
    const style = document.getElementById('s');
    style.sheet.insertRule('.added { display: block }', 1);
  });
  await page.evaluate(() => {
    const style = document.getElementById('s');
    style.sheet.cssRules[0].style.color = 'blue';
  });
  await page.evaluate(() => {
    const style = document.getElementById('s');
    style.sheet.cssRules[0].selectorText = '.renamed';
  });
  await page.evaluate(() => {
    const style = document.getElementById('s');
    style.sheet.deleteRule(1);
  });
  await page.evaluate(() => {
    const style = document.getElementById('s');
    style.sheet.cssRules[0].selectorText = '.box';
    style.sheet.cssRules[0].style.color = 'red';
  });
  const countAfterCssom = await page.evaluate(() => window.__replaceSyncCount);
  assert.equal(countAfterCssom, 1);

  await page.evaluate(() => {
    document.getElementById('s').textContent = '/* updated */ .box { color: green }';
  });
  await page.locator('button').click();
  await page.evaluate(() => {
    for (const id of ['h1', 'h2']) {
      const root = document.getElementById(id).attachShadow({mode:'open'});
      root.adoptedStyleSheets = [window.__nativeSheet];
    }
    window.__nativeSheet.replaceSync(':host { color: navy }');
  });
  const countAfterTextEdit = await page.evaluate(() => window.__replaceSyncCount);
  assert.equal(countAfterTextEdit, 2);

  const leaked = await page.evaluate(() => [
    ...Object.getOwnPropertyNames(window),
    ...Object.getOwnPropertySymbols(window).map(String),
  ].filter(name => /snapshot|style_cache|blood_dom/i.test(name)));
  assert.deepEqual(leaked, []);

  const {trace} = await finish();
  const history = trace.filter(e => e.type === 'frame-snapshot').map(e => e.snapshot);
  const afterHtml = callId => {
    const snap = history.find(s => s.callId === callId && s.phase === 'after' && s.isMainFrame);
    assert.ok(snap, 'missing after snapshot for ' + callId);
    return renderSnapshotHtml(history, history.indexOf(snap), {callId, phase:'after'});
  };
  const evals = trace.filter(e => e.type === 'before' && e.method === 'evaluateExpression');
  const clicks = trace.filter(e => e.type === 'before' && e.method === 'click');

  // Unmodified clicks preserve original style text including comment.
  assert.match(afterHtml(clicks[0].callId), /\/\* keep \*\/ \.box \{ color: red \}/);
  // evals[0] read countAfterClicks.
  assert.match(afterHtml(evals[1].callId), /\.added \{ display: block; \}/);
  assert.match(afterHtml(evals[2].callId), /color: blue/);
  assert.match(afterHtml(evals[3].callId), /\.renamed \{ color: blue; \}/);
  assert.doesNotMatch(afterHtml(evals[4].callId), /\.added \{ display: block; \}/);
  // Reverting CSSOM back to original matches baseline and restores comment.
  assert.match(afterHtml(evals[5].callId), /\/\* keep \*\/ \.box \{ color: red \}/);
  // evals[6] read countAfterCssom; evals[7] updated textContent.
  assert.match(afterHtml(evals[7].callId), /\/\* updated \*\/ \.box \{ color: green \}/);
  assert.match(afterHtml(clicks[3].callId), /\/\* updated \*\/ \.box \{ color: green \}/);
  // evals[8] attached shared adoptedStyleSheet and replaced its rule.
  const adoptedMarkup = afterHtml(evals[8].callId);
  assert.equal((adoptedMarkup.match(/color: navy/g) || []).length, 2);
});

test('Chromium traces screenshots via async screencast and interns large stylesheets without leaking placeholders', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blood-trace-intern-'));
  const path = join(dir, 'trace.zip');
  t.after(() => rm(dir, {recursive:true, force:true}));
  const server = createServer((req, res) => {
    res.writeHead(200, {'content-type':'text/html'}).end('<!doctype html><html><head></head><body>ok</body></html>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({viewport:{width:960, height:640}});
  const page = await context.newPage();
  await context.tracing.start({screenshots:true, snapshots:true});
  await page.goto(origin + '/');

  const pad = Array.from({length: 12}, (_, i) => `.pad-${i} { margin: ${i}px; padding: ${i}px; }`).join('\n');
  const style0 = `/* block 0 */\n.target { color: red }\n${pad}`;
  const style1 = `/* block 1 */\n.other { color: purple }\n${pad}`;
  assert.ok(style0.length >= 256 && style1.length >= 256);

  await page.setContent(`<!doctype html><html><head>
    <style id="s0">${style0}</style>
    <style id="s1">${style1}</style>
  </head><body>
    <div id="host"></div>
    <button class="target" onclick="this.dataset.n = String((Number(this.dataset.n) || 0) + 1)">Click</button>
  </body></html>`);
  await page.locator('button').click();
  await page.locator('button').click();
  await page.evaluate(() => { document.getElementById('s0').sheet.insertRule('.added { display: block }', 1); });
  await page.evaluate(() => { document.getElementById('s0').sheet.cssRules[0].style.color = 'blue'; });
  await page.evaluate(() => { document.getElementById('s0').sheet.cssRules[0].selectorText = '.renamed'; });
  await page.evaluate(() => { document.getElementById('s0').sheet.deleteRule(1); });
  await page.evaluate(css => { document.getElementById('s0').textContent = css; }, `/* edited 0 */\n.target { color: green }\n${pad}`);
  await page.evaluate(css => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    const root = document.getElementById('host').attachShadow({mode:'open'});
    root.adoptedStyleSheets = [sheet];
    window.__largeAdopted = sheet;
  }, `/* adopted */\n:host { color: orange }\n${pad}`);
  await page.evaluate(css => { window.__largeAdopted.replaceSync(css); }, `/* adopted-2 */\n:host { color: teal }\n${pad}`);
  await page.locator('button').click();

  await context.tracing.stop({path});
  const zip = await ZipArchive.open(path);
  const rawTrace = (await zip.read('trace.trace', 8 * 1024 * 1024)).toString();
  assert.doesNotMatch(rawTrace, /__BW_SREF_/);
  assert.doesNotMatch(rawTrace, /"styleDefs"/);

  const trace = rawTrace.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(trace.filter(e => e.type === 'screenshot').length, 0);
  const frames = trace.filter(e => e.type === 'screencast-frame');
  assert.ok(frames.length >= 1, 'expected at least one screencast frame');
  for (const frame of frames) {
    assert.equal(frame.width, 960);
    assert.equal(frame.height, 640);
    const data = await zip.read(frame.file, 2 * 1024 * 1024);
    assert.ok(data.length > 0);
  }

  const history = trace.filter(e => e.type === 'frame-snapshot').map(e => e.snapshot);
  const afterHtml = callId => {
    const snap = history.find(s => s.callId === callId && s.phase === 'after' && s.isMainFrame);
    assert.ok(snap, 'missing after snapshot for ' + callId);
    return renderSnapshotHtml(history, history.indexOf(snap), {callId, phase:'after'});
  };
  const clicks = trace.filter(e => e.type === 'before' && e.method === 'click');
  const evals = trace.filter(e => e.type === 'before' && e.method === 'evaluateExpression');

  // Unmodified clicks preserve original comments in both large style blocks.
  const firstClickHtml = afterHtml(clicks[0].callId);
  assert.match(firstClickHtml, /\/\* block 0 \*\//);
  assert.match(firstClickHtml, /\/\* block 1 \*\//);
  assert.match(firstClickHtml, /\.target \{ color: red \}/);
  // Every CSSOM mutation and textContent edit is reflected in order.
  assert.match(afterHtml(evals[0].callId), /\.added \{ display: block; \}/);
  assert.match(afterHtml(evals[1].callId), /color: blue/);
  assert.match(afterHtml(evals[2].callId), /\.renamed \{ color: blue; \}/);
  assert.doesNotMatch(afterHtml(evals[3].callId), /\.added \{ display: block; \}/);
  assert.match(afterHtml(evals[4].callId), /\/\* edited 0 \*\//);
  assert.match(afterHtml(evals[4].callId), /\.target \{ color: green \}/);
  assert.match(afterHtml(evals[5].callId), /color: orange/);
  assert.match(afterHtml(evals[6].callId), /color: teal/);
  const lastClickHtml = afterHtml(clicks[2].callId);
  assert.match(lastClickHtml, /\/\* edited 0 \*\//);
  assert.match(lastClickHtml, /\/\* block 1 \*\//);
  assert.match(lastClickHtml, /color: teal/);
});

test('Chromium tracing with screenshots captures a fallback frame on a static page', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blood-trace-static-'));
  const path = join(dir, 'trace.zip');
  t.after(() => rm(dir, {recursive:true, force:true}));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.tracing.start({screenshots:true, snapshots:false});
  await page.setContent('<h1>Static</h1>');
  await context.tracing.stop({path});
  const zip = await ZipArchive.open(path);
  const trace = (await zip.read('trace.trace', 2 * 1024 * 1024)).toString().trim().split('\n').map(line => JSON.parse(line));
  const frames = trace.filter(e => e.type === 'screencast-frame');
  assert.ok(frames.length >= 1, 'expected fallback screencast frame on static page');
  const bytes = await zip.read(frames[0].file, 2 * 1024 * 1024);
  assert.ok(bytes.length > 0);
});

test('Chromium tracing coexists with CSS coverage in both start and stop orders', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blood-trace-css-cov-'));
  const pathA = join(dir, 'trace-a.zip');
  const pathB = join(dir, 'trace-b.zip');
  t.after(() => rm(dir, {recursive:true, force:true}));
  const server = createServer(({url}, res) => {
    if (url === '/cov.css') {
      return res.writeHead(200, {'content-type':'text/css'}).end('p { color: red }\n.unused { color: blue }');
    }
    return res.writeHead(200, {'content-type':'text/html'}).end(
      '<link rel="stylesheet" href="/cov.css"><style id="inline">.item { color: red }</style><p class="item">hi</p>'
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();

  // Order A: tracing starts first, coverage starts and stops while tracing stays active.
  await context.tracing.start({snapshots:true});
  await page.coverage.startCSSCoverage();
  await page.goto(origin + '/a');
  const covA = await page.coverage.stopCSSCoverage();
  assert.deepEqual(
    covA.map(entry => [new URL(entry.url).pathname, entry.ranges.map(r => entry.text.slice(r.start, r.end))]).sort(([a], [b]) => a.localeCompare(b)),
    [['/a', ['.item { color: red }']], ['/cov.css', ['p { color: red }']]],
  );
  // CSS invalidation must remain active for tracing after coverage stops.
  await page.evaluate(() => { document.getElementById('inline').sheet.cssRules[0].style.color = 'navy'; });
  await context.tracing.stop({path:pathA});
  const zipA = await ZipArchive.open(pathA);
  const traceA = (await zipA.read('trace.trace', 2 * 1024 * 1024)).toString().trim().split('\n').map(line => JSON.parse(line));
  const evalA = traceA.find(e => e.type === 'before' && e.method === 'evaluateExpression');
  const historyA = traceA.filter(e => e.type === 'frame-snapshot').map(e => e.snapshot);
  const snapA = historyA.find(s => s.callId === evalA.callId && s.phase === 'after' && s.isMainFrame);
  assert.match(renderSnapshotHtml(historyA, historyA.indexOf(snapA), {callId:evalA.callId, phase:'after'}), /color: navy/);

  // Order B: coverage starts first, tracing starts and stops while coverage stays active.
  await page.coverage.startCSSCoverage();
  await context.tracing.start({snapshots:true});
  await page.goto(origin + '/b');
  await context.tracing.stop({path:pathB});
  const covB = await page.coverage.stopCSSCoverage();
  assert.deepEqual(
    covB.map(entry => [new URL(entry.url).pathname, entry.ranges.map(r => entry.text.slice(r.start, r.end))]).sort(([a], [b]) => a.localeCompare(b)),
    [['/b', ['.item { color: red }']], ['/cov.css', ['p { color: red }']]],
  );
});
