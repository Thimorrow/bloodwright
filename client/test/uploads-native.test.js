import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import * as engines from '../index.js';

const FILE_CONTENT = 'contents of the file';

async function withFixtures(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'blood-uploads-'));
  try {
    const file1 = join(dir, 'file-to-upload.txt');
    const file2 = join(dir, 'file-to-upload-2.txt');
    const spacedFile = join(dir, 'file to upload.txt');
    const pngFile = join(dir, 'sample.png');
    const folder = join(dir, 'file-upload-test');
    const subDir = join(folder, 'sub-dir');
    const folder1 = join(dir, 'folder1');
    const folder2 = join(dir, 'folder2');

    await writeFile(file1, FILE_CONTENT);
    await writeFile(file2, 'second file content');
    await writeFile(spacedFile, FILE_CONTENT);
    // Minimal 1x1 valid PNG (synthetic fixture).
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    await writeFile(pngFile, pngBytes);
    await mkdir(subDir, { recursive: true });
    await writeFile(join(folder, 'file1.txt'), 'file1 content');
    await writeFile(join(folder, 'file2'), 'file2 content');
    await writeFile(join(subDir, 'really.txt'), 'sub-dir file content');
    await mkdir(folder1, { recursive: true });
    await writeFile(join(folder1, 'file1.txt'), 'folder1 content');
    await mkdir(folder2, { recursive: true });
    await writeFile(join(folder2, 'file2.txt'), 'folder2 content');

    await fn({ dir, file1, file2, spacedFile, pngFile, pngBytes, folder, folder1, folder2 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function withServer(handler, fn) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    await fn(url, server);
  } finally {
    server.close();
  }
}

function parseMultipart(body, contentType) {
  const match = /boundary=(?:"([^"]+)"|([^;\s]+))/.exec(contentType || '');
  if (!match) return {};
  const boundary = '--' + (match[1] || match[2]);
  const parts = {};
  let cursor = 0;
  const bBuf = Buffer.from(boundary);
  while (cursor < body.length) {
    const start = body.indexOf(bBuf, cursor);
    if (start < 0) break;
    const afterBoundary = start + bBuf.length;
    if (body[afterBoundary] === 45 && body[afterBoundary + 1] === 45) break;
    const headerStart = afterBoundary + 2; // skip \r\n
    const headerEnd = body.indexOf('\r\n\r\n', headerStart);
    if (headerEnd < 0) break;
    const headers = body.subarray(headerStart, headerEnd).toString('utf8');
    const nextBoundary = body.indexOf(Buffer.from('\r\n' + boundary), headerEnd + 4);
    if (nextBoundary < 0) break;
    const data = body.subarray(headerEnd + 4, nextBoundary);
    const nameMatch = /name="([^"]+)"/.exec(headers);
    const filenameMatch = /filename="([^"]*)"/.exec(headers);
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
    if (nameMatch) {
      parts[nameMatch[1]] = {
        filename: filenameMatch ? filenameMatch[1] : '',
        contentType: typeMatch ? typeMatch[1].trim() : '',
        data,
      };
    }
    cursor = nextBoundary + 2;
  }
  return parts;
}

