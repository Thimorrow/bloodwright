import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ZipWriter } from '../har-zip.js';
import { closeTrace, loadTrace, openTrace, renderSnapshotHtml, startSnapshotServer } from '../cli/trace.js';

const cliEntry = fileURLToPath(new URL('../cli/main.js', import.meta.url));
const DRIVER = process.env.BLOOD_DRIVER || fileURLToPath(new URL('../../form-test', import.meta.url));

function runCli(args, cwd) {
  const result = spawnSync(process.execPath, [cliEntry, 'trace', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
  return {
    stdout: (result.stdout || '').trim(),
    stderr: (result.stderr || '').trim(),
    exitCode: result.status,
  };
}

async function createSyntheticZip(dir) {
  const zip = new ZipWriter();
  const requestBody = Buffer.from('What a great product!');
  const responseBody = Buffer.from(JSON.stringify({ received: true }));
  const cssBody = Buffer.from('#styled { color: rgb(255, 0, 0); }');
  const pngBytes = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
    0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54,
    0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01,
    0x0d, 0x0a, 0x2d, 0xb4,
    0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  const attachmentBytes = Buffer.from('hello-attachment');

  const reqSha = '60e4c013c41de11280ed8ba99dd94144124a0c35.txt';
  const resSha = '030b61c2fb7042fb4fc0ef4287a4ae3c0d98ed68.json';
  const cssSha = 'style-sha.css';
  const shotSha = 'shot-1.png';
  const attSha = 'att-1.txt';

  const traceEvents = [
    {
      type: 'context-options',
      version: 8,
      origin: 'library',
      browserName: 'chromium',
      platform: 'linux',
      playwrightVersion: '1.66.1',
      wallTime: 1700000000000,
      monotonicTime: 0,
      options: { viewport: { width: 800, height: 600 } },
    },
    {
      type: 'before',
      callId: 'call@1',
      pageId: 'page@1',
      class: 'Frame',
      method: 'goto',
      params: { url: 'http://127.0.0.1:4567/' },
      title: 'Navigate {url}',
      startTime: 10,
      afterSnapshot: 'after@call@1',
    },
    { type: 'after', callId: 'call@1', endTime: 40 },
    {
      type: 'before',
      callId: 'call@2',
      pageId: 'page@1',
      class: 'Frame',
      method: 'click',
      params: { selector: '#btn' },
      startTime: 50,
      beforeSnapshot: 'before@call@2',
      afterSnapshot: 'after@call@2',
    },
    {
      type: 'after',
      callId: 'call@2',
      endTime: 90,
      attachments: [
        { name: 'note.txt', contentType: 'text/plain', sha1: attSha },
        { name: 'empty.txt', contentType: 'text/plain', base64: '' },
      ],
    },
    {
      type: 'before',
      callId: 'call@3',
      pageId: 'page@1',
      class: 'Frame',
      method: 'fill',
      params: { selector: '#search', value: 'test query' },
      startTime: 100,
    },
    { type: 'after', callId: 'call@3', endTime: 120 },
    {
      type: 'before',
      callId: 'call@4',
      pageId: 'page@1',
      class: 'BrowserContext',
      method: 'setDefaultTimeoutNoReply',
      group: 'configuration',
      params: { timeout: 30000 },
      startTime: 5,
    },
    { type: 'after', callId: 'call@4', endTime: 6 },
    {
      type: 'console',
      time: 130,
      messageType: 'log',
      text: 'info message',
      location: { url: 'http://127.0.0.1:4567/app.js', lineNumber: 1, columnNumber: 1 },
    },
    {
      type: 'console',
      time: 135,
      messageType: 'warning',
      text: 'warning message',
      location: { url: 'http://127.0.0.1:4567/app.js', lineNumber: 2, columnNumber: 1 },
    },
    {
      type: 'console',
      time: 140,
      messageType: 'error',
      text: 'error message',
      location: { url: 'http://127.0.0.1:4567/app.js', lineNumber: 3, columnNumber: 1 },
    },
    {
      type: 'screencast-frame',
      pageId: 'page@1',
      file: `resources/${shotSha}`,
      width: 1,
      height: 1,
      timestamp: 45,
      frameSwapWallTime: 1700000000045,
    },
    {
      type: 'frame-snapshot',
      snapshot: {
        callId: 'call@1',
        snapshotName: 'after@call@1',
        pageId: 'page@1',
        frameId: 'frame@main',
        frameUrl: 'http://127.0.0.1:4567/',
        timestamp: 40,
        wallTime: 1700000000040,
        isMainFrame: true,
        doctype: 'html',
        html: [
          'HTML', {},
          ['HEAD', {},
            ['TITLE', {}, 'Test Page'],
            ['LINK', { rel: 'stylesheet', href: '/style.css' }],
          ],
          ['BODY', {},
            ['H1', {}, 'Hello World'],
            ['DIV', { id: 'styled' }, 'Styled text'],
            ['SCRIPT', {}, 'window.__evil = true;'],
            ['BUTTON', { id: 'btn', onclick: 'alert(1)' }, 'Click me'],
            ['IFRAME', { id: 'frame1', src: '/iframe' }],
          ],
        ],
      },
    },
    {
      type: 'frame-snapshot',
      snapshot: {
        callId: 'call@1',
        snapshotName: 'after@call@1',
        pageId: 'page@1',
        frameId: 'frame@child',
        frameUrl: 'http://127.0.0.1:4567/iframe',
        timestamp: 40,
        html: ['HTML', {}, ['BODY', {}, ['P', {}, 'Innermost']]],
      },
    },
    {
      type: 'frame-snapshot',
      snapshot: {
        callId: 'call@2',
        snapshotName: 'before@call@2',
        pageId: 'page@1',
        frameId: 'frame@main',
        frameUrl: 'http://127.0.0.1:4567/',
        timestamp: 50,
        isMainFrame: true,
        // Delta reference back to snapshot 0 (index 2 - 2 = 0), post-order node index for H1 ('Hello World' is 0? Wait: verify!).
        html: ['HTML', {}, ['BODY', {}, ['DIV', { id: 'styled' }, 'Styled text'], ['IFRAME', { id: 'frame1', src: '/iframe' }]]],
      },
    },
    {
      type: 'frame-snapshot',
      snapshot: {
        callId: 'call@2',
        snapshotName: 'after@call@2',
        pageId: 'page@1',
        frameId: 'frame@main',
        frameUrl: 'http://127.0.0.1:4567/',
        timestamp: 90,
        isMainFrame: true,
        html: ['HTML', {}, ['BODY', {}, ['P', {}, 'After click']]],
      },
    },
  ];

  const networkEvents = [
    {
      type: 'resource-snapshot',
      snapshot: {
        _monotonicTime: 12,
        time: 18,
        request: { method: 'GET', url: 'http://127.0.0.1:4567/', headers: [{ name: 'accept', value: 'text/html' }] },
        response: {
          status: 200, statusText: 'OK',
          headers: [{ name: 'content-type', value: 'text/html' }],
          content: { mimeType: 'text/html' },
          bodySize: 120,
        },
      },
    },
    {
      type: 'resource-snapshot',
      snapshot: {
        _monotonicTime: 20,
        time: 5,
        request: { method: 'GET', url: 'http://127.0.0.1:4567/style.css', headers: [] },
        response: {
          status: 200, statusText: 'OK',
          headers: [{ name: 'content-type', value: 'text/css' }],
          content: { mimeType: 'text/css', _sha1: cssSha },
          bodySize: cssBody.length,
        },
      },
    },
    {
      type: 'resource-snapshot',
      snapshot: {
        _monotonicTime: 150,
        time: 12,
        request: {
          method: 'POST',
          url: 'http://127.0.0.1:4567/feedback',
          headers: [{ name: 'content-type', value: 'text/plain' }],
          postData: { mimeType: 'text/plain', _sha1: reqSha },
        },
        response: {
          status: 200, statusText: 'OK',
          headers: [{ name: 'content-type', value: 'application/json' }],
          content: { mimeType: 'application/json', _sha1: resSha },
          bodySize: responseBody.length,
        },
      },
    },
    {
      type: 'resource-snapshot',
      snapshot: {
        _monotonicTime: 165,
        time: 3,
        _wasAborted: true,
        request: { method: 'GET', url: 'http://127.0.0.1:4567/blocked', headers: [] },
        response: {
          status: -1, statusText: '',
          headers: [],
          content: { mimeType: 'x-unknown' },
          bodySize: 0,
          _failureText: 'net::ERR_FAILED',
        },
      },
    },
  ];

  await zip.add('trace.trace', Buffer.from(traceEvents.map(e => JSON.stringify(e)).join('\n')));
  await zip.add('trace.network', Buffer.from(networkEvents.map(e => JSON.stringify(e)).join('\n')));
  await zip.add(`resources/${reqSha}`, requestBody);
  await zip.add(`resources/${resSha}`, responseBody);
  await zip.add(`resources/${cssSha}`, cssBody);
  await zip.add(`resources/${shotSha}`, pngBytes);
  await zip.add(`resources/${attSha}`, attachmentBytes);

  const chunks = [];
  for (const chunk of zip.output()) chunks.push(chunk);
  const zipPath = join(dir, 'trace.zip');
  writeFileSync(zipPath, Buffer.concat(chunks));
  return { zipPath, reqSha, resSha, pngBytes, attachmentBytes, cssBody };
}

test('a browser action keeps the source stack of its matching runner step', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'bw-trace-stack-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const zip = new ZipWriter();
  const stack = [{file:'a.spec.ts', line:12, column:3}];
  for (const [file, kind] of [['test.trace','Test'], ['0-trace.trace','Frame']]) {
    const events = [
      {type:'context-options', version:8, origin:kind === 'Test' ? 'testRunner' : 'library', wallTime:1, monotonicTime:0},
      {type:'before', callId:'click@1', startTime:1, class:kind, method:'click', stack:kind === 'Test' ? stack : undefined},
      {type:'after', callId:'click@1', endTime:2, error:{message:'timed out'}},
    ];
    await zip.add(file, Buffer.from(events.map(event => JSON.stringify(event)).join('\n')));
  }
  const path = join(dir, 'trace.zip');
  writeFileSync(path, Buffer.concat([...zip.output()]));
  await openTrace(path, dir);
  const {model} = await loadTrace(dir);
  assert.equal(model.actions.length, 1);
  assert.deepEqual(model.errorDescriptors[0].stack, stack);
});

function writeDiagnosticTrace(dir) {
  const tracePath = join(dir, 'diagnostic.trace');
  writeFileSync(tracePath, [
    { type: 'context-options', version: 8, origin: 'library', browserName: 'chromium', title: 'checkout', options: { viewport: { width: 800, height: 600 } }, platform: 'linux', wallTime: 1000, monotonicTime: 0 },
    { type: 'before', callId: 'call@1', startTime: 10, class: 'Frame', method: 'goto', params: { url: 'http://example.test/' } },
    { type: 'after', callId: 'call@1', endTime: 50 },
    { type: 'before', callId: 'call@2', startTime: 60, class: 'Frame', method: 'click', params: { selector: '#submit' }, stack: [{ file: 'checkout.spec.ts', line: 12, column: 3 }] },
    { type: 'after', callId: 'call@2', endTime: 100, error: { name: 'TimeoutError', message: 'Submit timed out' } },
    { type: 'console', time: 70, messageType: 'error', text: 'Console failure', location: { url: 'http://example.test/app.js', lineNumber: 5, columnNumber: 1 } },
    { type: 'event', time: 80, class: 'BrowserContext', method: 'pageError', params: { error: { error: { name: 'Error', message: 'Page failure', stack: 'Error: Page failure\n    at http://example.test/app.js:7:2' } } } },
    { type: 'stderr', timestamp: 90, base64: Buffer.from('Stderr failure\n').toString('base64') },
  ].map(e => JSON.stringify(e)).join('\n'));
  writeFileSync(join(dir, 'diagnostic.network'), [
    { status: 204, failure: undefined },
    { status: 200, failure: 'net::ERR_CONNECTION_RESET' },
    { status: 503, failure: undefined },
  ].map(({ status, failure }, i) => JSON.stringify({
    type: 'resource-snapshot',
    snapshot: {
      _monotonicTime: 20 + i,
      time: 10,
      request: { method: 'GET', url: `http://example.test/${i}`, headers: [] },
      response: { status, statusText: '', headers: [], content: { mimeType: 'text/plain' }, bodySize: 0, _failureText: failure },
    },
  })).join('\n'));
  return tracePath;
}

test('trace open, actions, action, and close on synthetic zip', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-cli-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const { zipPath } = await createSyntheticZip(tmp);

    const open = runCli(['open', zipPath], cwd);
    assert.equal(open.exitCode, 0, open.stderr);
    assert.match(open.stdout, /Browser:\s+chromium/);
    assert.match(open.stdout, /Viewport:\s+800x600/);
    assert.match(open.stdout, /Actions:/);
    assert.match(open.stdout, /Pages:\s+1/);
    assert.match(open.stdout, /Network:\s+4 requests/);

    const actions = runCli(['actions'], cwd);
    assert.equal(actions.exitCode, 0);
    assert.match(actions.stdout, /^\s+\d+\.\s/m);
    assert.match(actions.stdout, /Navigate 127\.0\.0\.1:4567\//);
    assert.doesNotMatch(actions.stdout, /\{url\}/);
    assert.match(actions.stdout, /Click/);
    assert.match(actions.stdout, /Fill/);

    const actionsJson = JSON.parse(runCli(['actions', '--json'], cwd).stdout);
    assert.equal(actionsJson.length, 3); // configuration action excluded
    assert.equal(actionsJson[0].ordinal, 1);
    assert.match(actionsJson[0].title, /Navigate/);
    assert.equal(actionsJson[0].status, 'passed');
    assert.deepEqual(JSON.parse(runCli(['actions', '--errors-only', '--json'], cwd).stdout), []);

    const filtered = runCli(['actions', '--grep', 'Click'], cwd);
    assert.equal(filtered.exitCode, 0);
    assert.match(filtered.stdout, /Click/);
    assert.doesNotMatch(filtered.stdout, /Navigate/);
    assert.doesNotMatch(filtered.stdout, /Fill/);
    assert.deepEqual(JSON.parse(runCli(['actions', '--grep', 'no-such', '--json'], cwd).stdout), []);

    const detail = runCli(['action', '2'], cwd);
    assert.equal(detail.exitCode, 0);
    assert.match(detail.stdout, /Click/);
    assert.match(detail.stdout, /Time/);
    assert.match(detail.stdout, /start:/);
    assert.match(detail.stdout, /duration:/);
    assert.match(detail.stdout, /Parameters/);
    assert.match(detail.stdout, /Snapshots/);
    assert.match(detail.stdout, /available: before, after/);

    const missing = runCli(['action', '999999'], cwd);
    assert.equal(missing.exitCode, 1);
    assert.match(missing.stderr, /not found/i);

    const closed = runCli(['close'], cwd);
    assert.equal(closed.exitCode, 0);
    const afterClose = runCli(['actions'], cwd);
    assert.equal(afterClose.exitCode, 1);
    assert.match(afterClose.stderr, /No trace opened/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('trace requests, request bodies, console, and filtering', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-net-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const { zipPath, reqSha, resSha } = await createSyntheticZip(tmp);
    assert.equal(runCli(['open', zipPath], cwd).exitCode, 0);

    const reqs = runCli(['requests'], cwd);
    assert.equal(reqs.exitCode, 0);
    assert.match(reqs.stdout, /Start/);
    assert.match(reqs.stdout, /Method/);
    assert.match(reqs.stdout, /Status/);
    assert.match(reqs.stdout, /\d+\.\s+\d+:\d{2}\.\d{3}\s/);
    const abortedRow = reqs.stdout.split('\n').find(line => line.includes('aborted'));
    assert.ok(abortedRow, 'expected aborted row');
    assert.match(abortedRow, /blocked/);
    assert.match(abortedRow, /\s\d+(\.\d+)?m?s\s/);

    const reqsJson = JSON.parse(runCli(['requests', '--json'], cwd).stdout);
    assert.equal(reqsJson.length, 4);
    assert.equal(reqsJson[2].method, 'POST');
    assert.match(reqsJson[2].url, /\/feedback/);
    assert.equal(reqsJson[2].status, 200);
    assert.equal(reqsJson[2].failure, null);
    assert.equal(reqsJson[3].status, -1);
    assert.equal(reqsJson[3].failure, 'net::ERR_FAILED');

    const getOnly = runCli(['requests', '--method', 'GET'], cwd);
    assert.match(getOnly.stdout, /GET/);
    assert.doesNotMatch(getOnly.stdout, /POST/);
    assert.deepEqual(JSON.parse(runCli(['requests', '--grep', 'none', '--json'], cwd).stdout), []);

    const detail1 = runCli(['request', '1'], cwd);
    assert.equal(detail1.exitCode, 0);
    assert.match(detail1.stdout, /General/);
    assert.match(detail1.stdout, /status:\s+200/);
    assert.match(detail1.stdout, /start:\s+\d+:\d{2}\.\d{3}/);
    assert.match(detail1.stdout, /Request headers/);
    assert.match(detail1.stdout, /Response headers/);

    const detail3 = runCli(['request', '3'], cwd);
    assert.equal(detail3.exitCode, 0);
    const reqPath = join('.playwright-cli', 'trace', 'resources', reqSha);
    const resPath = join('.playwright-cli', 'trace', 'resources', resSha);
    assert.ok(detail3.stdout.includes(' ' + reqPath), detail3.stdout);
    assert.equal(readFileSync(join(cwd, reqPath), 'utf8'), 'What a great product!');
    assert.ok(detail3.stdout.includes(' ' + resPath), detail3.stdout);
    assert.equal(readFileSync(join(cwd, resPath), 'utf8'), JSON.stringify({ received: true }));

    assert.equal(runCli(['request', '999999'], cwd).exitCode, 1);

    const cons = runCli(['console'], cwd);
    assert.equal(cons.exitCode, 0);
    assert.match(cons.stdout, /info message/);
    assert.match(cons.stdout, /warning message/);
    assert.match(cons.stdout, /error message/);

    const consJson = JSON.parse(runCli(['console', '--json'], cwd).stdout);
    assert.deepEqual(consJson.map(e => ({ type: e.type, text: e.text })), [
      { type: 'log', text: 'info message' },
      { type: 'warning', text: 'warning message' },
      { type: 'error', text: 'error message' },
    ]);

    const errorsOnly = runCli(['console', '--errors-only'], cwd);
    assert.match(errorsOnly.stdout, /error message/);
    assert.doesNotMatch(errorsOnly.stdout, /info message/);

    const warnGrep = JSON.parse(runCli(['console', '--grep', 'warning', '--json'], cwd).stdout);
    assert.equal(warnGrep.length, 1);
    assert.equal(warnGrep[0].ordinal, 2);
    assert.equal(warnGrep[0].text, 'warning message');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('trace errors, summary, and .trace link mode', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-diag-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const diagPath = writeDiagnosticTrace(tmp);
    assert.equal(runCli(['open', diagPath], cwd).exitCode, 0);

    // .link points to exact .trace file path
    const linkFile = join(cwd, '.playwright-cli', 'trace', '.link');
    assert.equal(existsSync(linkFile), true);
    assert.equal(readFileSync(linkFile, 'utf8'), diagPath);

    const errorsJson = JSON.parse(runCli(['errors', '--json'], cwd).stdout);
    assert.deepEqual(errorsJson, [
      { type: 'assertion', message: 'Submit timed out', location: 'checkout.spec.ts:12:3', stack: [{ file: 'checkout.spec.ts', line: 12, column: 3 }] },
      { type: 'console', message: 'Console failure', location: 'http://example.test/app.js:5' },
      { type: 'pageError', message: 'Page failure', location: null, stack: 'Error: Page failure\n    at http://example.test/app.js:7:2' },
      { type: 'stderr', message: 'Stderr failure', location: null },
    ]);

    const summaryJson = JSON.parse(runCli(['summary', '--json'], cwd).stdout);
    assert.deepEqual(summaryJson, {
      metadata: {
        browser: 'chromium',
        viewport: { width: 800, height: 600 },
        platform: 'linux',
        testTitle: 'checkout',
        duration: 100,
      },
      actions: {
        total: 2,
        passed: 1,
        failed: 1,
        firstFailed: { ordinal: 2, title: 'Click #submit' },
      },
      network: { total: 3, ok: 1, errors: 2 },
      console: { errors: 1 },
      errors: { total: 4, pageErrors: 1 },
    });

    const summaryText = runCli(['summary'], cwd).stdout;
    assert.match(summaryText, /Title:\s+checkout/);
    assert.match(summaryText, /2 total \(1 passed, 1 failed\)/);
    assert.match(summaryText, /First failed:\s+#2 Click/);
    assert.match(summaryText, /3 requests \(1 successful, 2 errors\)/);
    assert.match(summaryText, /4 total \(1 page errors\)/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('trace attachments (sha1 + empty inline) and screenshot', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-att-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const { zipPath, pngBytes, attachmentBytes } = await createSyntheticZip(tmp);
    assert.equal(runCli(['open', zipPath], cwd).exitCode, 0);

    const list = runCli(['attachments'], cwd);
    assert.equal(list.exitCode, 0);
    assert.match(list.stdout, /note\.txt/);
    assert.match(list.stdout, /empty\.txt/);

    const att1 = runCli(['attachment', '1'], cwd);
    assert.equal(att1.exitCode, 0);
    assert.match(att1.stdout, /Attachment saved to/);
    assert.deepEqual(readFileSync(join(cwd, '.playwright-cli', 'note.txt')), attachmentBytes);

    const att2 = runCli(['attachment', '2'], cwd);
    assert.equal(att2.exitCode, 0);
    assert.match(att2.stdout, /Attachment saved to/);
    assert.deepEqual(readFileSync(join(cwd, '.playwright-cli', 'empty.txt')), Buffer.alloc(0));

    const outShot = join(tmp, 'shot.png');
    const shot = runCli(['screenshot', '1', '-o', outShot], cwd);
    assert.equal(shot.exitCode, 0, shot.stderr);
    assert.match(shot.stdout, /Screenshot saved to/);
    assert.deepEqual(readFileSync(outShot), pngBytes);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('trace snapshot rendering, nested frame resolution, stylesheet replay, and post-order subtree refs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-snap-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const { zipPath, cssBody } = await createSyntheticZip(tmp);
    await openTrace(zipPath, cwd);
    const trace = await loadTrace(cwd);

    // Post-order delta subtree ref sanity check:
    // snapshot 0: ['HTML', {}, ['BODY', {}, 'Hello']] -> post-order: [0]='Hello', [1]=BODY, [2]=HTML
    const snapPair = [
      { frameId: 'f1', frameUrl: 'http://example.test/', html: ['HTML', {}, ['BODY', {}, 'Hello']] },
      { frameId: 'f1', frameUrl: 'http://example.test/', html: ['HTML', {}, ['BODY', {}, [[1, 0]]]] },
    ];
    assert.equal(renderSnapshotHtml(snapPair, 1), '<base href="http://example.test/"><HTML><BODY>Hello</BODY></HTML>');

    const server = await startSnapshotServer(trace, 'call@1', 'after');
    try {
      const mainRes = await fetch(`${server.url}/snapshot/call%401?phase=after`);
      assert.equal(mainRes.status, 200);
      const html = await mainRes.text();
      assert.match(html, /Hello World/);
      assert.doesNotMatch(html, /<SCRIPT/i);
      assert.doesNotMatch(html, /onclick=/i);
      assert.match(html, /<base href="http:\/\/127\.0\.0\.1:4567\/">/);

      // Nested iframe src rewritten to loopback snapshot URL (with full origin so <base> cannot hijack it)
      const iframeMatch = html.match(/<IFRAME[^>]+src="([^"]+)"/i);
      assert.ok(iframeMatch, `expected rewritten iframe src in ${html}`);
      const childUrl = iframeMatch[1].replaceAll('&amp;', '&');
      assert.ok(childUrl.startsWith(server.url + '/snapshot/'), childUrl);
      const childRes = await fetch(childUrl);
      assert.equal(childRes.status, 200);
      assert.match(await childRes.text(), /Innermost/);

      // Sub-resource stylesheet replay
      const cssRes = await fetch(`${server.url}/__pwsnapshot/resource?url=${encodeURIComponent('http://127.0.0.1:4567/style.css')}&method=GET`);
      assert.equal(cssRes.status, 200);
      assert.equal(cssRes.headers.get('access-control-allow-origin'), null);
      const origin = new URL(server.url).origin;
      assert.notEqual(origin, server.url);
      assert.equal((await fetch(cssRes.url.replace(server.url, origin))).status, 404);
      assert.equal((await fetch(cssRes.url, {headers:{Origin:'https://unrelated.test'}})).status, 403);
      assert.equal((await fetch(server.url)).status, 200);
      assert.match(cssRes.headers.get('content-type') || '', /text\/css/);
      assert.equal(await cssRes.text(), cssBody.toString('utf8'));
    } finally {
      await server.stop();
    }

    // Exercise the `snapshot` CLI command itself (either real browser if driver exists, or invalid action/phase check).
    assert.equal(runCli(['snapshot', '999999'], cwd).exitCode, 1);
    assert.equal(runCli(['snapshot', '1', '--phase', 'bogus'], cwd).exitCode, 1);
    if (existsSync(DRIVER) && process.env.CHROMIUM) {
      const snapOut = runCli(['snapshot', '1', '--phase', 'after'], cwd);
      assert.equal(snapOut.exitCode, 0, snapOut.stderr);
      assert.match(snapOut.stdout, /Hello World/);
      assert.match(snapOut.stdout, /Innermost/);
      const evalOut = runCli(['snapshot', '1', '--phase', 'after', '--', 'eval', 'el => getComputedStyle(el).color', '#styled'], cwd);
      assert.equal(evalOut.exitCode, 0, evalOut.stderr);
      assert.match(evalOut.stdout, /rgb\(255, 0, 0\)/);
    }
    await closeTrace(cwd);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('trace open rejects zip entries with path traversal', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-zipsec-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const zip = new ZipWriter();
    await zip.add('../escape.txt', Buffer.from('nope'));
    const chunks = [];
    for (const chunk of zip.output()) chunks.push(chunk);
    const badZip = join(tmp, 'bad.zip');
    writeFileSync(badZip, Buffer.concat(chunks));

    const res = runCli(['open', badZip], cwd);
    assert.equal(res.exitCode, 1);
    assert.equal(existsSync(join(cwd, '.playwright-cli', 'escape.txt')), false);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('trace snapshot indexes Blood phase field and falls back to sanitized iframe HTML resources', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'bw-trace-blood-'));
  const cwd = join(tmp, 'cwd');
  mkdirSync(cwd, { recursive: true });
  try {
    const zip = new ZipWriter();
    const iframeHtml = Buffer.from('<html><body><script>window.__bad=1</script><p onclick="alert(1)">Outer</p><iframe src="/inner"></iframe></body></html>');
    const innerHtml = Buffer.from('<html><body><p>Innermost</p></body></html>');
    const traceEvents = [
      { type: 'context-options', version: 10, browserName: 'chromium', platform: 'linux', options: {}, monotonicTime: 0 },
      { type: 'before', callId: 'call@1', pageId: 'p1', class: 'Frame', method: 'click', params: { selector: 'a' }, startTime: 10 },
      { type: 'after', callId: 'call@1', endTime: 20 },
      {
        type: 'frame-snapshot',
        snapshot: {
          callId: 'call@1',
          phase: 'after',
          pageId: 'p1',
          frameId: 'f-main',
          frameUrl: 'http://127.0.0.1:4567/page2',
          timestamp: 20,
          isMainFrame: true,
          html: ['HTML', {}, ['BODY', {}, ['IFRAME', { id: 'frame1', src: '/iframe' }]]],
        },
      },
    ];
    const networkEvents = [
      {
        type: 'resource-snapshot',
        snapshot: {
          _monotonicTime: 12,
          time: 5,
          request: { method: 'GET', url: 'http://127.0.0.1:4567/iframe', headers: [] },
          response: { status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'text/html' }], content: { mimeType: 'text/html', _file: 'resources/iframe.html' }, bodySize: iframeHtml.length },
        },
      },
      {
        type: 'resource-snapshot',
        snapshot: {
          _monotonicTime: 14,
          time: 5,
          request: { method: 'GET', url: 'http://127.0.0.1:4567/inner', headers: [] },
          response: { status: 200, statusText: 'OK', headers: [{ name: 'content-type', value: 'text/html' }], content: { mimeType: 'text/html', _file: 'resources/inner.html' }, bodySize: innerHtml.length },
        },
      },
    ];
    await zip.add('trace.trace', Buffer.from(traceEvents.map(e => JSON.stringify(e)).join('\n')));
    await zip.add('trace.network', Buffer.from(networkEvents.map(e => JSON.stringify(e)).join('\n')));
    await zip.add('resources/iframe.html', iframeHtml);
    await zip.add('resources/inner.html', innerHtml);
    const chunks = [];
    for (const chunk of zip.output()) chunks.push(chunk);
    const zipPath = join(tmp, 'blood.zip');
    writeFileSync(zipPath, Buffer.concat(chunks));

    await openTrace(zipPath, cwd);
    const detail = runCli(['action', '1'], cwd);
    assert.equal(detail.exitCode, 0, detail.stderr);
    assert.match(detail.stdout, /Snapshots/);
    assert.match(detail.stdout, /available: after/);

    const trace = await loadTrace(cwd);
    const server = await startSnapshotServer(trace, 'call@1', 'after');
    try {
      const mainHtml = await (await fetch(`${server.url}/snapshot/call%401?phase=after`)).text();
      const frameMatch = mainHtml.match(/<IFRAME[^>]+src="([^"]+)"/i);
      assert.ok(frameMatch, mainHtml);
      const frameUrl = frameMatch[1].replaceAll('&amp;', '&');
      assert.ok(frameUrl.startsWith(server.url + '/snapshot-frame?'), frameUrl);

      const outerHtml = await (await fetch(frameUrl)).text();
      assert.doesNotMatch(outerHtml, /<script/i);
      assert.doesNotMatch(outerHtml, /onclick=/i);
      assert.match(outerHtml, /Outer/);

      const innerMatch = outerHtml.match(/<iframe[^>]+src="([^"]+)"/i);
      assert.ok(innerMatch, outerHtml);
      const innerUrl = innerMatch[1].replaceAll('&amp;', '&');
      const innerResHtml = await (await fetch(innerUrl)).text();
      assert.match(innerResHtml, /Innermost/);
    } finally {
      await server.stop();
    }
    await closeTrace(cwd);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('recorded frame IDs and subtree references stay within the page and phase', () => {
  const parent = {pageId:'p1', frameId:'root', callId:'click', phase:'after',
    frameUrl:'about:blank', html:['IFRAME', {src:'/snapshot/child'}]};
  const child = {...parent, frameId:'child', frameUrl:'about:srcdoc', html:['P', {}, 'correct']};
  const shots = [parent, {...child, phase:'before'}, {...child, pageId:'p2'}, child,
    {...parent, html:['P', {}, 'unrelated']}, {...child, html:[[1, 1]]}];
  assert.match(renderSnapshotHtml(shots, 0, {callId:'click', phase:'after'}), /frameId=child&amp;snapIdx=3/);
  assert.equal(renderSnapshotHtml(shots, 5), '<P>correct</P>');
  assert.doesNotMatch(renderSnapshotHtml(shots.slice(0, 3), 0, {callId:'click', phase:'after'}), /snapIdx=/);
});
