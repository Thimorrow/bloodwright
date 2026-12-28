import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '../index.js';

test('local reuse after reconnect recreates only a clean blank page for compatible contexts',
  {timeout:30000,skip:!process.env.CHROMIUM}, async t => {
    const server = await chromium.launchServer();
    const browsers = new Set();
    t.after(async () => {
      await Promise.allSettled([...browsers].map(browser=>browser.close()));
      await server.close();
    });
    async function connect() {
      const browser = await chromium.connect(server.wsEndpoint());
      browsers.add(browser);
      return browser;
    }
    const a = await connect();
    const first = await a._newContextForReuse({});
    assert.equal(first.pages().length,0);
    const page = await first.newPage();
    await page.setContent('<title>First</title>');
    await first.addCookies([{name:'example', value:'one',url:'http://127.0.0.1/'}]);
    await a.close();
    const b = await connect();
    assert.equal((await b.newContext()).pages().length,0);
    const next = await b._newContextForReuse({});
    assert.equal(next.pages().length,1);
    assert.equal(next.pages()[0].url(),'about:blank');
    assert.equal(await next.pages()[0].title(),'');
    assert.deepEqual(await next.cookies(),[]);
    const parallel = await connect();
    const fresh = await parallel._newContextForReuse({});
    assert.equal(fresh.pages().length,0);
    await fresh.newPage();
    await parallel.close();
    await b.close();
    const c = await connect();
    const incompatible = await c._newContextForReuse({locale:'fr-FR'});
    assert.equal(incompatible.pages().length,0);
  });
