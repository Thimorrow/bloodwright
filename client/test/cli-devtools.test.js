import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '../index.js';
import { tools } from '../cli/tools.js';

const main = fileURLToPath(new URL('../cli/main.js', import.meta.url));
const ffmpeg = fileURLToPath(new URL(
  process.platform === 'darwin'
    ? '../../.reference/browsers/ffmpeg-1013/ffmpeg-mac'
    : '../../.reference/browsers/ffmpeg-1013/ffmpeg-linux',
  import.meta.url,
));

async function makeWorkspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pwb-devtools-'));
  await mkdir(join(dir, '.playwright'));
  const baseEnv = {
    ...process.env,
    PWTEST_DAEMON_SESSION_DIR: join(dir, 'daemon'),
    PWTEST_CLI_GLOBAL_CONFIG: dir,
  };
  delete baseEnv.PWTEST_SOCKETS_DIR;
  const cli = (args, extraEnv) => new Promise(done => execFile(
    process.execPath,
    [main, ...args],
    { cwd: dir, env: extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv, timeout: 30000 },
    (error, stdout, stderr) => done({ code: error ? error.code : 0, stdout, stderr }),
  ));
  t.after(async () => {
    await cli(['close']);
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, cli };
}

test('CLI highlight, recording, video, and service worker devtools', async t => {
  const server = createServer((req, res) => {
    if (req.url === '/sw/sw.html') {
      res.setHeader('content-type', 'text/html');
      res.end([
        '<script>',
        "console.log('page loaded');",
        "const controlled = navigator.serviceWorker.controller ? Promise.resolve() : new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r));",
        "navigator.serviceWorker.register('sw.js');",
        'async function fetchData() {',
        '  await controlled;',
        "  return (await fetch('data.json')).text();",
        '}',
        '</script>',
        '<button>Submit</button><a href="#">Go</a>',
      ].join('\n'));
      return;
    }
    if (req.url === '/sw/sw.js') {
      res.setHeader('content-type', 'application/javascript');
      res.end([
        "self.addEventListener('install', () => {",
        "  console.log('service worker installed');",
        '  self.skipWaiting();',
        '});',
        "self.addEventListener('activate', e => e.waitUntil(clients.claim()));",
        "self.addEventListener('fetch', e => {",
        "  if (!e.request.url.endsWith('/data.json')) return;",
        "  console.log('service worker fetch data.json');",
        "  e.respondWith(fetch('/simple.json'));",
        '});',
      ].join('\n'));
      return;
    }
    if (req.url === '/sw/data.json' || req.url === '/simple.json') {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end('<title>DevTools</title><button>Submit</button><a href="#">Go</a>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  const port = server.address().port;
  const origin = `http://localhost:${port}`;
  const { dir, cli } = await makeWorkspace(t);

  // 1. Service worker console messages and requests
  const opened = await cli(['open', `${origin}/sw/sw.html`]);
  assert.equal(opened.code, 0, opened.stdout + opened.stderr);
  const fetched = await cli(['eval', '() => fetchData()']);
  assert.equal(fetched.code, 0, fetched.stdout + fetched.stderr);

  const consoleOut = await cli(['console']);
  assert.equal(consoleOut.code, 0, consoleOut.stdout + consoleOut.stderr);
  assert.match(consoleOut.stdout, /Total messages: 3 \(Errors: 0, Warnings: 0\)/);
  assert.match(consoleOut.stdout, /\[LOG\] page loaded @ .*\/sw\/sw\.html:2/);
  assert.match(consoleOut.stdout, /\[LOG\] service worker installed @ .*\/sw\/sw\.js:2/);
  assert.match(consoleOut.stdout, /\[LOG\] service worker fetch data\.json @ .*\/sw\/sw\.js:8/);

  const reqOut = await cli(['requests']);
  assert.equal(reqOut.code, 0, reqOut.stdout + reqOut.stderr);
  assert.match(reqOut.stdout, new RegExp(
    `\\d+\\. \\[GET\\] ${origin}/sw/data\\.json => \\[200\\] OK\\n\\d+\\. \\[GET\\] ${origin}/simple\\.json => \\[200\\] OK \\(service worker\\)`,
    'm',
  ));

  // 2. Highlight single, hide single, hide all
  assert.equal((await cli(['snapshot'])).code, 0);
  const hl = await cli(['highlight', 'e2']);
  assert.equal(hl.code, 0, hl.stdout + hl.stderr);
  assert.match(hl.stdout, /Highlighted locator\('aria-ref=e2'\)/);
  const hlHide = await cli(['highlight', 'e2', '--hide']);
  assert.equal(hlHide.code, 0, hlHide.stdout + hlHide.stderr);
  assert.match(hlHide.stdout, /Hid highlight for locator\('aria-ref=e2'\)/);
  const hlHideAll = await cli(['highlight', '--hide']);
  assert.equal(hlHideAll.code, 0, hlHideAll.stdout + hlHideAll.stderr);
  assert.match(hlHideAll.stdout, /Hid page highlight/);

  // 3. Recording start / stop
  const recStart = await cli(['recording-start']);
  assert.equal(recStart.code, 0, recStart.stdout + recStart.stderr);
  assert.match(recStart.stdout, /Recording started\. Run recording-stop to retrieve the recorded actions\./);
  assert.equal((await cli(['click', 'e2'])).code, 0);
  const recStop = await cli(['recording-stop']);
  assert.equal(recStop.code, 0, recStop.stdout + recStop.stderr);
  assert.match(recStop.stdout, /Recording stopped\. Recorded actions:\n\n```js\nawait page\.getByRole\('button', \{ name: 'Submit' \}\)\.click\(\);\n```/);
  const recStopAgain = await cli(['recording-stop']);
  assert.match(recStopAgain.stdout, /No recording in progress, use recording-start to start one\./);

  // 4. Video chapter, show/hide actions, invalid position
  const badPos = await cli(['video-show-actions', '--position=middle']);
  assert.notEqual(badPos.code, 0);
  assert.match(badPos.stdout + badPos.stderr, /position/);

  const showAct = await cli(['video-show-actions', '--duration=50', '--position=bottom-right']);
  assert.equal(showAct.code, 0, showAct.stdout + showAct.stderr);
  assert.match(showAct.stdout, /Action annotations enabled\./);
  const hideAct = await cli(['video-hide-actions']);
  assert.equal(hideAct.code, 0, hideAct.stdout + hideAct.stderr);
  assert.match(hideAct.stdout, /Action annotations disabled\./);

  // 5. Video start/stop across tabs + chapter + fps
  const vStart = await cli(['video-start', 'recordings/video.webm', '--size=400x300', '--fps=60']);
  assert.equal(vStart.code, 0, vStart.stdout + vStart.stderr);
  assert.match(vStart.stdout, /Video recording started\./);
  const chap = await cli(['video-chapter', 'Intro', '--description=Hello', '--duration=50']);
  assert.equal(chap.code, 0, chap.stdout + chap.stderr);
  assert.match(chap.stdout, /Chapter 'Intro' added\./);
  const tabNew = await cli(['tab-new']);
  assert.equal(tabNew.code, 0, tabNew.stdout + tabNew.stderr);
  assert.match(tabNew.stdout, /1: \(current\) \[\]\(about:blank\)/);
  assert.equal((await cli(['tab-select', '0'])).code, 0);
  assert.equal((await cli(['tab-close'])).code, 0);
  const vStop = await cli(['video-stop']);
  assert.equal(vStop.code, 0, vStop.stdout + vStop.stderr);
  assert.ok(vStop.stdout.includes(`- [Video](recordings${sep}video.webm)\n- [Video](recordings${sep}video-1.webm)`), vStop.stdout);
  assert.ok(existsSync(join(dir, 'recordings', 'video.webm')));
  assert.ok(existsSync(join(dir, 'recordings', 'video-1.webm')));
  if (existsSync(ffmpeg)) {
    const probe = spawnSync(ffmpeg, ['-i', join(dir, 'recordings', 'video.webm')]);
    assert.match(probe.stderr.toString(), /, 60 fps,/);
  }

  // 6. Missing FFmpeg message when PLAYWRIGHT_BROWSERS_PATH is empty
  await cli(['close']);
  const emptyBrowsers = join(dir, 'empty-browsers');
  await mkdir(emptyBrowsers, { recursive: true });
  const execPath = chromium.executablePath();
  await cli(['open', `${origin}/`], {
    PLAYWRIGHT_BROWSERS_PATH: emptyBrowsers,
    PLAYWRIGHT_MCP_EXECUTABLE_PATH: execPath,
  });
  const missing = await cli(['video-start', 'missing.webm']);
  assert.match(missing.stdout + missing.stderr, /FFmpeg is not installed/);
  assert.ok((missing.stdout + missing.stderr).includes(`expected executable at ${emptyBrowsers}`));
  assert.match(missing.stdout + missing.stderr, /playwright-cli install-browser ffmpeg/);
  assert.doesNotMatch(missing.stdout + missing.stderr, /npx playwright install ffmpeg/);
});

test('CLI orders late page events by start time and keeps their request IDs', async () => {
  const request = (name, time, worker) => ({
    _timestamp:time, isServiceWorker:worker, method:() => 'GET', url:() => 'http://localhost/' + name,
    resourceType:() => 'fetch', existingResponse:() => ({status:() => 200, statusText:() => 'OK'}),
  });
  const requests = [request('worker', 2, true), request('page', 1, false)];
  let output;
  await tools.requests({}, {requests, firstRequest:0, drain:async () => {}}, {}, {text:value => output = value});
  assert.equal(output, '2. [GET] http://localhost/page => [200] OK\n1. [GET] http://localhost/worker => [200] OK (service worker)');
  assert.equal(requests[0].url(), 'http://localhost/worker');
});
