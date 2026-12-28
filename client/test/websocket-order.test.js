import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { installEvents } from '../events.js';
import { installWebSockets } from '../websockets.js';

// Firefox announces sockets and their requests from different processes.
for (const late of [false, true]) {
  test('a rejected Firefox WebSocket keeps its status when it is announced ' + (late ? 'after' : 'before') + ' its request', async () => {
    const page = {_context:{}};
    installEvents(page);
    const {signal, network} = installWebSockets(page, installEvents);
    const errors = [];
    let closed;
    page.on('websocket', socket => {
      socket.on('socketerror', error => errors.push(error));
      closed = once(socket, 'close');
    });
    const created = () => signal({id:'frame:1', type:'created', url:'ws://host/bad', frame:'frame'});
    if (!late) created();
    network({name:'request', resource:'websocket', data:{requestId:'r', frameId:'frame', url:'http://host/bad', headers:[]}});
    network({name:'response', data:{requestId:'r', status:400, statusText:'Bad Request', headers:[]}});
    network({name:'requestfinished', data:{requestId:'r'}});
    if (late) created();
    signal({id:'frame:1', type:'close', error:'CLOSE_ABNORMAL'});
    await closed;
    assert.deepEqual(errors, ['Bad Request: 400']);
  });
}

test('closing a Firefox WebSocket keeps the status of the next one', async () => {
  const page = {_context:{}};
  installEvents(page);
  const {signal, network} = installWebSockets(page, installEvents);
  const errors = [];
  let closed;
  page.on('websocket', socket => {
    socket.on('socketerror', error => errors.push(error));
    closed = once(socket, 'close');
  });
  signal({id:'frame:1', type:'created', url:'ws://host/first', frame:'frame'});
  network({name:'request', resource:'websocket', data:{requestId:'r', frameId:'frame', url:'http://host/bad', headers:[]}});
  network({name:'response', data:{requestId:'r', status:400, statusText:'Bad Request', headers:[]}});
  network({name:'requestfinished', data:{requestId:'r'}});
  signal({id:'frame:1', type:'close', error:''});
  signal({id:'frame:2', type:'created', url:'ws://host/bad', frame:'frame'});
  signal({id:'frame:2', type:'close', error:'CLOSE_ABNORMAL'});
  await closed;
  assert.deepEqual(errors, ['Bad Request: 400']);
});

test('an unclaimed Firefox WebSocket response expires', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const page = {_context:{}};
  installEvents(page);
  const {signal, network} = installWebSockets(page, installEvents);
  const errors = [];
  let closed;
  page.on('websocket', socket => {
    socket.on('socketerror', error => errors.push(error));
    closed = once(socket, 'close');
  });
  network({name:'request', resource:'websocket', data:{requestId:'r', frameId:'frame', url:'http://host/bad', headers:[]}});
  network({name:'response', data:{requestId:'r', status:400, statusText:'Bad Request', headers:[]}});
  network({name:'requestfinished', data:{requestId:'r'}});
  t.mock.timers.tick(10_000);
  signal({id:'frame:1', type:'created', url:'ws://host/bad', frame:'frame'});
  signal({id:'frame:1', type:'close', error:'CLOSE_ABNORMAL'});
  await closed;
  assert.deepEqual(errors, ['CLOSE_ABNORMAL']);
});
