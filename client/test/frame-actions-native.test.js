import { strict as assert } from 'node:assert';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' frame actions stay in the target document', {skip:!process.env[name.toUpperCase()], timeout:30000}, async t => {
    const form = '<input id=name><input type=checkbox id=flag><input type=file>' +
      '<div id=source onmousedown="window.dragged=true">start</div>' +
      '<div id=target onmouseup="window.dropped=true">end</div>' +
      '<select><option>a</option><option>b</option></select>' +
      '<button ondblclick="window.twice=true" onclick="window.clicked=true">Save</button>';
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'text/html');
      res.end(form);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage({hasTouch:true});
    for (const source of ['srcdoc=\'' + form + '\'', 'src="http://127.0.0.1:' + server.address().port + '/"']) {
      await page.setContent(form + '<iframe width=650 height=230 ' + source + '></iframe>');
      const child = page.frames()[1];
      await page.evaluate(() => {
        const sibling = document.createElement('iframe');
        sibling.srcdoc = '<input id=name>';
        document.body.prepend(sibling);
      });
      await child.fill('#name', 'Old');
      await child.press('#name', 'End');
      await child.press('#name', 'Backspace');
      assert.equal(await child.inputValue('#name'), 'Ol');
      await child.fill('#name', '');
      await child.focus('#name');
      assert.equal(await child.evaluate(() => document.activeElement.id), 'name');
      await child.type('#name', 'Frame');
      await child.blur('#name');
      assert.equal(await child.evaluate(() => document.activeElement.id), '');
      assert.equal(await child.inputValue('#name'), 'Frame');
      await child.check('#flag');
      assert.equal(await child.isChecked('#flag'), true);
      await child.uncheck('#flag');
      assert.equal(await child.isChecked('#flag'), false);
      await child.setChecked('#flag', true);
      assert.deepEqual(await child.selectOption('select', 'b'), ['b']);
      await child.setInputFiles('[type=file]', {name:'probe.txt', mimeType:'text/plain', buffer:Buffer.from('content')});
      assert.equal(await child.evaluate(() => document.querySelector('[type=file]').files[0].text()), 'content');
      await child.setInputFiles('[type=file]', []);
      assert.equal(await child.evaluate(() => document.querySelector('[type=file]').files.length), 0);
      await child.dragAndDrop('#source', '#target', {steps:5});
      assert.deepEqual(await child.evaluate(() => [window.dragged, window.dropped]), [true, true]);
      await child.hover('button');
      await child.tap('button', {timeout:3000});
      assert.equal(await child.evaluate(() => window.clicked), true);
      await child.evaluate(() => { window.clicked = false; });
      await child.dispatchEvent('button', 'click');
      assert.equal(await child.evaluate(() => window.clicked), true);
      await child.dblclick('button');
      assert.equal(await child.evaluate(() => window.twice), true);
      assert.deepEqual(await page.evaluate(() => [
        document.querySelector('#name').value, document.querySelector('#flag').checked,
        document.querySelector('select').value, window.clicked, window.twice, window.dragged, window.dropped,
        document.querySelector('[type=file]').files.length, document.querySelector('iframe').contentDocument.querySelector('#name').value,
      ]), ['', false, 'a', undefined, undefined, undefined, undefined, 0, '']);
      await page.setContent(form);
      await assert.rejects(child.focus('#name'), /detached/);
    }
  });
}
