import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import bundle from '../../bench/node_modules/playwright-core/lib/utilsBundle.js';
import * as engines from '../index.js';

async function loopback(t, engine, contextOptions) {
  const server = createServer((req, res) => res.writeHead(200, {'content-type':'text/html'}).end('<p>socket test</p>'));
  const peers = new bundle.wsServer({server, path:'/ws'});
  t.after(() => {
    for (const peer of peers.clients) peer.terminate();
    peers.close();
    server.close();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const browser = await engines[engine].launch();
  t.after(() => browser.close());
  const context = await browser.newContext(contextOptions);
  context.setDefaultTimeout(4000);
  const page = await context.newPage();
  await page.goto('http://' + host);
  return {context, page, peers, url:'ws://' + host + '/ws'};
}

function connect(page, url) {
  return page.evaluate(url => {
    window.socket = new WebSocket(url);
    return new Promise(resolve => window.socket.onopen = () => resolve(true));
  }, url);
}

for (const engine of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[engine.toUpperCase()], timeout:20000};

  test(engine + ' WebSocket text and binary frames, control frames and socket close', options, async t => {
    const {page, peers, url} = await loopback(t, engine);
    const http = [];
    page.on('request', request => http.push(request.url()));
    peers.once('connection', peer => {
      peer.send('ready');
      peer.on('message', (data, binary) => peer.send(data, {binary}));
    });
    const [socket] = await Promise.all([
      page.waitForEvent('websocket', ws => ws.url() === url).then(async ws => {
        assert.deepEqual(await ws.waitForEvent('framereceived'), {payload:'ready'});
        return ws;
      }),
      connect(page, url),
    ]);
    assert.equal(socket.isClosed(), false);
    assert.deepEqual(http, []);
    const sent = [], received = [];
    socket.on('framesent', frame => sent.push(frame.payload));
    socket.on('framereceived', frame => received.push(frame.payload));
    const binary = Buffer.from([0, 10, 128, 255]);
    const text = 'µ🔥嬉\n"\\\u0000';
    const [frame] = await Promise.all([
      socket.waitForEvent('framereceived', {predicate:async f => Buffer.isBuffer(f.payload) && f.payload.length > 0}),
      page.evaluate(({text, bytes}) => {
        window.socket.send('');
        window.socket.send(new Uint8Array());
        window.socket.send(text);
        window.socket.send(new Uint8Array(bytes));
      }, {text, bytes:[...binary]}),
    ]);
    assert.deepEqual(frame.payload, binary);
    let count = 0;
    socket.on('close', () => ++count);
    const closed = socket.waitForEvent('close');
    const interrupted = assert.rejects(socket.waitForEvent('framesent'), /Socket closed/);
    const [peer] = peers.clients;
    peer.ping();
    peer.close(1003, 'close reason');
    assert.equal(await closed, socket);
    await interrupted;
    assert.equal(socket.isClosed(), true);
    await assert.rejects(socket.waitForEvent('framereceived', {timeout:0}), /Socket closed/);
    assert.equal(count, 1);
    assert.deepEqual(sent, ['', Buffer.alloc(0), text, binary]);
    assert.deepEqual(received, ['', Buffer.alloc(0), text, binary]);
  });

  test(engine + ' WebSocket failed handshake and listener cleanup', options, async t => {
    const {page, url} = await loopback(t, engine);
    const bad = url + '-invalid';
    const errors = [];
    const [socket] = await Promise.all([
      page.waitForEvent('websocket').then(async ws => {
        ws.on('socketerror', message => errors.push(message));
        const interrupted = assert.rejects(ws.waitForEvent('framesent'), /Socket error/);
        const closed = once(ws, 'close');
        assert.match(await ws.waitForEvent('socketerror'), /: 400/);
        await interrupted;
        await closed;
        return ws;
      }),
      page.evaluate(url => { new WebSocket(url); }, bad),
    ]);
    assert.equal(socket.url(), bad);
    assert.equal(socket.isClosed(), true);
    assert.equal(socket.listenerCount('close'), 0);
    assert.equal(socket.listenerCount('framesent'), 0);
    assert.equal(socket.listenerCount('socketerror'), 1);
    assert.match(errors[0], /: 400/);
    assert.equal(await page.evaluate(() => 2 + 2), 4);
  });

  test(engine + ' WebSockets stay isolated and expire on navigation or page closure', options, async t => {
    const {context, page, url} = await loopback(t, engine);
    const other = await context.newPage();
    const [first, second] = await Promise.all([
      page.waitForEvent('websocket'), other.waitForEvent('websocket'),
      connect(page, url + '?a'), connect(other, url + '?b'),
    ]);
    assert.equal(first.url(), url + '?a');
    assert.equal(second.url(), url + '?b');
    const aborted = new AbortController();
    const wait = second.waitForEvent('framesent', {signal:aborted.signal});
    aborted.abort();
    await assert.rejects(wait, {name:'AbortError'});
    other.setDefaultTimeout(20);
    await assert.rejects(second.waitForEvent('framereceived'), {name:'TimeoutError', message:/20ms/});
    other.setDefaultTimeout(4000);
    for (const name of ['close','socketerror','framesent','framereceived']) assert.equal(second.listenerCount(name), 0);
    const [child] = await Promise.all([
      page.waitForEvent('websocket'),
      page.evaluate(url => {
        const iframe = document.body.appendChild(document.createElement('iframe'));
        const socket = new iframe.contentWindow.WebSocket(url);
        return new Promise(resolve => socket.onopen = () => resolve(true));
      }, url + '?child'),
    ]);
    assert.equal(child.url(), url + '?child');
    await Promise.all([
      child.waitForEvent('close'),
      page.evaluate(() => document.querySelector('iframe').remove()),
    ]);
    assert.equal(child.isClosed(), true);
    await page.evaluate(() => { location.hash = 'same'; });
    assert.equal(first.isClosed(), false);
    await Promise.all([first.waitForEvent('close'), page.reload()]);
    assert.equal(first.isClosed(), true);
    assert.equal(second.isClosed(), false);
    const [frame] = await Promise.all([
      second.waitForEvent('framesent'),
      other.evaluate(() => window.socket.send('alive')),
    ]);
    assert.equal(frame.payload, 'alive');
    const pending = assert.rejects(second.waitForEvent('framesent', {timeout:0}), /Target page, context or browser has been closed/);
    const closing = assert.rejects(second.waitForEvent('close'), /Target page, context or browser has been closed/);
    await context.close();
    await Promise.all([pending, closing]);
    assert.equal(second.isClosed(), true);
  });
}

test('chromium starts workers on emulated pages without a pending browser call', {
  skip: !process.env.CHROMIUM, timeout:15000,
}, async t => {
  const {page, peers, url} = await loopback(t, 'chromium', {locale:'fr-FR'});
  const connection = once(peers, 'connection', {signal:AbortSignal.timeout(6000)});
  await page.evaluate(url => {
    const source = 'new WebSocket(' + JSON.stringify(url) + ')';
    window.socketWorker = new Worker(URL.createObjectURL(new Blob([source], {type:'application/javascript'})));
  }, url);
  // Do not call into the page again until the connection reaches the server.
  const [socket] = await connection;
  assert.equal(socket.readyState, 1);
});
