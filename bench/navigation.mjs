// Run one trusted client build per process. Browser startup and warm sequential
// actions have different costs. Verify every response outside the timed span.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const {values} = parseArgs({options:{
  browser:{type:'string', default:'chromium'},
  samples:{type:'string', default:'15'},
  root:{type:'string'},
  upstream:{type:'boolean'},
  events:{type:'boolean'},
}});
const engine = values.browser;
const samples = Number(values.samples);
const warmup = 4;
const observers = 20;
if (!['chromium','firefox','webkit'].includes(engine)) throw Error('Expected chromium, firefox or webkit');
if (!Number.isSafeInteger(samples) || samples < 1 || samples > 50) throw Error('Expected 1 to 50 samples');
if (values.root && values.upstream) throw Error('Choose a Blood source directory or the upstream client');
const root = resolve(values.root ?? '.');
const api = values.upstream ? await import('./node_modules/playwright-core/index.mjs') :
  await import(pathToFileURL(resolve(root, 'client/index.js')));
const executablePath = process.env[engine.toUpperCase()];
if (!executablePath) throw Error('Set the browser executable or source tools/engines.sh from the repository root');
const options = values.upstream ? {executablePath, ...(engine === 'chromium' && {chromiumSandbox:true})} :
  {executablePath, driverPath:resolve(root,'form-test')};
const requests = 32;
let gate;
const server = createServer((req,res) => {
  const path = req.url.split('?')[0];
  if (path === '/gate' && gate) return gate.resolve(res);
  if (path === '/redirect') {
    res.writeHead(302, {location:req.url.replace('/redirect?', '/plain?')}).end();
    return;
  }
  res.writeHead(200, {'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
  res.end('<!doctype html><title>' + path + '</title>' +
    (path === '/frame' ? '<iframe src="/child"></iframe>' : '<main>ready</main>'));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const report = {client:values.upstream ? 'playwright' : 'blood', engine, node:process.version, samples, warmup, observers, cases:{}};
// Release the page's own fetches only after evaluate() has returned. No
// other page calls may drain the browser pipe while timing the listeners.
async function requestEvents(page, round) {
  gate = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const prefix = origin + '/item/' + round + '/';
  const records = new Map();
  const onRequest = request => {
    if (!request.url().startsWith(prefix)) return;
    if (records.has(request)) return finished.reject(Error('Duplicate request event'));
    records.set(request, ['request']);
  };
  const onResponse = response => records.get(response.request())?.push('response');
  const onFinished = request => {
    const row = records.get(request);
    if (!row) return;
    row.push('finished');
    if (++received === requests) finished.resolve();
  };
  const onFailure = request => {
    if (records.has(request)) finished.reject(Error('Browser request failed'));
  };
  let received = 0, timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Network listeners timed out')), 10000);
  });
  const listeners = {request:onRequest, response:onResponse, requestfinished:onFinished, requestfailed:onFailure};
  for (const [type, fn] of Object.entries(listeners)) page.on(type, fn);
  try {
    await Promise.race([deadline, page.evaluate(({round, requests}) => {
      void fetch('/gate?round=' + round).then(() => Promise.all(Array.from({length:requests}, (_, i) =>
        fetch('/item/' + round + '/' + i).then(r => r.text()))));
    }, {round, requests})]);
    const release = await Promise.race([deadline, gate.promise]);
    const start = performance.now();
    release.end('go');
    await Promise.race([deadline, finished.promise]);
    const elapsed = performance.now() - start;
    assert.equal(records.size, requests);
    const urls = new Set();
    for (const [request, events] of records) {
      urls.add(request.url());
      assert.deepEqual(events, ['request','response','finished']);
    }
    for (let i = 0; i < requests; ++i) assert.ok(urls.has(prefix + i));
    return elapsed;
  } finally {
    clearTimeout(timer);
    gate = undefined;
    for (const [type, fn] of Object.entries(listeners)) page.off(type, fn);
  }
}

let browser;
let expired = false;
const limit = setTimeout(() => {
  expired = true;
  void browser?.close().catch(() => {});
}, 180000);
try {
  const opening = performance.now();
  browser = await api[engine].launch(options);
  const page = await browser.newPage();
  report.openMs = performance.now() - opening;
  report.version = browser.version();
  page.setDefaultNavigationTimeout(10000);
  if (values.events) {
    delete report.observers;
    report.requestsPerRound = requests;
    await page.goto(origin + '/start');
  }
  for (const kind of values.events ? ['requestEvents'] : ['goto','redirect','frame','setContent','waitForNavigation']) {
    const times = [];
    for (let i = -warmup; i < samples; i++) {
      if (expired) throw Error('Navigation benchmark exceeded 180 seconds');
      if (kind === 'requestEvents') {
        const elapsed = await requestEvents(page, i);
        if (i >= 0) times.push(elapsed);
        continue;
      }
      const path = kind === 'frame' || kind === 'redirect' ? kind : 'plain';
      const url = origin + '/' + path + '?sample=' + i;
      const title = kind === 'setContent' ? 'sample ' + i : kind === 'frame' ? '/frame' : '/plain';
      const html = '<!doctype html><title>' + title + '</title><main>ready</main>';
      const start = performance.now();
      let responses;
      if (kind === 'setContent') {
        await page.setContent(html);
      } else if (kind === 'waitForNavigation') {
        const waits = Array.from({length:observers}, () => page.waitForNavigation());
        responses = await Promise.all([...waits, page.goto(url)]);
      } else {
        responses = [await page.goto(url)];
      }
      const elapsed = performance.now() - start;
      if (responses) {
        const finalURL = url.replace('/redirect?', '/plain?');
        assert.equal(responses.length, kind === 'waitForNavigation' ? observers + 1 : 1);
        for (const response of responses) {
          assert.equal(response, responses.at(-1), 'observers must resolve to the navigation response');
          assert.equal(response.status(), 200);
          assert.equal(response.url(), finalURL);
          assert.equal(response.frame(), page.mainFrame());
        }
        assert.equal(page.url(), finalURL);
      }
      assert.equal(await page.title(), title);
      assert.equal(page.frames().length, kind === 'frame' ? 2 : 1);
      if (kind === 'frame') assert.equal(page.frames()[1].url(), origin + '/child');
      if (i >= 0) times.push(elapsed);
    }
    const sorted = [...times].sort((a,b) => a - b);
    const median = (sorted[(samples - 1) >> 1] + sorted[samples >> 1]) / 2;
    report.cases[kind] = {medianMs:median, p95Ms:sorted[Math.ceil(samples * 0.95) - 1], timesMs:times};
  }
} finally {
  clearTimeout(limit);
  try { await browser?.close(); }
  finally { server.closeAllConnections(); server.close(); }
}
if (expired) throw Error('Navigation benchmark exceeded 180 seconds');
console.log(JSON.stringify(report));
