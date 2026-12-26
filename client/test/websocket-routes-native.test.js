import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import bundle from '../../bench/node_modules/playwright-core/lib/utilsBundle.js';
import * as engines from '../index.js';

async function loopback(t, engine) {
  const http = createServer((_, res) => res.writeHead(200, {'content-type':'text/html'}).end('<p>socket test</p>'));
  const server = new bundle.wsServer({server:http});
  t.after(() => {
    for (const peer of server.clients) peer.terminate();
    server.close();
    http.close();
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const host = '127.0.0.1:' + http.address().port;
  const baseURL = 'http://' + host;
  const browser = await engines[engine].launch();
  t.after(() => browser.close());
  const context = await browser.newContext({baseURL});
  context.setDefaultTimeout(4000);
  const page = await context.newPage();
  await page.goto('/');
  return {baseURL, browser, context, page, server, url:'ws://' + host};
}

function exchange(target, path, text) {
  return target.evaluate(({path, text}) => new Promise((resolve, reject) => {
    let conversions = 0;
    const socket = new WebSocket({toString() {
      if (++conversions > 1) throw Error('WebSocket URL was converted twice');
      return path;
    }});
    socket.onopen = () => socket.send(text);
    socket.onerror = () => reject(Error('Unexpected socket error'));
    socket.onmessage = event => {
      socket.close();
      resolve([event.data, event.isTrusted]);
    };
  }), {path, text});
}

for (const engine of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[engine.toUpperCase()], timeout:20000};

  test(engine + ' routes page sockets before context sockets and preserves a native non-match', options, async t => {
    const {context, page, server, url} = await loopback(t, engine);
    const upgrades = [];
    server.on('connection', (peer, request) => {
      upgrades.push(request.url);
      peer.on('message', data => peer.send('native ' + data));
    });
    await context.routeWebSocket('**/mock-*', route => route.onMessage(text => route.send('context ' + text)));
    await page.routeWebSocket('/mock-a', route => route.onMessage(text => route.send('old ' + text)));
    await page.routeWebSocket('/mock-a', route => {
      assert.equal(route.url(), url + '/mock-a');
      route.onMessage(text => route.send('page ' + text));
    });
    assert.deepEqual(await exchange(page, '/mock-a', 'hello'), ['page hello', false]);
    const other = await context.newPage();
    await other.goto('/');
    assert.deepEqual(await exchange(other, '/mock-a', 'hello'), ['context hello', false]);
    const [socket, response] = await Promise.all([
      page.waitForEvent('websocket'),
      exchange(page, '/native', 'hello'),
    ]);
    assert.equal(socket.url(), url + '/native');
    assert.deepEqual(response, ['native hello', true]);
    assert.deepEqual(upgrades, ['/native']);
  });

  test(engine + ' forwards close without an explicit code on concurrent routed sockets', options, async t => {
    const {page, server} = await loopback(t, engine);
    const allClosed = Promise.withResolvers();
    const codes = [];
    server.on('connection', peer => {
      peer.on('message', data => peer.send(data.toString()));
      peer.once('close', code => {
        codes.push(code);
        if (codes.length === 2) allClosed.resolve();
      });
    });
    await page.routeWebSocket('**/echo', route => { route.connectToServer(); });
    const data = await Promise.all(['one', 'two'].map(value => exchange(page, '/echo', value)));
    assert.deepEqual(data, [['one', false], ['two', false]]);
    await allClosed.promise;
    for (const code of codes) assert.ok([1000, 1005].includes(code), 'Unexpected close code ' + code);
  });

  test(engine + ' forwards through the browser, transforms binary and propagates close', options, async t => {
    const {page, server, url} = await loopback(t, engine);
    const observed = Promise.withResolvers();
    server.once('connection', peer => {
      peer.on('message', (data, binary) => peer.send(data, {binary}));
      peer.once('close', (code, reason) => observed.resolve([code, reason.toString()]));
    });
    const routed = Promise.withResolvers();
    await page.routeWebSocket(/\/live$/, route => {
      const upstream = route.connectToServer();
      assert.throws(() => route.connectToServer(), /Already connected/);
      assert.deepEqual(route.protocols(), ['chat.v1']);
      assert.deepEqual(upstream.protocols(), ['chat.v1']);
      route.onMessage(message => upstream.send(Buffer.concat([message, Buffer.from([2])])));
      upstream.onMessage(message => route.send(Buffer.concat([message, Buffer.from([3])])));
      routed.resolve(route);
    });
    const [native, result] = await Promise.all([
      page.waitForEvent('websocket'),
      page.evaluate(() => new Promise((resolve, reject) => {
        const socket = window.socket = new WebSocket('/live', 'chat.v1');
        socket.binaryType = 'arraybuffer';
        socket.onerror = () => reject(Error('Unexpected socket error'));
        socket.onopen = () => socket.send(new Blob([new Uint8Array([0, 255, 1])]));
        socket.onmessage = event => resolve([socket.protocol, ...new Uint8Array(event.data)]);
        window.socketClosed = new Promise(done => {
          socket.onclose = event => done([event.code, event.reason, event.wasClean]);
        });
      })),
    ]);
    assert.equal(native.url(), url + '/live');
    assert.deepEqual(result, ['chat.v1', 0, 255, 1, 2, 3]);
    await (await routed.promise).close({code:3009, reason:'done'});
    assert.deepEqual(await page.evaluate(() => window.socketClosed), [3009, 'done', true]);
    assert.deepEqual(await observed.promise, [3009, 'done']);
  });

  test(engine + ' lets a mock greet the client and await its reply before returning', options, async t => {
    const {page, server} = await loopback(t, engine);
    const messages = [];
    await page.routeWebSocket('/greeting', async route => {
      const reply = Promise.withResolvers();
      route.onMessage(message => {
        messages.push(message);
        if (messages.length === 3) reply.resolve();
      });
      route.send('hello');
      await reply.promise;
      await route.close({code:3010, reason:'received'});
    });
    const log = await page.evaluate(() => new Promise(resolve => {
      const socket = new WebSocket('/greeting');
      const events = [];
      socket.onopen = () => events.push('open');
      socket.onmessage = ({data}) => {
        events.push(data);
        socket.send(new Blob(['first']));
        const bytes = new Uint8Array([0, 1, 2, 3]);
        socket.send(bytes.subarray(1, 3));
        bytes.fill(0);
        socket.send('last');
      };
      socket.onclose = ({code, reason}) => resolve([...events, code, reason]);
      setTimeout(() => resolve(events), 2500);
    }));
    assert.deepEqual(log, ['open', 'hello', 3010, 'received']);
    assert.deepEqual(messages, [Buffer.from('first'), Buffer.from([1, 2]), 'last']);
    assert.equal(server.clients.size, 0);
  });

  test(engine + ' forwards both directions by default and allows intercepting the server close', options, async t => {
    const {page, server} = await loopback(t, engine);
    server.once('connection', peer => peer.once('message', data => {
      peer.send('echo ' + data);
      peer.close(3011, 'original');
    }));
    const closes = [];
    await page.routeWebSocket('/echo', route => {
      route.connectToServer().onClose((code, reason) => {
        closes.push([code, reason]);
        return route.close({code:3012, reason:'changed'});
      });
    });
    const result = await page.evaluate(() => new Promise(resolve => {
      const socket = new WebSocket('/echo');
      const events = [];
      socket.onopen = () => socket.send('hello');
      socket.onmessage = ({data}) => events.push(data);
      socket.onclose = ({code, reason}) => resolve([...events, code, reason]);
    }));
    assert.deepEqual(result, ['echo hello', 3012, 'changed']);
    assert.deepEqual(closes, [[3011, 'original']]);
  });

  test(engine + ' routes an existing child frame and retires the route when it detaches', options, async t => {
    const {browser, page, baseURL, server} = await loopback(t, engine);
    await page.evaluate(() => new Promise(resolve => {
      const child = document.createElement('iframe');
      child.name = 'child';
      child.onload = resolve;
      child.src = '/child';
      document.body.appendChild(child);
    }));
    const closed = Promise.withResolvers();
    await page.routeWebSocket(url => url.pathname === '/child-socket', route => {
      route.onMessage(text => route.send(text));
      route.onClose(closed.resolve);
    });
    const frame = page.frame('child');
    const result = await frame.evaluate(() => new Promise(resolve => {
      const socket = new WebSocket('/child-socket');
      socket.onopen = () => socket.send('frame');
      socket.onmessage = event => resolve(event.data);
    }));
    assert.equal(result, 'frame');
    await page.evaluate(() => document.querySelector('iframe').remove());
    await closed.promise;
    const isolated = await browser.newPage({baseURL});
    await isolated.goto('/');
    server.once('connection', peer => peer.send('native'));
    assert.deepEqual(await exchange(isolated, '/child-socket', 'ignored'), ['native', true]);
  });
}