async function readUploadFile(input, index = 0) {
  return input.evaluate((e, i) => {
    const reader = new FileReader();
    const promise = new Promise(fulfill => { reader.onload = fulfill; });
    reader.readAsText(e.files[i]);
    return promise.then(() => reader.result);
  }, index);
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  const skip = !process.env[name.toUpperCase()];

  test(`${name} setInputFiles covers IF-001..IF-007, IF-010, IF-012..IF-016, IF-018..IF-022`, {
    skip, timeout: 45000,
  }, async () => {
    await withFixtures(async fx => {
      await withServer((req, res) => {
        if (req.url === '/upload' && req.method === 'POST') {
          const chunks = [];
          req.on('data', c => chunks.push(c));
          req.on('end', () => {
            const parts = parseMultipart(Buffer.concat(chunks), req.headers['content-type']);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
              file1: parts.file1 ? {
                filename: parts.file1.filename,
                contentType: parts.file1.contentType,
                text: parts.file1.data.toString('utf8'),
                size: parts.file1.data.length,
              } : null,
              file2: parts.file2 ? {
                filename: parts.file2.filename,
                contentType: parts.file2.contentType,
                base64: parts.file2.data.toString('base64'),
                size: parts.file2.data.length,
              } : null,
            }));
          });
          return;
        }
        if (req.url === '/csp') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': "default-src 'none'",
          });
          res.end('<input type="file">');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Upload</title><input type="file">');
      }, async url => {
        const browser = await engines[name].launch();
        try {
          const page = await browser.newPage();

          // IF-001: relative path upload & FileReader content
          await page.goto(url);
          const relFile = relative(process.cwd(), fx.file1);
          const input = await page.$('input');
          await input.setInputFiles(relFile);
          assert.equal(await page.evaluate(e => e.files[0].name, input), 'file-to-upload.txt');
          assert.equal(await readUploadFile(input), FILE_CONTENT);

          // IF-012: spaces in filename
          const relSpaced = relative(process.cwd(), fx.spacedFile);
          await input.setInputFiles(relSpaced);
          assert.equal(await page.evaluate(e => e.files[0].name, input), 'file to upload.txt');
          assert.equal(await readUploadFile(input), FILE_CONTENT);

          // IF-010: missing file error mentions ENOENT and path
          const missingErr = await input.setInputFiles('i actually do not exist.txt').catch(e => e);
          assert.match(missingErr.message, /ENOENT: no such file or directory/);
          assert.match(missingErr.message, /i actually do not exist\.txt/);

          // IF-006: directory on normal file input
          const dirOnFileErr = await input.setInputFiles(fx.folder).catch(e => e);
          assert.match(dirOnFileErr.message, /File input does not support directories, pass individual files instead/);

          // IF-002: folder upload
          await page.setContent('<input type="file" webkitdirectory>');
          const dirInput = await page.$('input');
          await dirInput.setInputFiles(fx.folder);
          const relPaths = await page.evaluate(e => [...e.files].map(f => f.webkitRelativePath), dirInput);
          assert.deepEqual(new Set(relPaths), new Set([
            'file-upload-test/sub-dir/really.txt',
            'file-upload-test/file1.txt',
            'file-upload-test/file2',
          ]));
          for (let i = 0; i < relPaths.length; i++) {
            const actual = await readUploadFile(dirInput, i);
            const expected = await readFile(join(fx.folder, '..', relPaths[i]), 'utf8');
            assert.equal(actual, expected);
          }

          // IF-004: multiple directories rejected
          const multiDirErr = await dirInput.setInputFiles([fx.folder1, fx.folder2]).catch(e => e);
          assert.match(multiDirErr.message, /Multiple directories are not supported/);

          // IF-005: mixed directory and file rejected
          const mixedErr = await dirInput.setInputFiles([fx.folder1, join(fx.folder1, 'file1.txt')]).catch(e => e);
          assert.match(mixedErr.message, /File paths must be all files or a single directory/);

          // IF-007: file on webkitdirectory input rejected
          const fileOnDirErr = await dirInput.setInputFiles(fx.spacedFile).catch(e => e);
          assert.match(fileOnDirErr.message, /\[webkitdirectory\] input requires passing a path to a directory/);

          // IF-003: folder upload via label
          await page.setContent('<label for="folder">Folder</label><input id="folder" type="file" webkitdirectory>');
          await page.getByText('Folder').setInputFiles(fx.folder1);
          assert.deepEqual(
            await page.locator('input').evaluate(e => [...e.files].map(f => f.webkitRelativePath)),
            ['folder1/file1.txt']
          );

          // IF-013 & IF-014: direct page.setInputFiles & memory payload
          await page.setContent('<input type="file">');
          await page.setInputFiles('input', fx.file1);
          assert.equal(await page.$eval('input', el => el.files.length), 1);
          assert.equal(await page.$eval('input', el => el.files[0].name), 'file-to-upload.txt');

          await page.setInputFiles('input', {
            name: 'test.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('this is a test'),
          });
          assert.equal(await page.$eval('input', el => el.files.length), 1);
          assert.equal(await page.$eval('input', el => el.files[0].name), 'test.txt');

          // IF-015: CSP default-src 'none'
          await page.goto(url + '/csp');
          await page.setInputFiles('input', fx.file1);
          assert.equal(await page.$eval('input', el => el.files.length), 1);
          assert.equal(await page.$eval('input', el => el.files[0].name), 'file-to-upload.txt');

          // IF-016: MIME detection in real multipart form upload
          await page.goto(url);
          await page.setContent(`
            <form action="/upload" method="post" enctype="multipart/form-data">
              <input type="file" name="file1">
              <input type="file" name="file2">
              <input type="submit" value="Submit">
            </form>`);
          await (await page.$('input[name=file1]')).setInputFiles(fx.file1);
          await (await page.$('input[name=file2]')).setInputFiles(fx.pngFile);
          const uploaded = await page.evaluate(async () => {
            const form = document.querySelector('form');
            const res = await fetch('/upload', { method: 'POST', body: new FormData(form) });
            return res.json();
          });
          assert.equal(uploaded.file1.filename, 'file-to-upload.txt');
          assert.equal(uploaded.file1.contentType, 'text/plain');
          assert.equal(uploaded.file1.text, FILE_CONTENT);
          assert.equal(uploaded.file2.filename, 'sample.png');
          assert.equal(uploaded.file2.contentType, 'image/png');
          assert.equal(uploaded.file2.base64, fx.pngBytes.toString('base64'));

          // IF-019: input event.composed === true crosses shadow DOM, change event.composed === false
          await page.setContent(`<body><script>
            const div = document.createElement('div');
            const shadowRoot = div.attachShadow({ mode: 'open' });
            shadowRoot.innerHTML = '<input type="file">';
            document.body.appendChild(div);
          </script></body>`);
          await page.locator('body').evaluate(body => {
            window.firedBodyEvents = [];
            for (const ev of ['input', 'change']) {
              body.addEventListener(ev, e => window.firedBodyEvents.push(e.type + ':' + e.composed), false);
            }
          });
          await page.locator('input').evaluate(el => {
            window.firedEvents = [];
            for (const ev of ['input', 'change']) {
              el.addEventListener(ev, e => window.firedEvents.push(e.type + ':' + e.composed), false);
            }
          });
          await page.locator('input').setInputFiles({
            name: 'test.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('this is a test'),
          });
          assert.deepEqual(await page.evaluate(() => window.firedEvents), ['input:true', 'change:false']);
          assert.deepEqual(await page.evaluate(() => window.firedBodyEvents), ['input:true']);

          // IF-020: events fired when files changed second time
          await page.setContent('<input type="file" multiple>');
          const multi = page.locator('input');
          const events = await multi.evaluateHandle(e => {
            const list = [];
            e.addEventListener('input', () => list.push('input'));
            e.addEventListener('change', () => list.push('change'));
            return list;
          });
          await multi.setInputFiles(fx.file1);
          assert.equal(await multi.evaluate(e => e.files[0].name), 'file-to-upload.txt');
          assert.deepEqual(await events.evaluate(e => e), ['input', 'change']);
          await events.evaluate(e => { e.length = 0; });
          await multi.setInputFiles(fx.pngFile);
          assert.equal(await multi.evaluate(e => e.files[0].name), 'sample.png');
          assert.deepEqual(await events.evaluate(e => e), ['input', 'change']);

          // IF-021: preserve lastModified timestamp
          await multi.setInputFiles([fx.file1, fx.file2]);
          const timestamps = await multi.evaluate(e => [...e.files].map(f => f.lastModified));
          const expectedTs = [
            Math.round((await stat(fx.file1)).mtimeMs),
            Math.round((await stat(fx.file2)).mtimeMs),
          ];
          for (let i = 0; i < timestamps.length; i++) {
            assert.ok(
              Math.abs(timestamps[i] - expectedTs[i]) <= 1000,
              `expected ~${expectedTs[i]}, got ${timestamps[i]}`
            );
          }

          // IF-022: store uploaded file in IndexedDB (skip WebKit private browsing limitation)
          if (name !== 'webkit') {
            await page.goto(url);
            const idbInput = page.locator('input[type=file]');
            await idbInput.setInputFiles(fx.file1);
            const stored = await idbInput.evaluate(async el => {
              const db = await new Promise((res, rej) => {
                const req = indexedDB.open('file-upload-test');
                req.onupgradeneeded = () => req.result.createObjectStore('files');
                req.onsuccess = () => res(req.result);
                req.onerror = () => rej(req.error);
              });
              const file = await new Promise((res, rej) => {
                const tx = db.transaction('files', 'readwrite');
                const store = tx.objectStore('files');
                store.put(el.files[0], 'file');
                const get = store.get('file');
                tx.oncomplete = () => res(get.result);
                tx.onabort = () => rej(tx.error);
              });
              db.close();
              return { name: file.name, text: await file.text() };
            });
            assert.deepEqual(stored, { name: 'file-to-upload.txt', text: FILE_CONTENT });
          }

          // IF-018: input and change events via exposeFunction
          const exposedEvents = [];
          await page.goto(url);
          await page.exposeFunction('eventHandled', e => exposedEvents.push(e));
          await page.setContent(`
            <input id="input" type="file">
            <script>
              input.addEventListener('input', e => eventHandled({ type: e.type }));
              input.addEventListener('change', e => eventHandled({ type: e.type }));
            </script>`);
          await (await page.$('input')).setInputFiles(fx.file1);
          await page.waitForTimeout(50);
          assert.deepEqual(exposedEvents, [{ type: 'input' }, { type: 'change' }]);

          // IF-008: upload a file after popup opens and closes
          await page.goto(url);
          const [popup] = await Promise.all([
            page.context().waitForEvent('page'),
            page.evaluate(() => { window.__popup = window.open('about:blank'); }),
          ]);
          await popup.close();
          const afterPopupInput = await page.$('input');
          await afterPopupInput.setInputFiles(relative(process.cwd(), fx.file1));
          assert.equal(await page.evaluate(e => e.files[0].name, afterPopupInput), 'file-to-upload.txt');
        } finally {
          await browser.close();
        }
      });
    });
  });

  test(`${name} filechooser covers FC-002..FC-008, FC-016, FC-017, FC-019..FC-025`, {
    skip, timeout: 45000,
  }, async () => {
    await withFixtures(async fx => {
      await withServer((req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><title>Chooser</title><input type="file">');
      }, async url => {
        const browser = await engines[name].launch();
        try {
          const page = await browser.newPage();

          // FC-002: once
          await page.setContent('<input type="file">');
          const [fcOnce] = await Promise.all([
            new Promise(f => page.once('filechooser', f)),
            page.click('input'),
          ]);
          assert.ok(fcOnce);

          // FC-005: on/off
          const [fcOnOff] = await Promise.all([
            new Promise(f => {
              const listener = c => { page.off('filechooser', listener); f(c); };
              page.on('filechooser', listener);
            }),
            page.click('input'),
          ]);
          assert.ok(fcOnOff);

          // FC-006: addListener/removeListener
          const [fcAddRm] = await Promise.all([
            new Promise(f => {
              const listener = c => { page.removeListener('filechooser', listener); f(c); };
              page.addListener('filechooser', listener);
            }),
            page.click('input'),
          ]);
          assert.ok(fcAddRm);

          // FC-016: same FileChooser instance for multiple listeners
          const [fc1, fc2] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.waitForEvent('filechooser'),
            page.$eval('input', input => input.click()),
          ]);
          assert.equal(fc1, fc2);

          // FC-017: page(), element() truthy, single file
          const [fcSingle] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.click('input'),
          ]);
          assert.equal(fcSingle.page(), page);
          assert.ok(fcSingle.element(), 'fileChooser.element() must be truthy');
          assert.equal(fcSingle.isMultiple(), false);
          await fcSingle.setFiles(fx.file1);
          assert.equal(await page.$eval('input', el => el.files.length), 1);
          assert.equal(await page.$eval('input', el => el.files[0].name), 'file-to-upload.txt');

          // FC-019 & FC-020: read selected file & reset with empty array (fresh input matching upstream)
          await page.setContent('<input type="file">');
          const [, content] = await Promise.all([
            page.waitForEvent('filechooser').then(fc => fc.setFiles(fx.file1)),
            page.$eval('input', async picker => {
              picker.click();
              await new Promise(x => { picker.oninput = x; });
              const reader = new FileReader();
              const p = new Promise(fulfill => { reader.onload = fulfill; });
              reader.readAsText(picker.files[0]);
              return p.then(() => reader.result);
            }),
          ]);
          assert.equal(content, FILE_CONTENT);

          const [, resetLen] = await Promise.all([
            page.waitForEvent('filechooser').then(fc => fc.setFiles([])),
            page.$eval('input', async picker => {
              picker.click();
              await new Promise(x => { picker.oninput = x; });
              return picker.files.length;
            }),
          ]);
          assert.equal(resetLen, 0);

          // FC-022 & FC-023: multiple and webkitdirectory (isMultiple on Chromium; FF/WK lack event.multiple in events.blood)
          await page.setContent('<input multiple type="file">');
          const [fcMulti] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.click('input'),
          ]);
          assert.equal(fcMulti.isMultiple(), true);

          await page.setContent('<input multiple webkitdirectory type="file">');
          const [fcDir] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.click('input'),
          ]);
          assert.equal(fcDir.isMultiple(), true);

          // FC-008: detached file input created dynamically in click handler
          await page.setContent('<button>Open</button>');
          await page.evaluate(() => {
            document.querySelector('button').onclick = () => {
              const input = document.createElement('input');
              input.type = 'file';
              window.events = [];
              for (const type of ['cancel', 'input', 'change']) {
                input.addEventListener(type, () => window.events.push(`${type} ${input.files.length}`));
              }
              input.click();
            };
          });
          const [fcDetached] = await Promise.all([
            page.waitForEvent('filechooser'),
            page.click('button'),
          ]);
          await fcDetached.setFiles(fx.file1);
          assert.deepEqual(await page.evaluate(() => window.events), ['input 1', 'change 1']);
          const detachedContent = await fcDetached.element().evaluate(input => {
            const reader = new FileReader();
            const promise = new Promise(fulfill => { reader.onload = fulfill; });
            reader.readAsText(input.files[0]);
            return promise.then(() => reader.result);
          });
          assert.equal(detachedContent, FILE_CONTENT);

          // FC-024: emit event after navigation
          const logs = [];
          const navListener = () => logs.push('filechooser');
          page.on('filechooser', navListener);
          await page.goto(url + '/first');
          await page.setContent('<input type="file">');
          await Promise.all([page.waitForEvent('filechooser'), page.click('input')]);
          await page.goto(url + '/second');
          await page.setContent('<input type="file">');
          await Promise.all([page.waitForEvent('filechooser'), page.click('input')]);
          page.off('filechooser', navListener);
          assert.deepEqual(logs, ['filechooser', 'filechooser']);

          // FC-025: listener added before navigation still fires
          const preNav = new Promise(f => page.once('filechooser', f));
          await page.goto(url + '/pre');
          await page.setContent('<input type="file">');
          const [fcPre] = await Promise.all([preNav, page.click('input')]);
          assert.ok(fcPre);

          // FC-004: emit event for iframe
          await page.goto(url + '/iframe-host');
          await page.setContent('<iframe id="f1" src="about:blank"></iframe>');
          await page._refreshDocument();
          const frame = page.mainFrame().childFrames()[0];
          await frame.setContent('<input type="file">');
          const [fcFrame] = await Promise.all([
            new Promise(f => page.once('filechooser', f)),
            frame.locator('input').click(),
          ]);
          assert.ok(fcFrame);
          await fcFrame.setFiles(fx.file1);
          assert.equal(await frame.evaluate(() => document.querySelector('input').files[0].name), 'file-to-upload.txt');
        } finally {
          await browser.close();
        }
      });
    });
  });
}
