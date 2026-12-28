import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { WebSocket } from './reference-ws.mjs';
import { bindFixturePages } from './reference-browser-client.mjs';

test('page-client bindings stay on the fixture origin and expire on navigation', async t => {
  const old = process.env.BLOOD_UPSTREAM_REFERENCE;
  process.env.BLOOD_UPSTREAM_REFERENCE = '1';
  t.after(() => {
    if (old === undefined) delete process.env.BLOOD_UPSTREAM_REFERENCE;
    else process.env.BLOOD_UPSTREAM_REFERENCE = old;
  });
  let clicks = 0;
  const origin = 'http://localhost:9001';
  let url = origin + '/item';
  const page = {url:() => url, isClosed:() => false, $:async () => ({
    click:async () => { ++clicks; }, dispose:async () => {},
  })};
  const foreign = {url:() => 'http://localhost:9002/', isClosed:() => false};
  const browser = {browserType:() => ({name:() => 'chromium'}), contexts:() => [{pages:() => [page, foreign]}]};
  const server = await bindFixturePages(browser, origin);
  t.after(() => server.close());
  const denied = new WebSocket(server.endpoint, {origin:'http://localhost:9002'});
  await once(denied, 'error');
  const ws = new WebSocket(server.endpoint, {origin});
  await once(ws, 'open');
  let id = 0;
  async function send(method, params) {
    const reply = once(ws, 'message');
    ws.send(JSON.stringify({id:++id, method, params}));
    return JSON.parse((await reply)[0].toString());
  }
  const {result} = await send('contexts', {browserName:'chromium'});
  assert.deepEqual(result.flat().map(p => p.url), [url]);
  const target = {page:result[0][0].id, selector:'button'};
  assert.equal((await send('click', target)).error, undefined);
  url = foreign.url();
  assert.ok((await send('click', target)).error);
  assert.equal(clicks, 1);
  ws.close();
});
