// Native execution and loopback protocol, with no browser or reference checkout.
import assert from 'node:assert/strict';
import { once, on } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { interactive } from './reference-live.mjs';
import { serveTests } from './reference-inline-server.mjs';

test('test-server selects a real test by id and reports its failed attempt', {timeout:20000}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-server-check-'));
  const child = interactive(io => serveTests(dir, {}, io));
  try {
    writeFileSync(join(dir, 'a.spec.ts'), `
      import { test, expect } from '@playwright/test';
      test('pass', () => {});
      test('fail', () => { console.log(test.info().testId); expect(1).toBe(2); });
    `);
    await child.waitForOutput('Listening on ');
    const socket = new WebSocket(child.output.trim().split(' ').at(-1));
    await once(socket, 'open');
    const messages = on(socket, 'message', {signal:AbortSignal.timeout(15000)});
    const reports = [];
    let id = 0;
    async function call(method, params = {}) {
      socket.send(JSON.stringify({id:++id, method, params}));
      for (;;) {
        const [event] = (await messages.next()).value;
        const message = JSON.parse(event.data);
        if (message.method === 'report') reports.push(message.params);
        if (message.id !== id) continue;
        assert.equal(message.error, undefined);
        return message.result;
      }
    }
    const listed = await call('listTests');
    const entries = listed.report.find(e => e.method === 'onProject').params.project.suites[0].entries;
    assert.deepEqual(entries.map(e => e.title), ['pass', 'fail']);
    const {testId} = entries[1];
    assert.deepEqual(await call('runTests', {testIds:[testId]}), {status:'failed'});
    assert.deepEqual(reports.filter(e => e.method === 'onTestBegin').map(e => e.params.testId), [testId]);
    assert.equal(reports.find(e => e.method === 'onStdIO').params.data, testId + '\n');
    assert.equal(reports.find(e => e.method === 'onTestEnd').params.result.status, 'failed');
    assert.deepEqual(await call('runTests', {testIds:[entries[0].testId]}), {status:'passed'});
    socket.close();
  } finally {
    await child.dispose();
    rmSync(dir, {recursive:true, force:true});
  }
});
