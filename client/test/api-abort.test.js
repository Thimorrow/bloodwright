import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { APIRequestContext, request } from '../api.js';

test('cancellation while waiting for a worker returns the unused lease', {timeout:3000}, async () => {
  const started = Promise.withResolvers(), lease = Promise.withResolvers(), released = Promise.withResolvers();
  let called = false;
  const worker = {send(){ called=true; },abort(){ called=true; }};
  const context = new APIRequestContext({
    lease(){ started.resolve(); return lease.promise; },
    release(value){ released.resolve(value); },
  },{defaults:()=>({}),jar:{cookies:()=>[]}});
  const controller = new AbortController();
  const result = context.get('http://127.0.0.1/',{signal:controller.signal});
  await started.promise;
  controller.abort('cancel queued request');
  await assert.rejects(result,{name:'AbortError',cause:'cancel queued request'});
  lease.resolve(worker);
  assert.equal(await released.promise,worker);
  assert.equal(called,false);
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
});

test('abort a single request before and during I/O without disturbing other requests', {timeout:12000}, async t=>{
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  const urls = [];
  const server = createServer((req,res)=>{
    urls.push(req.url);
    if (req.url!=='/waiting') return res.end('ok');
    res.once('close',closed.resolve);
    started.resolve();
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close();});
  const context = await request.newContext({baseURL:'http://127.0.0.1:'+server.address().port});
  t.after(()=>context.dispose());
  for(const name of ['get','post','put','patch','delete','head','fetch']) {
    await assert.rejects(context[name]('/never',{signal:AbortSignal.abort('stop')}),
      {name:'AbortError',cause:'stop',message:'apiRequestContext.'+name+': The operation was aborted'});
  }
  const controller = new AbortController();
  const pending = context.get('/waiting',{signal:controller.signal,timeout:0});
  await started.promise;
  const concurrent = context.get('/concurrent');
  controller.abort('stop');
  await assert.rejects(pending,{name:'AbortError',cause:'stop',message:'apiRequestContext.get: stop'});
  await closed.promise;
  assert.equal(await (await concurrent).text(),'ok');
  const next = new AbortController();
  assert.equal(await (await context.get('/next',{signal:next.signal})).text(),'ok');
  assert.equal(getEventListeners(next.signal,'abort').length,0);
  assert.equal(getEventListeners(controller.signal,'abort').length,0);
  assert.deepEqual(urls,['/waiting','/concurrent','/next']);
});

test('aborting a multipart upload closes its input before dispatch', {timeout:3000}, async t=>{
  const {createReadStream} = await import('node:fs');
  const body = createReadStream(new URL(import.meta.url), {highWaterMark:1});
  const context = await request.newContext();
  t.after(()=>context.dispose());
  const controller = new AbortController();
  const closed = once(body,'close');
  const response = context.post('http://127.0.0.1:1/',{multipart:{body},signal:controller.signal});
  controller.abort('stop upload');
  await assert.rejects(response,{name:'AbortError',cause:'stop upload'});
  await closed;
  assert.ok(body.destroyed);
});
