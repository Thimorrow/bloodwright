import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engines from '../index.js';

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' drop delivers binary data, position and a single accepted event sequence', {
    skip: !process.env[name.toUpperCase()], timeout:20000,
  }, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.setContent('<style>body{margin:0}div{width:120px;height:80px}</style><div></div><p>ignore</p>');
    await page.evaluate(() => {
      window.events = [];
      for (const type of ['dragenter', 'dragover', 'drop', 'dragleave'])
        document.addEventListener(type, event => {
          window.events.push([type, event.clientX, event.clientY]);
          if (event.target.tagName !== 'DIV') return;
          event.preventDefault();
          if (type !== 'drop') return;
          window.payload = event.dataTransfer.files[0].arrayBuffer().then(buffer => Array.from(new Uint8Array(buffer)));
          window.text = event.dataTransfer.getData('text/plain');
        });
    });
    const data = {'text/plain':'Grüße'};
    const zone = page.locator('div');
    await zone.drop({files:{name:'binary.dat', mimeType:'application/octet-stream', buffer:Buffer.from([0,128,255])}, data},
      {position:{x:14, y:23}});
    assert.deepEqual(await page.evaluate(() => window.payload), [0,128,255]);
    assert.equal(await page.evaluate(() => window.text), 'Grüße');
    assert.deepEqual(await page.evaluate(() => window.events), ['dragenter','dragover','drop'].map(type => [type,14,23]));
    await assert.rejects(page.locator('p').drop({data}), /did not accept the drop/);
    assert.deepEqual(await page.evaluate(() => window.events.slice(-3).map(e => e[0])), ['dragenter','dragover','dragleave']);
    await assert.rejects(zone.drop({}), /At least one/);
    await assert.rejects(zone.drop({data:{'text/plain':12}}), /must be strings/);
    await assert.rejects(zone.drop({data}, {position:{x:Infinity,y:0}}), /finite/);
    const highlight = await zone.highlight({style:{backgroundColor:'red'}});
    await page.locator('p').highlight();
    await highlight.dispose();
    await highlight.dispose();
    await page.locator('p').hideHighlight();
    await page.close();
  });
}
