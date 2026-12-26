// Only the pinned page tests listed here contain non-loopback HTTP targets.
// A real, listening proxy refuses both ordinary HTTP and HTTPS tunnels.
// There is no forwarding, DNS lookup or connection to a remote destination.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const restricted = new Set(['page-event-request', 'page-request-fulfill'].map(name =>
  fileURLToPath(new URL('../.reference/playwright/tests/page/' + name + '.spec.ts', import.meta.url))));

export async function referenceProxy(specFile) {
  if (!restricted.has(specFile)) return;
  let httpProbe = false, httpsProbe = false;
  const proxy = createServer((request, response) => {
    if (request.url === 'http://blood-proxy.invalid/probe') httpProbe = true;
    request.resume();
    response.writeHead(403, {'Content-Length':'0', Connection:'close'}).end();
  });
  proxy.on('connect', (request, socket) => {
    if (request.url === 'blood-proxy.invalid:443') httpsProbe = true;
    socket.on('error', () => {});
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  return {
    port:proxy.address().port,
    async verify(browser) {
      // Fail before loading a spec's real URLs when either protocol bypasses
      // the proxy. The probes use the reserved .invalid top-level domain.
      const page = await browser.newPage();
      try {
        const response = await page.goto('http://blood-proxy.invalid/probe', {timeout:5000});
        if (!httpProbe || response?.status() !== 403) throw Error('HTTP proxy check failed');
        const blocked = await page.goto('https://blood-proxy.invalid/probe', {timeout:5000}).then(() => false, () => true);
        if (!httpsProbe || !blocked) throw Error('HTTPS proxy check failed');
      } finally { await page.close(); }
    },
    async close() {
      const stopped = new Promise(resolve => proxy.close(resolve));
      proxy.closeAllConnections();
      await stopped;
    },
  };
}
