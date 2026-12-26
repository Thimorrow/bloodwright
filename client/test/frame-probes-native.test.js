import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' inspector reads use an existing frame and never wait for navigation or a dialog', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async t => {
    const server = createServer((req, res) => {
      res.writeHead(200, {'content-type':'text/html'}).end('<title>' + req.url + '</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage({baseURL});
    const frame = page.mainFrame();
    const read = expression => frame.nonStallingRawEvaluateInExistingMainContext(expression);
    await page.goto('/first');
    assert.deepEqual(await read('({ title: document.title, value: 3 * 7 })'), {title:'/first', value:21});
    assert.equal(await read('void 0'), undefined);
    await assert.rejects(read('throw new Error("broken evaluation")'), /broken evaluation|JavaScript exception/);

    await page.setContent('<title>host</title><iframe src="/child"></iframe>');
    const child = page.frames()[1];
    assert.equal(await child.nonStallingRawEvaluateInExistingMainContext('document.title'), '/child');
    assert.equal(await read('document.title'), 'host');

    let blocked;
    await page.route('**/abort', async route => {
      blocked = await read('document.title').catch(error => error);
      await route.abort();
    });
    await assert.rejects(page.goto('/abort'));
    assert.match(blocked.message, /currently attempting a navigation/);
    await page.goto('/second');
    assert.equal(await read('document.title'), '/second');
    await assert.rejects(child.nonStallingRawEvaluateInExistingMainContext('document.title'), /detached|context/);

    const opened = page.waitForEvent('dialog');
    const evaluation = page.evaluate(() => alert('hold'));
    const dialog = await opened;
    try {
      await assert.rejects(read('1'), /dialog prevents evaluation/);
    } finally { await dialog.dismiss(); }
    await evaluation;
    assert.equal(await read('document.title'), '/second');
  });
}

test('Chromium keeps a cross-process navigation, its body and inspector reads in the owning frame', {
  skip:!process.env.CHROMIUM, timeout:30000,
}, async t => {
  const held = Promise.withResolvers();
  const server = createServer((req, res) => {
    if (req.url === '/denied') return res.writeHead(200, {'X-Frame-Options':'DENY'}).end('blocked');
    if (req.url === '/held') return held.resolve(res);
    const child = req.url === '/parent' ? '<iframe src="http://localhost:' + server.address().port + '/child"></iframe>' : '';
    res.writeHead(200, {'content-type':'text/html'}).end('<title>' + req.url + '</title><body>' + child);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  const browser = await engines.chromium.launch({args:['--site-per-process']});
  t.after(() => browser.close());
  const context = await browser.newContext({baseURL});
  const page = await context.newPage();
  const other = await context.newPage();
  const inspector = await browser.newBrowserCDPSession();
  const seen = [];
  page.on('requestfinished', request => seen.push(request));
  let previous;
  for (const navigate of [() => page.goto('/parent'), () => page.reload()]) {
    const [response] = await Promise.all([page.waitForResponse('**/child'), navigate()]);
    const child = page.frames()[1];
    if (previous) assert.ok(previous.isDetached());
    previous = child;
    const {targetInfos} = await inspector.send('Target.getTargets', {filter:[{type:'iframe'}]});
    assert.ok(targetInfos.some(info => info.targetId === child._id && info.url === child.url()));
    assert.equal(response.frame(), child);
    assert.equal(await child.nonStallingRawEvaluateInExistingMainContext('document.title'), '/child');
    assert.match(await response.text(), /<title>\/child<\/title>/);
    assert.equal(seen.filter(request => request === response.request()).length, 1);
    const [inside, body] = await Promise.all([
      page.waitForResponse('**/inside'),
      child.evaluate(() => fetch('/inside').then(response => response.text())),
    ]);
    assert.equal(inside.frame(), child);
    assert.equal(await inside.text(), body);
    const request = inside.request();
    assert.ok(request._bodySession);
    await assert.rejects(browser._driver.run(() => browser._driver.send('network.body', {
      context:context._id, page:other._id, selector:request._bodySession, value:request._id,
    })), /belongs to another page/);
  }
  const child = page.frames()[1];
  await Promise.all([
    page.waitForRequest('**/held'),
    child.evaluate(() => { location.href = '/held'; }),
  ]);
  const reply = await held.promise;
  try {
    await assert.rejects(child.nonStallingRawEvaluateInExistingMainContext('1'), /attempting a navigation/);
  } finally { reply.writeHead(200, {'content-type':'text/html'}).end('<title>replacement</title>'); }
  await child.waitForURL('**/held');
  assert.equal(await child.nonStallingRawEvaluateInExistingMainContext('document.title'), 'replacement');

  const refusal = page.waitForEvent('console', message => /Refused to display.*X-Frame-Options/i.test(message.text()));
  await page.setContent('<iframe src="http://localhost:' + server.address().port + '/denied"></iframe>');
  assert.equal((await refusal).type(), 'error');
});
