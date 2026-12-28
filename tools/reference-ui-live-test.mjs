import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readLive, uiCapture } from './reference-ui-live.mjs';

test('UI journal separates attempts and reads only complete events', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-live-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'journal');
  const id = [0, '/project/example.ts', 'example'];
  const key = JSON.stringify([...id, 1]);
  const attempt = {retry:1};
  const progress = new Map([[JSON.stringify(id), attempt]]);
  const line = (retry, text) => JSON.stringify({key:JSON.stringify([...id, retry]), console:{source:'test', text}});
  writeFileSync(path, line(0, 'old') + '\n' + line(1, 'first') + '\n');
  const log = uiCapture(path, key, {_captures:{start() {}}});
  log('second');
  appendFileSync(path, line(1, 'third'));
  readLive(path, progress);
  assert.deepEqual(attempt.traceData.console.map(m => m.text), ['first', 'second']);
  appendFileSync(path, '\n');
  readLive(path, progress);
  assert.deepEqual(attempt.traceData.console.map(m => m.text), ['first', 'second', 'third']);
});

test('API bodies retain their original JSON number spelling and source', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-live-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  const path = join(dir, 'journal');
  const id = [0, '/project/example.ts', 'api'];
  const log = uiCapture(path, JSON.stringify([...id, 0]), {_captures:{start() {}}});
  const body = '{"id":9007199254740993,"units":1e3}';
  const response = {
    url:() => 'http://localhost/data', headers:() => ({'content-type':'application/json'}),
    headersArray:() => [], status:() => 200, body:async () => Buffer.from(body),
  };
  const api = {};
  for (const context of [api, {}, api]) await log.api(context, response);
  const attempt = {retry:0};
  readLive(path, new Map([[JSON.stringify(id), attempt]]));
  assert.deepEqual(attempt.traceData.network.map(r => r.source), ['api#1','api#2','api#1']);
  assert.equal(attempt.traceData.network[0].responseBody, body);
});
