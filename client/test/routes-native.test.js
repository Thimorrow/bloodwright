import { test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { runInNewContext } from 'node:vm';
import * as engines from '../index.js';

for (const name of ['chromium','firefox','webkit']) {
  test(name + ' removing routes preserves pending decisions and releases navigation on close', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async t => {
    const requests = [];
    const server = createServer((req,res) => {
      requests.push(req.url);
      res.writeHead(200, {'content-type':'text/html'}).end('original');
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => server.close());
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage({baseURL:'http://127.0.0.1:' + server.address().port});
    await assert.rejects(page.route('/unmatched{', () => {}), /unmatched '\{'/);
    await page.route('/{home,start}', route => route.fulfill({body:'home',contentType:'text/html'}));
    const held = Promise.withResolvers();
    const pattern = runInNewContext('/home$/g');
    await page.route(pattern, route => held.resolve(route));
    const navigation = page.goto('/home');
    const route = await held.promise;
    await page.unroute(/home$/g);
    await route.fallback();
    assert.equal(await (await navigation).text(), 'home');

    const pending = [];
    const both = Promise.withResolvers();
    await page.route('**/data/*', route => {
      pending.push(route);
      if (pending.length === 2) both.resolve();
    });
    const bodies = page.evaluate(() => Promise.all(['/data/a','/data/b'].map(url => fetch(url).then(r => r.text()))));
    await both.promise;
    let removed = false;
    const removal = page.unrouteAll({behavior:'wait'}).then(() => removed = true);
    await pending[0].fulfill({body:'mocked'});
    assert.equal(removed, false);
    await pending[1].fulfill({body:'mocked'});
    await removal;
    assert.deepEqual(await bodies, ['mocked','mocked']);
    assert.ok(!requests.some(url => url.startsWith('/data/')));

    // A caller can keep a form navigation paused and inspect it after the
    // click. Neither favicon requests nor the retained POST reach the server.
    const submitted = Promise.withResolvers();
    await page.route('/submit', route => submitted.resolve(route));
    const favicons = requests.filter(url => url === '/favicon.ico').length;
    assert.equal(await page.evaluate(() => fetch('/favicon.ico').then(() => true, () => false)), false);
    assert.equal(requests.filter(url => url === '/favicon.ico').length, favicons);
    await page.setContent('<form action="/submit" method="post"><input name="name" value="Ada"><button>send</button></form>');
    const [post] = await Promise.all([submitted.promise, page.click('button', {noWaitAfter:true})]);
    assert.equal(post.request().method(), 'POST');
    assert.equal(post.request().postData(), 'name=Ada');
    await Promise.all([page.waitForURL('/submit'), post.fulfill({contentType:'text/html', body:'<title>accepted</title>'})]);
    assert.equal(await page.title(), 'accepted');
    assert.ok(!requests.includes('/submit'));
    await page.unrouteAll();

    const failures = [];
    page.on('requestfailed', request => failures.push(request));
    await page.route('/offline', route => route.abort('internetdisconnected'));
    await assert.rejects(page.goto('/offline'), /Navigation failed/);
    assert.equal(failures.length, 1);
    assert.ok(failures[0].url().endsWith('/offline'));
    assert.ok(failures[0].failure().errorText);

    const blocked = Promise.withResolvers();
    await page.route('**/blocked', route => blocked.resolve(route));
    const rejected = assert.rejects(page.goto('/blocked'));
    const retained = await blocked.promise;
    await page.close();
    await rejected;
    await retained.continue();
    assert.equal(failures.filter(request => request.url().endsWith('/offline')).length, 1);
    assert.ok(!requests.includes('/blocked'));
  });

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

for (const authenticated of [false, true]) {
  const mode = authenticated ? 'with HTTP credentials' : 'without HTTP credentials';
  test('Chromium releases held navigations and XHRs before an ignored handler finishes ' + mode, {
    skip:!process.env.CHROMIUM, timeout:30000,
  }, async t => {
    let challenged = false;
    const server = createServer((req, res) => {
      if (authenticated && req.url === '/held' && req.headers.authorization !== 'Basic ' + Buffer.from('local:test').toString('base64')) {
        challenged = true;
        return res.writeHead(401, {'www-authenticate':'Basic realm="local"'}).end();
      }
      res.writeHead(200, {'content-type':'text/html'}).end('<title>ok</title>');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const baseURL = 'http://127.0.0.1:' + server.address().port;
    const browser = await engines.chromium.launch();
    t.after(() => browser.close());
    const httpCredentials = authenticated ? {username:'local', password:'test'} : undefined;
    const context = await browser.newContext({baseURL, httpCredentials});
    const page = await context.newPage();
    for (const owner of [context, page]) {
      for (const kind of ['document', 'xhr']) {
        const started = Promise.withResolvers();
        const release = Promise.withResolvers();
        const retired = Promise.withResolvers();
        let extra = 0;
        await owner.route('**/held', route => { ++extra; return route.abort(); });
        await owner.route('**/held', async route => {
          started.resolve(route.request().resourceType());
          await release.promise;
          retired.resolve();
          throw Error('ignored after removal');
        });
        const action = kind === 'document' ? page.goto('/held').then(r => r.status()) :
          page.evaluate(() => new Promise((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open('GET', '/held');
            xhr.onload = () => resolve(xhr.status);
            xhr.onerror = () => reject(Error('XHR failed'));
            xhr.send();
          }));
        try {
          assert.equal(await started.promise, kind);
          // The handler cannot release the request until this returns.
          const [, status] = await Promise.all([owner.unrouteAll({behavior:'ignoreErrors'}), action]);
          assert.equal(status, 200);
          assert.equal(page._routeCancellations.size, 0, 'ignored handler must not leave a live route timer');
        } finally { release.resolve(); }
        await retired.promise;
        assert.equal((await page.goto('/next')).status(), 200);
        assert.equal(extra, 0);
      }
    }
    assert.equal(challenged, authenticated);
  });
}

test('Chromium routes can wait for page actions and inspect the resulting DOM', {
  skip:!process.env.CHROMIUM, timeout:15000,
}, async t => {
  const browser = await engines.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({baseURL:'http://127.0.0.1:8080'});
  await page.route('**/form', route => route.fulfill({contentType:'text/html',
    body:'<input oninput="window.reply = fetch(\'/save\').then(r => r.text())"><button>ready</button>'}));
  const started = Promise.withResolvers();
  await page.route('**/save', async route => {
    started.resolve();
    await page.locator('button').click();
    await route.fulfill({body:await page.inputValue('input')});
  });
  await page.goto('/form');
  await page.fill('input', 'draft');
  await started.promise;
  assert.equal(await page.evaluate(() => window.reply), 'draft');
  const held = Promise.withResolvers();
  await page.route('**/events', () => held.resolve());
  await page.evaluate(() => { void fetch('/events').catch(() => {}); });
  await held.promise;
  await page.close();
  assert.equal(page._routeCancellations.size, 0);
});
