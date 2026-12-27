import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import * as engines from '../index.js';

// localhost and 127.0.0.1 are different sites. Chromium treats both as secure
// contexts, so Secure and Partitioned cookies work without a certificate.
test('third party and partitioned cookies survive export and import', {
  skip: !process.env.CHROMIUM, timeout: 60000,
}, async t => {
  let first, third;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html');
    if (req.url === '/set') {
      const where = req.headers.referer ? 'frame' : 'top';
      res.setHeader('set-cookie', [
        `${where}-partitioned=1; SameSite=None; Path=/; Secure; Partitioned`,
        `${where}-plain=1; SameSite=None; Path=/; Secure`,
      ]);
    }
    if (req.url === '/embed-set') return res.end(`<iframe src="${first}/set"></iframe>`);
    if (req.url === '/embed-read') return res.end(`<iframe src="${first}/read"></iframe>`);
    res.end((req.headers.cookie ?? '').split('; ').sort().join(' '));
  });
  server.listen(0);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  first = `http://localhost:${server.address().port}`;
  third = `http://127.0.0.1:${server.address().port}`;
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(first + '/set');
  await page.goto(third + '/embed-set');

  async function sent(target) {
    const page = await target.newPage();
    await page.goto(first + '/read');
    const top = await page.textContent('body');
    await page.goto(third + '/embed-read');
    const frame = await page.frameLocator('iframe').locator('body').textContent();
    await page.close();
    return { top, frame };
  }
  const expected = {
    top: 'frame-plain=1 top-partitioned=1 top-plain=1',
    frame: 'frame-partitioned=1 frame-plain=1 top-plain=1',
  };
  assert.deepEqual(await sent(context), expected);

  const cookies = await context.cookies();
  const keys = Object.fromEntries(cookies.map(c => [c.name, c.partitionKey]));
  assert.equal(keys['top-partitioned'], 'http://localhost');
  assert.equal(keys['frame-partitioned'], 'http://127.0.0.1');
  assert.equal(keys['top-plain'], undefined);

  const added = await browser.newContext();
  await added.addCookies(cookies);
  assert.deepEqual(await sent(added), expected);

  const restored = await browser.newContext({ storageState: await context.storageState() });
  assert.deepEqual(await sent(restored), expected);
});
