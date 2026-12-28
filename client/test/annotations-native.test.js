import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from '../index.js';
import { ZipArchive } from '../har-zip.js';

test('dashboard captures successive pages, downloads marked PNGs and cancels CLI feedback', {timeout:45000}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'pwb-feedback-'));
  const env = {...process.env, PWTEST_DAEMON_SESSION_DIR:join(cwd, 'daemon'), PWTEST_SOCKETS_DIR:join(cwd, 'sockets'),
    PWTEST_CLI_GLOBAL_CONFIG:cwd};
  const main = fileURLToPath(new URL('../cli/main.js', import.meta.url));
  const cli = (...args) => promisify(execFile)(process.execPath, [main, ...args], {cwd, env, timeout:25000});
  const server = createServer((req, res) => res.writeHead(200, {'content-type':'text/html'}).end(
    req.url === '/two' ? '<title>Two</title><body bgcolor="green">' : '<title>One</title><body bgcolor="blue">'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await cli('show', '--kill');
    await cli('close');
    server.closeAllConnections();
    server.close();
    await rm(cwd, {force:true, recursive:true});
  });
  await mkdir(join(cwd, '.playwright'));
  const base = 'http://127.0.0.1:' + server.address().port;
  await cli('open', base);
  // Keep the green tab active in the CLI while selecting blue in the dashboard.
  await cli('tab-new', base + '/two');
  const {url} = JSON.parse((await cli('show', '--json')).stdout);
  const denied = await fetch(url + '/capture', {method:'POST', headers:{origin:base, 'content-type':'application/json'}, body:'{}'});
  assert.equal(denied.status, 403);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({acceptDownloads:true});
  await page.goto(url);
  await page.getByRole('option', {name:base + '/', exact:true}).click();
  await page.getByRole('button', {name:'Take screenshot'}).click();
  const done = () => page.getByRole('button', {name:'Done annotating'}).click();
  async function mark(text) {
    const canvas = page.locator('.annotate-modal-image');
    await canvas.waitFor();
    const {x, y, width, height} = await canvas.boundingBox();
    await page.mouse.move(x + width * .75, y + height * .75);
    await page.mouse.down();
    await page.mouse.move(x + width * .25, y + height * .25);
    await page.mouse.up();
    await page.locator('.annotations-textarea').fill(text);
    await page.locator('.annotations-textarea').press('Enter');
    await done();
  }
  await mark('first');
  await cli('tab-select', '0');
  await cli('goto', base + '/two');
  await page.locator('#take').click();
  await mark('second');
  await page.locator('.annotate-sidebar-feedback').fill('Review both');
  const [download] = await Promise.all([
    page.waitForEvent('download', {timeout:8000}),
    page.getByRole('button', {name:'Download ZIP'}).click(),
  ]);
  const archive = await ZipArchive.open(await download.path());
  assert.deepEqual(archive.names(), ['annotations-1.png', 'annotations-2.png', 'feedback.md']);
  const md = (await archive.read('feedback.md', 8192)).toString();
  assert.match(md, /Review both.*One @ .*first.*Two @ .*second/s);
  assert.match(md, /\[Screenshot 2\]\(annotations-2.png\)/);
  assert.match(md, /x: 32\d, y: 18\d, width: 64\d, height: 36\d/);
  const first = await archive.read('annotations-1.png', 1024*1024);
  const second = await archive.read('annotations-2.png', 1024*1024);
  // Inspect the downloaded pixels, independently of the editor's canvas.
  const pixels = bytes => page.evaluate(async png => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + png;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    const sample = x => [...ctx.getImageData(x, canvas.height / 2, 1, 1).data];
    return [sample(canvas.width / 2), sample(canvas.width / 4)];
  }, bytes.toString('base64'));
  assert.deepEqual(await pixels(first), [[0, 0, 255, 255], [229, 43, 67, 255]]);
  assert.deepEqual(await pixels(second), [[0, 128, 0, 255], [229, 43, 67, 255]]);
  const pending = cli('show', '--annotate');
  await done();
  await page.locator('#cancel').click();
  assert.match((await pending).stdout, /No annotations were submitted/);
});
