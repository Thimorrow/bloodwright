// Only the disposable browser and HTTP server created by the reference
// worker are eligible. No application profile, CDP session or WebSocket
// for the regular BrowserServer is ever supplied to a page.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from './reference-ws.mjs';

export async function bindFixturePages(browser, origin, {host = '127.0.0.1', port = 0} = {}) {
  if (process.env.BLOOD_UPSTREAM_REFERENCE !== '1' || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) ||
      host !== '127.0.0.1' || port !== 0 || browser._connected || browser._remote)
    throw Error('Expected a local reference browser and its disposable fixture origin');
  const path = '/pages/' + randomUUID();
  const server = new WebSocketServer({host, port, path, maxPayload:8192, perMessageDeflate:false,
    verifyClient:({origin:source, req}) => source === origin && req.headers.host === host + ':' + server.address().port});
  await once(server, 'listening');
  let closing;
  const eligible = page => !page.isClosed() && page.url().startsWith(origin + '/');
  server.on('connection', socket => {
    socket.on('error', () => socket.terminate());
    const pages = new Map();
    async function dispatch({method, params}) {
      if (closing) throw Error('Binding closed');
      if (method === 'contexts' && params.browserName === browser.browserType().name()) {
        pages.clear();
        return browser.contexts().map(context => context.pages().filter(eligible).map(page => {
          const id = randomUUID();
          pages.set(id, page);
          return {id, url:page.url()};
        })).filter(group => group.length);
      }
      const page = pages.get(params.page);
      if (method !== 'click' || !page || !eligible(page)) throw Error('Unavailable page action');
      if (typeof params.selector !== 'string' || !/^[a-zA-Z][\w-]*(?:[.#][\w-]+)*$/.test(params.selector))
        throw Error('Expected a simple CSS selector');
      // Bind the action to this document. Navigation invalidates the element
      // handle, so a retry cannot click in a replacement document.
      const element = await page.$(params.selector);
      try {
        if (!element || !eligible(page) || closing || socket.readyState !== 1) throw Error('Element unavailable');
        await element.click({timeout:3000});
      } finally { await element?.dispose().catch(() => {}); }
    }
    let queue = Promise.resolve(), pending = 0;
    socket.on('message', data => {
      if (++pending > 64) return socket.terminate();
      queue = queue.then(async () => {
        if (closing || socket.readyState !== 1) return;
        const command = JSON.parse(data.toString());
        if (!Number.isSafeInteger(command?.id)) return socket.terminate();
        const reply = {id:command.id};
        try { reply.result = await dispatch(command); }
        catch { reply.error = 'Page action failed'; }
        if (socket.readyState === 1) socket.send(JSON.stringify(reply));
      }).catch(() => socket.terminate()).finally(() => { --pending; });
    });
  });
  return {
    endpoint:'ws://' + host + ':' + server.address().port + path,
    close() {
      return closing ??= new Promise(resolve => {
        for (const socket of server.clients) socket.terminate();
        server.close(resolve);
      });
    },
  };
}
