import { androidContextOptions } from './attachment.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { installEvents } from './events.js';

// Give the existing Blood CDP driver a single-use loopback WebSocket URL.
// Never forward an endpoint advertised by the app or expose an ADB TCP port.
export async function attachView(remote, chromium, timeout, contextOptions = {}) {
  const path = '/' + randomUUID();
  const server = createServer((_, response) => response.writeHead(404).end());
  let peer;
  function dispose() {
    server.close();
    server.closeAllConnections();
    peer?.destroy();
    remote.destroy();
  }
  remote.once('close', dispose);
  server.on('upgrade', (request, socket, head) => {
    if (peer || request.headers.origin !== undefined || request.url !== path || request.headers.upgrade?.toLowerCase() !== 'websocket')
      return socket.destroy();
    peer = socket;
    server.close();
    socket.on('error', dispose);
    socket.once('close', dispose);
    remote.write('GET /devtools/browser HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ' + request.headers['sec-websocket-key'] + '\r\n\r\n');
    if (head.length) remote.write(head);
    remote.pipe(socket).pipe(remote);
  });
  let browser;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const endpoint = 'ws://127.0.0.1:' + server.address().port + path;
    browser = await chromium.connectOverCDP(endpoint, {timeout, noDefaults:true, [androidContextOptions]:contextOptions});
    const context = browser.contexts()[0];
    const page = context?.pages()[0] ?? await context?.waitForEvent('page', {timeout});
    if (!page) throw Error('Android WebView has no page');
    browser.once('disconnected', dispose);
    return {browser, page};
  } catch (error) {
    dispose();
    await browser?.close();
    throw error;
  }
}

export function createView(adb, chromium, device, name, pid, pkg) {
  let connection;
  let closed = false;
  const view = {
    pid:() => pid,
    pkg:() => pkg,
    async page() {
      if (closed) throw Error('Android WebView closed');
      connection ??= adb.openView(name, device._timeout)
        .then(socket => attachView(socket, chromium, device._timeout))
        .catch(error => { connection = undefined; throw error; });
      const result = await connection;
      if (closed) throw Error('Android WebView closed');
      return result.page;
    },
  };
  installEvents(view);
  return {view, async close() {
    closed = true;
    view._emit('close');
    const result = await connection?.catch(() => undefined);
    await result?.browser.close();
  }};
}
