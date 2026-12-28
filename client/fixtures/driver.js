#!/usr/bin/env node
import assert from 'node:assert/strict';
import { closeSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

assert.equal(process.argv.length, 2);
assert.equal(process.env.BLOOD_DRIVER_MODE, '1');
let sequence = 0;
let contexts = 0;
let pages = 0;
let content = '';
let busy = false;
const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  assert.equal(busy, false, 'received another request before replying');
  busy = true;
  const request = JSON.parse(line);
  const { id, method, context, page, selector, value } = request;
  assert.equal(id, String(++sequence));
  assert.deepEqual(request, { id, method, context, page, selector, value });
  for (const field of Object.values(request))
    assert.equal(typeof field, 'string');
  if (process.env.MOCK_LOG)
    writeFileSync(process.env.MOCK_LOG, line + '\n', { flag: 'a' });

  if (method === 'browser.version' && process.env.MOCK_STALL_VERSION) {
    writeFileSync(process.env.MOCK_STALL_VERSION, String(process.pid));
    setTimeout(() => process.exit(1), 10000);
    return;
  }
  const reply = { id, ok: true, value: '' };
  switch (method) {
    case 'handle.evaluate':
      reply.value = JSON.stringify({ok:true,pending:true});
      break;
    case 'handle.poll':
      delete reply.value;
      reply.ok = false;
      reply.error = 'Runtime.callFunction: Failed to find execution context with id = id-2';
      break;
    case 'newContext': reply.value = 'c' + ++contexts; break;
    case 'newPage': reply.value = 'p' + ++pages; break;
    case 'goto': {
      reply.value = value + '/final';
      const signal = (name, data) => process.stdout.write(JSON.stringify({
        event:'signal',page,name,data:{requestId:id,...data},resource:'document',mainFrame:true
      }) + '\n');
      signal('request',{request:{url:reply.value,method:'GET'}});
      signal('response',{response:{status:200,statusText:'OK'}});
      signal('requestfinished',{});
      break;
    }
    case 'url': reply.value = 'https://example.org/final'; break;
    case 'setContent': content = value; break;
    case 'content': reply.value = content; break;
    case 'title': reply.value = process.env.CHROMIUM; break;
    case 'inputValue': reply.value = 'input'; break;
    case 'textContent': reply.value = 'text'; break;
    case 'count': reply.value = '3'; break;
    case 'isVisible': reply.value = String(selector !== '.hidden'); break;
    case 'screenshot': writeFileSync(value, Buffer.from([0, 128, 255])); break;
    case 'click':
      if (selector === '.hang')
        return;
      // Stay alive after losing the client pipe or the browser.
      if (selector === '.close-stdin') {
        setTimeout(() => {}, 30000);
        process.stdin.destroy();
        try { closeSync(0); } catch {}
        break;
      }
      if (selector === '.browser-closed') {
        setTimeout(() => {}, 30000);
        return process.stdout.write('{"event":"browserClosed","message":"Browser closed the debugging pipe (signal 9)"}\n');
      }
      if (selector === '.exit')
        process.exit(7);
      if (selector === '.bad-id')
        reply.id = '0';
      if (selector === '.bad-json')
        return process.stdout.write('invalid\n');
      break;
  }
  if (method === process.env.MOCK_ERROR || selector === '.missing') {
    delete reply.value;
    reply.ok = false;
    reply.error = 'mock error';
  }
  setImmediate(() => {
    busy = false;
    process.stdout.write(JSON.stringify(reply) + '\n');
    if (selector === '.end-output')
      process.stdout.end();
    if (method === 'closeBrowser' && reply.ok)
      lines.close();
  });
});
