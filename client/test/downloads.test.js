import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { buffer } from 'node:stream/consumers';
import * as engines from '../index.js';

const payload = Buffer.from(Array.from({length:65536}, (_, i) => i % 256));

async function setup(t, name) {
  const root = await mkdtemp(join(tmpdir(), 'blood-download-test-'));
  const server = createServer((req, res) => {
    res.writeHead(200, {
      ...(req.url === '/coop' ? {'Cross-Origin-Opener-Policy':'same-origin'} : {}),
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="example.bin"',
    });
    if (req.url === '/stall') res.write(payload);
    else res.end(payload);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    // WebKit can briefly retain a file handle after browser shutdown on Windows.
    await rm(root, {recursive:true, force:true, maxRetries:5});
  });
  const dir = join(root, 'downloads');
  const browser = await engines[name].launch({downloadsPath:relative(process.cwd(), dir)});
  return {browser, dir, root, url:'http://127.0.0.1:' + server.address().port};
}

async function clickDownload(page, url, target = '') {
  await page.setContent(`<a href="${url}" ${target}>Download</a>`);
  const [download] = await Promise.all([
    page.waitForEvent('download', {timeout:5000, predicate:d => d.url() === url}),
    page.click('a', {timeout:5000}),
  ]);
  return download;
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[name.toUpperCase()], timeout:45000};

  test(name + ' recreates a download directory which was removed', options, async t => {
    const {browser, dir, url} = await setup(t, name);
    try {
      await (await browser.newContext()).close();
      await rm(dir, {recursive:true, force:true});
      const page = await browser.newPage();
      const download = await clickDownload(page, url + '/first');
      assert.ok((await readFile(await download.path())).length);
    } finally { await browser.close(); }
  });

  test(name + ' download events, binary copies, stream and context isolation', options, async t => {
    const {browser, dir, root, url} = await setup(t, name);
    try {
      const first = await browser.newContext();
      const page = await first.newPage();
      const other = await browser.newPage();
      const events = [];
      page.on('download', download => events.push(download));
      const [a, b, observed] = await Promise.all([
        clickDownload(page, url + '/first'),
        clickDownload(other, url + '/second'),
        first.waitForEvent('download', {timeout:5000}),
      ]);
      assert.equal(events.length, 1);
      assert.equal(events[0], a);
      assert.equal(a, observed);
      assert.equal(a.page(), page);
      assert.equal(b.page(), other);
      assert.equal(a.suggestedFilename(), 'example.bin');
      const [path, secondPath] = await Promise.all([a.path(), b.path()]);
      assert.equal(dirname(dirname(path)), dir);
      assert.notEqual(dirname(path), dirname(secondPath));
      assert.notEqual(basename(path), a.suggestedFilename());
      const directory = await stat(dirname(path));
      assert.ok(directory.isDirectory());
      if (process.platform !== 'win32') assert.equal(directory.mode & 0o077, 0);
      // A stale or forged handle must not let one context delete another's file.
      await assert.rejects(browser._driver.run(() => browser._driver.send('download.delete', {
        context:other.context()._id, selector:basename(path),
      })), /another context/);
      assert.deepEqual(await readFile(path), payload);
      assert.deepEqual(await buffer(await a.createReadStream()), payload);
      await a.cancel();
      assert.equal(await a.failure(), null);
      await page.close();
      const copy = join(root, 'nested', 'copy.bin');
      await a.saveAs(copy);
      await writeFile(copy, 'overwrite me');
      await a.saveAs(copy);
      assert.equal(await a.path(), path);
      await first.close();
      await assert.rejects(stat(dirname(path)), {code:'ENOENT'});
      await assert.rejects(a.path(), /closed/);
      assert.deepEqual(await readFile(copy), payload);
      assert.deepEqual(await readFile(secondPath), payload);
      await b.delete();
      await b.delete();
      await assert.rejects(stat(secondPath), {code:'ENOENT'});
      await assert.rejects(b.saveAs(copy), /closed/);
      await other.close();
      assert.deepEqual(await readdir(dir), []);
    } finally { await browser.close(); }
  });

  test(name + ' disabled downloads, cancellation and close while awaiting bytes', options, async t => {
    const {browser, dir, root, url} = await setup(t, name);
    try {
      const deny = await browser.newPage({acceptDownloads:false});
      const denied = await clickDownload(deny, url + '/denied');
      assert.match(await denied.failure(), /acceptDownloads/);
      await assert.rejects(denied.path(), /acceptDownloads: true/);
      await assert.rejects(denied.saveAs(join(root, 'denied')), /acceptDownloads: true/);
      await deny.close();

      const page = await browser.newPage();
      const pending = await clickDownload(page, url + '/stall');
      await Promise.all([
        assert.rejects(pending.path(), /canceled/),
        assert.rejects(pending.saveAs(join(root, 'partial')), /canceled/),
        pending.cancel(),
      ]);
      assert.equal(await pending.failure(), 'canceled');
      const another = await clickDownload(page, url + '/stall');
      await Promise.all([
        assert.rejects(another.path(), /closed|canceled/),
        assert.rejects(another.saveAs(join(root, 'partial')), /closed|canceled/),
        page.context().close(),
      ]);
      await assert.rejects(stat(join(root, 'partial')), {code:'ENOENT'});
      assert.deepEqual(await readdir(dir), []);
    } finally { await browser.close(); }
  });

  test(name + ' navigation, new window, blob and browser cleanup', options, async t => {
    const {browser, dir, url} = await setup(t, name);
    try {
      const page = await browser.newPage();
      await page.setContent('<button onclick="window.mods=[event.altKey,event.shiftKey]">Check</button>');
      await page.keyboard.down('ShiftRight');
      await page.locator('button').click({modifiers:['Alt']});
      assert.deepEqual(await page.evaluate(() => window.mods), [true, false]);
      await page.click('button');
      assert.deepEqual(await page.evaluate(() => window.mods), [false, true]);
      await page.keyboard.up('ShiftRight');
      const [navigation] = await Promise.all([
        page.waitForEvent('download', {timeout:5000}),
        assert.rejects(page.goto(url + '/navigation'), /Download is starting/),
      ]);
      assert.deepEqual(await readFile(await navigation.path()), payload);
      const [coop] = await Promise.all([
        page.waitForEvent('download', {timeout:5000}),
        assert.rejects(page.goto(url + '/coop'), /Download is starting/),
      ]);
      assert.deepEqual(await readFile(await coop.path()), payload);
      const popup = await clickDownload(page, url + '/new', 'target="_blank"');
      assert.equal(popup.page(), page);
      assert.deepEqual(await readFile(await popup.path()), payload);
      await page.setContent('<a download="file.txt">Download</a>');
      await page.evaluate(() => {
        document.querySelector('a').href = URL.createObjectURL(new Blob(['hello']));
      });
      const [blob] = await Promise.all([page.waitForEvent('download', {timeout:5000}), page.click('a')]);
      assert.equal(blob.suggestedFilename(), 'file.txt');
      assert.equal(await readFile(await blob.path(), 'utf8'), 'hello');
      await writeFile(join(dir, 'unrelated'), 'keep');
    } finally { await browser.close(); }
    assert.deepEqual(await readdir(dir), ['unrelated']);
  });
}
