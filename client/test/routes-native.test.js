import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import * as engines from '../index.js';

for (const name of ['chromium','firefox','webkit']) {
  test(name + ' page and context routing, native overrides and fulfillment', {
    skip: !process.env[name.toUpperCase()], timeout: 30000,
  }, async t => {
    const requests = [];
    const server = createServer(async (req,res) => {
      if (req.url === '/favicon.ico') return res.writeHead(204).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({url:req.url, method:req.method, headers:req.headers, body:Buffer.concat(chunks)});
      if (req.url === '/redirect') return res.writeHead(302,{location:'/end'}).end();
      res.writeHead(200, {'content-type':'text/html', 'x-source':'server'});
      res.end('original');
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => server.close());
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({baseURL});
    const first = await context.newPage();
    const calls = [];
    await context.route('/item', route => { calls.push('context'); return route.fulfill({body:'context'}); });
    const second = await context.newPage();
    await context.route('**/item', route => { calls.push('once'); return route.fallback(); }, {times:1});
    const removed = () => assert.fail('removed handler ran');
    await first.route(/item$/i,removed);
    await first.route('**/item', async route => {
      calls.push('page');
      await first.unroute(/item$/i,removed);
      await route.fallback();
    });
    assert.equal(await (await first.goto('/item')).text(),'context');
    assert.equal(await (await second.goto('/item')).text(),'context');
    assert.deepEqual(calls,['page','once','context','context']);
    await first.unrouteAll();
    await second.route('/item', route => route.fulfill({body:'page'}));
    await context.unrouteAll();
    assert.equal(await (await second.goto('/item')).text(),'page');
    assert.equal(await (await first.goto('/item')).text(),'original');
    assert.deepEqual(requests.map(r => r.url),['/item']);

    let routed;
    await context.route('/echo', route => { routed = route.request(); return route.continue(); });
    const payload = Buffer.from([0,1,255,3]);
    await first.route('/rewrite', route => route.fallback({
      url:baseURL + '/echo', method:'PATCH', postData:payload,
      headers:{'x-forward':'yes',host:'invalid',trailer:'no'},
    }));
    const [request, result] = await Promise.all([
      first.waitForRequest('**',{timeout:3000}),
      first.evaluate(() => fetch('/rewrite',{method:'POST',body:'before'}).then(r => r.text())),
    ]);
    assert.equal(result,'original');
    assert.equal(request,routed);
    assert.deepEqual(request.postDataBuffer(),payload);
    assert.equal(request.url(),baseURL + '/echo');
    const sent = requests.at(-1);
    assert.equal(sent.method,'PATCH');
    assert.equal(sent.url,'/echo');
    assert.equal(sent.headers.host,new URL(baseURL).host);
    assert.equal(sent.headers.trailer,undefined);
    assert.equal(sent.headers['x-forward'],'yes');
    assert.deepEqual(sent.body,payload);

    await context.route('/redirect', async route => {
      await context.addCookies([{url:baseURL,name:'fresh',value:'yes'}]);
      await route.continue({headers:{...route.request().headers(),'x-trace':'yes',cookie:'wrong=value'}});
    });
    const end = await first.goto('/redirect');
    assert.equal(end.url(),baseURL + '/end');
    assert.equal(requests.at(-1).headers.cookie,'fresh=yes');
    assert.equal(requests.at(-1).headers['x-trace'],'yes');
    await context.route('/api', async route => {
      const response = await route.fetch();
      assert.equal(response.headers()['x-source'],'server');
      await route.fulfill({response, contentType:'text/html', body:'changed'});
      await assert.rejects(route.continue(),/already handled/);
    });
    const response = await first.goto('/api');
    assert.equal(response.headers()['x-source'],'server');
    assert.equal(await response.text(),'changed');
    assert.equal(await first.evaluate(() => document.body.textContent),'changed');
    assert.equal(requests.filter(r => r.url === '/api').length,1);
    assert.equal(requests.at(-1).headers.cookie,'fresh=yes');

    await first.route('/popup', () => assert.fail('popup inherited opener page rules'));
    await context.route('/popup', async route => {
      const response = await route.fetch();
      await route.fulfill({response, body:'popup override'});
    });
    await first.setContent('<a target="_blank" href="/popup">open</a>');
    const [popup] = await Promise.all([first.waitForEvent('popup'), first.getByText('open').click()]);
    await popup.waitForLoadState();
    assert.equal(await popup.locator('body').innerText(),'popup override');
    assert.equal(requests.filter(r => r.url === '/popup').length,1);
  });
}
