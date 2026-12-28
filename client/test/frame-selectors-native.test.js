import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';
import { expect } from '../expect.js';

const pages = {
  '/': '<!doctype html><p>main</p>',
  '/form': `<!doctype html><style>body{margin:20px}</style>
    <button onclick="window.clicks=(window.clicks||0)+1;window.trusted=event.isTrusted">Send</button>
    <label><input type=checkbox id=box>Agree</label><input id=name><p class=item>one</p><p class=item>two</p>`,
  '/nested': '<!doctype html><section>middle</section><iframe name=inner src="{other}/form" width=400 height=300></iframe>',
  '/late': '<!doctype html><b>late</b>',
};

async function serve(t) {
  const server = createServer((req, res) => {
    const body = pages[req.url];
    if (body === undefined) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', 'text/html');
    // Alternate the two loopback origins, so every boundary is opaque.
    const {port} = server.address();
    const other = req.headers.host.startsWith('localhost') ? 'http://127.0.0.1:' + port : 'http://localhost:' + port;
    res.end(body.replaceAll('{other}', other));
  });
  server.listen(0);
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const {port} = server.address();
  return {home:'http://127.0.0.1:' + port, away:'http://localhost:' + port};
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' frame locators across origins', {skip: !process.env[name.toUpperCase()], timeout: 90000}, async t => {
    const {home, away} = await serve(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const embed = html => page.goto(home + '/').then(() => page.setContent(html));

    await t.test('acts and asserts through two opaque boundaries', async () => {
      await embed(`<div style="height:1500px"></div><iframe id=outer src="${away}/nested" width=500 height=400 style="border:7px solid"></iframe>`);
      const frame = page.frameLocator('#outer').frameLocator('[name=inner]');
      const button = frame.getByRole('button', {name:'Send'});
      await button.click();
      assert.deepEqual(await button.evaluate(() => [window.clicks, window.trusted]), [1, true]);
      await button.dblclick();
      assert.equal(await button.evaluate(() => window.clicks), 3);
      await frame.getByLabel('Agree').check();
      assert.equal(await frame.locator('#box').isChecked(), true);
      await frame.locator('#box').uncheck();
      await expect(frame.locator('#box')).not.toBeChecked();
      await frame.locator('#name').fill('Grüße "quoted"');
      await expect(frame.locator('#name')).toHaveValue('Grüße "quoted"');
      assert.equal(await frame.locator('#name').inputValue(), 'Grüße "quoted"');
      await expect(frame.locator('.item')).toHaveText(['one', 'two']);
      assert.equal(await frame.locator('.item').count(), 2);
      assert.equal(await frame.locator('missing').count(), 0);
      assert.deepEqual(await frame.locator('.item').evaluateAll(list => list.map(e => e.textContent)), ['one', 'two']);
      await assert.rejects(frame.locator('.item').click({timeout:1000}), /strict mode violation/);
    });

    await t.test('handles stay bound to the frame that owns them', async () => {
      const button = page.frameLocator('#outer').frameLocator('iframe').locator('button');
      const handle = await button.elementHandle();
      assert.equal(await handle.textContent(), 'Send');
      assert.equal(await handle.isVisible(), true);
      assert.equal(new URL((await handle.ownerFrame()).url()).pathname, '/form');
      const object = await button.evaluateHandle(node => ({text:node.textContent}));
      assert.deepEqual(await object.jsonValue(), {text:'Send'});
      // The callback outlives one driver command and is polled in its own frame.
      assert.equal(await button.evaluate(node => new Promise(r => setTimeout(() => r(node.localName), 120))), 'button');
      const clicks = await button.evaluate(() => window.clicks);
      await handle.click();
      assert.equal(await button.evaluate(() => window.clicks), clicks + 1);
      const input = await (await handle.ownerFrame()).$('#name');
      await input.fill('from handle');
      await input.press('End');
      await input.type('!');
      assert.equal(await input.inputValue(), 'from handle!');
      await input.evaluate(node => node.remove());
      await assert.rejects(input.fill('gone', {timeout:300}), /not attached/);
      await Promise.all([handle.dispose(), object.dispose(), input.dispose()]);
    });

    await t.test('a frame search reaches opaque frames and rejects ambiguity', async () => {
      const anywhere = page.frameLocator();
      await expect(anywhere.getByRole('button')).toHaveText('Send');
      await expect(anywhere.locator('section')).toHaveText('middle');
      await anywhere.getByRole('button').click();
      await page.evaluate(() => document.body.append(document.createElement('button')));
      const pattern = /matched elements in multiple frames/;
      await assert.rejects(anywhere.locator('button').count(), pattern);
      await assert.rejects(anywhere.locator('button').click({timeout:1000}), pattern);
      await assert.rejects(expect(anywhere.locator('button')).toHaveCount(2, {timeout:1000}), pattern);
    });

    await t.test('hidden owners hide every descendant document', async () => {
      const button = page.frameLocator('#outer').frameLocator('iframe').locator('button');
      const child = page.frames().find(f => f.url().endsWith('/form'));
      const style = value => page.evaluate(v => { document.querySelector('#outer').style.visibility = v; }, value);
      await style('hidden');
      assert.equal(await button.isVisible(), false);
      assert.equal(await child.isVisible('button'), false);
      await expect(button).toBeHidden();
      await button.waitFor({state:'hidden', timeout:2000});
      const clicks = await button.evaluate(() => window.clicks);
      await assert.rejects(button.click({timeout:400}), error => {
        assert.equal(error.name, 'TimeoutError');
        assert.match(error.message, /waiting for locator\('#outer'\)\.contentFrame\(\)/);
        assert.match(error.message, /element is inside a hidden frame, retrying/);
        return true;
      });
      assert.equal(await button.evaluate(() => window.clicks), clicks);
      const click = button.click();
      await style('visible');
      await click;
      assert.equal(await child.isVisible('button'), true);
      assert.equal(await button.evaluate(() => window.clicks), clicks + 1);
    });

    await t.test('an overlay in the parent document blocks the click', async () => {
      const button = page.frameLocator('#outer').frameLocator('iframe').locator('button');
      await page.evaluate(() => {
        const cover = document.createElement('div');
        cover.id = 'cover';
        cover.style = 'position:fixed;inset:0;z-index:9';
        document.body.append(cover);
      });
      const clicks = await button.evaluate(() => window.clicks);
      await assert.rejects(button.click({timeout:400}), /covered/);
      assert.equal(await button.evaluate(() => window.clicks), clicks);
      await page.evaluate(() => document.querySelector('#cover').remove());
      await button.click();
      assert.equal(await button.evaluate(() => window.clicks), clicks + 1);
    });

    await t.test('waiting survives attachment, navigation and replacement', async () => {
      await embed('<iframe src="about:blank"></iframe>');
      const late = page.frameLocator('iframe').locator('b');
      const change = async run => {
        const waits = Promise.all([late.waitFor({timeout:8000}), late.evaluate(e => e.textContent, null, {timeout:8000}),
          late.innerText({timeout:8000}), expect(late).toHaveText('late', {timeout:8000})]);
        await page.waitForTimeout(150);
        await page.evaluate(run.fn, run.arg);
        const [, text, inner] = await waits;
        assert.deepEqual([text, inner], ['late', 'late']);
      };
      await change({fn:url => { document.querySelector('iframe').src = url; }, arg:away + '/late'});
      await page.evaluate(url => { document.querySelector('iframe').src = url; }, home + '/form');
      await expect(late).toHaveCount(0);
      await change({arg:away + '/late', fn:url => {
        document.querySelector('iframe').remove();
        const frame = document.createElement('iframe');
        frame.src = url;
        document.body.append(frame);
      }});
      await page.evaluate(() => document.querySelector('iframe').remove());
      await expect(late).toBeHidden();
      assert.equal(await late.count(), 0);
      assert.equal(await late.isVisible(), false);
    });

    await t.test('a condition follows its element into a late frame', async () => {
      await embed('<p>empty</p>');
      const button = page.frameLocator('iframe').locator('button');
      const ready = button.waitForFunction(node => node.dataset.ready === 'yes', null, {timeout:8000});
      await page.waitForTimeout(100);
      await page.evaluate(url => {
        const frame = document.createElement('iframe');
        frame.src = url;
        document.body.append(frame);
      }, away + '/form');
      await button.evaluate(node => { setTimeout(() => { node.dataset.ready = 'yes'; }, 150); });
      await ready;
      await assert.rejects(button.waitForFunction(() => false, null, {timeout:200}), /Timeout 200ms/);
    });

    await t.test('timeouts are bounded and never repeat a callback', async () => {
      await embed(`<iframe src="${away}/form"></iframe>`);
      const frame = page.frameLocator('iframe');
      await expect(frame.locator('button')).toBeVisible();
      for (const run of [l => l.click({timeout:300}), l => l.evaluate(() => {}, null, {timeout:300}),
        l => l.elementHandle({timeout:300}), l => l.textContent({timeout:300}), l => l.inputValue({timeout:300})]) {
        const start = performance.now();
        await assert.rejects(run(frame.locator('missing')), error =>
          error.name === 'TimeoutError' && error.message.includes('Timeout 300ms exceeded') &&
          error.message.includes("waiting for locator('iframe').contentFrame().locator('missing')"));
        const elapsed = performance.now() - start;
        assert.ok(elapsed >= 290 && elapsed < 3000, 'elapsed ' + elapsed);
      }
      const attempts = await frame.locator('button').evaluate(() => {
        window.runs = (window.runs || 0) + 1;
        throw Error('Locator button matched no elements after 0 ms');
      }).then(() => null, () => frame.locator('button').evaluate(() => window.runs));
      assert.equal(attempts, 1);
    });

    await t.test('a page clock does not delay frame lookups', async () => {
      await page.evaluate(() => { window.setTimeout = window.requestAnimationFrame = () => 0; Date.now = () => 0; performance.now = () => 0; });
      await page.frameLocator('iframe').locator('button').click({timeout:4000});
      await assert.rejects(page.frameLocator('iframe').locator('missing').click({timeout:300}), /Timeout 300ms/);
    });
  });

  test(name + ' a stalled sibling request does not block inspection', {skip: !process.env[name.toUpperCase()], timeout: 30000}, async t => {
    const {home} = await serve(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const held = [];
    await page.route('**/stall', route => { held.push(route); });
    await page.goto(home + '/');
    await page.evaluate(() => { document.body.innerHTML = '<iframe src="/form"></iframe><iframe src="/stall"></iframe>'; });
    const start = performance.now();
    const button = page.frameLocator().locator('button');
    await expect(button).toBeVisible();
    await button.click();
    assert.ok(performance.now() - start < 4500);
    // A snapshot of the frame tree must not undo a concurrent commit.
    assert.deepEqual(page.frames().slice(1).map(f => f.url()), [home + '/form', 'about:blank']);
    await expect.poll(() => held.length).toBe(1);
    await held[0].fulfill({contentType:'text/html', body:'<i>done</i>'});
    await expect(page.frameLocator('iframe').nth(1).locator('i')).toHaveText('done');
  });
}

test('Chromium locator callbacks use the nested document global under a script policy',
  {skip: !process.env.CHROMIUM, timeout:30000}, async t => {
    const browser = await engines.chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<title>Outer</title><iframe srcdoc="<iframe></iframe>"></iframe>');
    await page.evaluate(() => {
      document.querySelector('iframe').contentDocument.querySelector('iframe').srcdoc =
        `<meta http-equiv="Content-Security-Policy" content="script-src 'none'">
         <title>Inner</title><button>OK</button><script>window.ran = true</script>`;
    });
    const button = page.frameLocator('iframe').frameLocator('iframe').locator('button');
    await button.waitFor();
    assert.deepEqual(await button.evaluate(el => [el.ownerDocument === document, document.title, !!window.ran]),
      [true, 'Inner', false]);
    assert.equal(await page.title(), 'Outer');
  });

test('scaled frame ancestors map element bounds and real pointer events to the same point',
  {skip: !process.env.CHROMIUM, timeout:30000}, async t => {
    const browser = await engines.chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<style>body{margin:0} section{transform:scale(.5,.75);transform-origin:top left}</style>
      <section><iframe width="400" height="240" style="border:4px solid;padding:4px"
        srcdoc="<button style='position:absolute;left:200px;top:80px;width:80px;height:40px'
          onclick='this.textContent=event.isTrusted'>Ready</button>"></iframe></section>`);
    const button = page.frameLocator('iframe').locator('button');
    const expected = {x:104, y:66, width:40, height:30};
    assert.deepEqual(await button.boundingBox(), expected);
    const handle = await button.elementHandle();
    try { assert.deepEqual(await handle.boundingBox(), expected); }
    finally { await handle.dispose(); }
    await button.click();
    assert.equal(await button.textContent(), 'true');
  });
