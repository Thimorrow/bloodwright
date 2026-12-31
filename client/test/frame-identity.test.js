import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip: !process.env[name.toUpperCase()], timeout: 30000};
  test(name + ' nested frame and handle identity survives sibling removal', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<iframe></iframe><iframe srcdoc="<iframe></iframe>"></iframe>');
    const [, sibling, parent, child] = page.frames();
    const element = await child.frameElement();
    const body = await child.evaluateHandle(() => document.body);
    assert.equal(await element.ownerFrame(), parent);
    assert.equal(await element.contentFrame(), child);
    assert.equal(await body.ownerFrame(), child);
    assert.equal(await body.evaluate(node => node.ownerDocument === document), true);
    assert.equal(await page.evaluate(({node}) => node === frames[1][0].document.body, {node:body}), true);
    assert.equal(await child.evaluate(node => node === window.frameElement, element), true);
    const object = await child.evaluateHandle(() => ({answer:42}));
    await assert.rejects(parent.evaluate(value => value, {object}), /only in the context/);
    const transfer = await child.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.setData('text/plain', 'frame value');
      document.body.ondrop = event => { window.dropText = event.dataTransfer.getData('text/plain'); };
      return transfer;
    });
    const target = page.frameLocator('iframe').nth(1).frameLocator('iframe').locator('body');
    await target.dispatchEvent('drop', {dataTransfer:transfer});
    assert.equal(await child.evaluate(() => window.dropText), 'frame value');
    const foreign = await page.evaluateHandle(() => new DataTransfer());
    await assert.rejects(target.dispatchEvent('drop', {dataTransfer:foreign}), /only in the context/);
    await Promise.all([transfer.dispose(), foreign.dispose()]);
    const detached = [];
    page.on('framedetached', frame => detached.push(frame));
    const waiting = child.waitForSelector('strong');
    await page.evaluate(() => document.querySelector('iframe').remove());
    assert.deepEqual(detached, [sibling]);
    assert.equal(page.frames()[1], parent);
    assert.equal(page.frames()[2], child);
    await child.evaluate(() => document.body.innerHTML = '<strong>result</strong>');
    const match = await waiting;
    assert.equal(await match.ownerFrame(), child);
    await match.dispose();
    const detachedWait = assert.rejects(child.waitForSelector('missing'), /Frame was detached/);
    assert.equal(await child.evaluate(value => value.answer, object), 42);
    assert.equal(await element.contentFrame(), child);
    await element.evaluate(node => node.remove());
    await detachedWait;
    await assert.rejects(child.frameElement(), /Frame has been detached/);
    assert.equal(await element.contentFrame(), null);
    assert.equal(await element.ownerFrame(), parent);
  });

  test(name + ' a nested cross-origin frame evaluates and polls in its own document', options, async t => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(req.url === '/outer' ? '<iframe name="inner" src="/inner"></iframe>' : '<!DOCTYPE html><title>inner</title><p data-n="9">text</p><input type=checkbox checked><input disabled value="original">');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const port = server.address().port;
    await page.goto('http://127.0.0.1:' + port);
    await page.setContent('<iframe src="http://localhost:' + port + '/outer"></iframe>');
    const [, parent, child] = page.frames();
    assert.equal(child.parentFrame(), parent);
    assert.equal(child.name(), 'inner');
    assert.equal(child.url(), 'http://localhost:' + port + '/inner');
    assert.equal(await child.title(), 'inner');
    assert.match(await child.content(), /^<!DOCTYPE html><html>/);
    assert.equal(await child.textContent('p'), 'text');
    assert.equal(await child.innerHTML('p'), 'text');
    assert.equal(await child.innerText('p'), 'text');
    assert.equal(await child.getAttribute('p', 'data-n'), '9');
    assert.equal(await child.getAttribute('p', 'missing'), null);
    assert.equal(await child.inputValue('input[disabled]'), 'original');
    assert.equal(await child.isHidden('missing'), true);
    assert.equal(await child.isVisible('p'), true);
    assert.equal(await child.isChecked('input:checked'), true);
    assert.equal(await child.isDisabled('input[disabled]'), true);
    assert.equal(await child.isEnabled('input:checked'), true);
    assert.equal(await child.isEditable('input[disabled]'), false);
    await page.evaluate(() => {
      document.querySelector('iframe').style.cssText =
        'position:absolute;left:40px;top:50px;border:3px solid;padding:2px';
    });
    await parent.evaluate(() => {
      document.querySelector('iframe').style.cssText =
        'position:absolute;left:20px;top:10px;border:2px solid';
    });
    await child.evaluate(() => {
      document.querySelector('p').style.cssText =
        'position:absolute;left:6px;top:7px;margin:0;width:50px;height:20px';
    });
    const paragraph = page.frameLocator('iframe').frameLocator('iframe').locator('p');
    const handle = await child.waitForSelector('p');
    const expected = {x:73, y:74, width:50, height:20};
    assert.deepEqual(await handle.boundingBox(), expected);
    assert.deepEqual(await paragraph.boundingBox(), expected);
    assert.deepEqual(await page.boundingBox(paragraph._selector), expected);
    await page.evaluate(() => document.querySelector('iframe').style.visibility = 'hidden');
    await paragraph.waitFor({state:'hidden'});
    assert.equal(await handle.isVisible(), false);
    assert.equal(await child.isVisible('p'), false);
    assert.equal(await paragraph.isVisible(), false);
    await page.evaluate(() => document.querySelector('iframe').style.visibility = 'visible');
    await paragraph.waitFor();
    assert.equal(await paragraph.isVisible(), true);
    await handle.dispose();
    await child.evaluate(() => {
      const host = document.createElement('div');
      host.attachShadow({mode:'open'}).innerHTML = '<strong>nested</strong>';
      document.body.append(host);
    });
    assert.doesNotMatch(await child.content(), /<strong>/);
    assert.match(await child.content({includeShadow:true}), /<template shadowrootmode="open"><strong>nested<\/strong>/);
    const owner = await child.frameElement();
    assert.equal(await owner.ownerFrame(), parent);
    assert.equal(await owner.contentFrame(), child);
    const body = await child.$('body');
    assert.equal(await body.ownerFrame(), child);
    const object = await child.evaluateHandle(() => new Promise(resolve => {
      setTimeout(() => resolve({path:location.pathname}), 40);
    }));
    assert.equal(await child.evaluate(value => value.path, object), '/inner');
    await assert.rejects(page.evaluate(node => node.innerHTML, body), /Unable to adopt/);
    assert.equal(await page.evaluate(() => location.pathname), '/');
  });

  test(name + ' sandboxed frames keep their children, handles and a quiet console', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const messages = [];
    page.on('console', message => messages.push(message.text()));
    await page.setContent('<iframe name="box" sandbox="allow-scripts" srcdoc="<iframe name=inner srcdoc=child></iframe>"></iframe>' +
      '<iframe name="late" srcdoc="<b>text</b>"></iframe>');
    await page.frame({name:'late'}).waitForSelector('b');
    // Waiting inside the sandboxed frames would itself read their parents.
    while (!page.frame({name:'inner'})) await page._refreshDocument();
    // Inspect the complete tree again after every frame has loaded.
    await page._refreshDocument();
    assert.ok(page.frames().some(frame => frame.name() === 'inner'));
    assert.deepEqual(messages, []);
    if (name === 'webkit') return;
    // The attribute applies to the next document, not to the loaded one.
    await page.evaluate(() => document.querySelector('[name=late]').setAttribute('sandbox', 'allow-scripts'));
    const text = await page.frame({name:'late'}).$('b');
    assert.equal(await page.evaluate(node => node.textContent, text), 'text');
  });

  test(name + ' page.evaluate skips frame tree refresh on static iframes', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(
      '<iframe name="one" srcdoc="<p>1</p>"></iframe>' +
      '<iframe name="two" srcdoc="<p>2</p>"></iframe>' +
      '<iframe name="three" srcdoc="<p>3</p>"></iframe>'
    );
    for (const frameName of ['one', 'two', 'three'])
      await page.frame({name:frameName}).waitForSelector('p');
    await page._refreshDocument();
    assert.equal(page.frames().length, 4);

    let frameTreeCalls = 0;
    const send = page._driver.send.bind(page._driver);
    page._driver.send = (method, params) => {
      if (method === 'frameTree') frameTreeCalls++;
      return send(method, params);
    };
    try {
      for (let i = 0; i < 10; i++) assert.equal(await page.evaluate(() => 1), 1);
      assert.equal(await page.evaluate(async () => 2), 2);
      assert.equal(await page.frame({name:'one'}).evaluate(() => 3), 3);
      assert.equal(frameTreeCalls, 0);

      await page.evaluate(() => {
        const frame = document.createElement('iframe');
        frame.name = 'four';
        frame.srcdoc = '<p>4</p>';
        document.body.append(frame);
      });
      assert.ok(frameTreeCalls > 0);
      assert.ok(page.frame({name:'four'}));
      assert.equal(page.frames().length, 5);

      await page.evaluate(() => document.querySelector('[name=four]').remove());
      assert.equal(page.frame({name:'four'}), null);
      assert.equal(page.frames().length, 4);
    } finally {
      page._driver.send = send;
    }

    await page.setContent('<iframe name="outer" srcdoc="<iframe name=inner srcdoc=&quot;<p>x</p>&quot;></iframe>"></iframe>');
    while (!page.frame({name:'inner'})) await page._refreshDocument();
    await page.frame({name:'inner'}).waitForSelector('p');
    await page._refreshDocument();
    frameTreeCalls = 0;
    page._driver.send = (method, params) => {
      if (method === 'frameTree') frameTreeCalls++;
      return send(method, params);
    };
    try {
      assert.equal(await page.frame({name:'outer'}).evaluate(() => 1), 1);
      assert.equal(frameTreeCalls, 0);
    } finally {
      page._driver.send = send;
    }
  });

  test(name + ' page.evaluate succeeds while iframes come and go', {...options, timeout: 60000}, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent(`<body></body><script>setInterval(() => {
      const f = document.createElement('iframe'); f.srcdoc = '<p>x</p>';
      document.body.append(f); setTimeout(() => f.remove(), 7) }, 5)</script>`);
    // Each evaluation waits for the busy page. On a loaded machine 300 of them can take over a minute.
    const end = performance.now() + 15000;
    for (let i = 0; i < 300 && performance.now() < end; i++) assert.equal(await page.evaluate(() => 1), 1);
  });

  test(name + ' surviving frame waitForFunction refreshes after earlier sibling vanishes', {...options, timeout: 30000}, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<iframe name="first" srcdoc="<p>1</p>"></iframe><iframe name="second" srcdoc="<p>2</p>"></iframe>');
    while (!page.frame({name:'second'})) await page._refreshDocument();
    const second = page.frame({name:'second'});
    assert.deepEqual(second._path, [1]);
    await page.evaluate(() => document.querySelector('iframe[name="first"]').remove());
    page._framesDirty = true;
    const handle = await second.waitForFunction(() => window.name);
    assert.equal(await handle.jsonValue(), 'second');
    await handle.dispose();
  });
}
