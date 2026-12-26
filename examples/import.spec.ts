import { test, expect } from '@playwright/test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

// The same spec runs with the Blood runner and with Playwright Test.
// All data is local, with a new loopback server and cookie jar per test.
async function withInbox(run: (url: string) => Promise<void>) {
  const saved: Array<{ name: string; text: string }> = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Set-Cookie': 'inbox=local; Path=/; HttpOnly; SameSite=Lax',
      });
      return res.end(`<!doctype html><meta charset="utf-8">
        <label>Datei <input type="file"></label><button>Importieren</button>
        <output></output>
        <script>
          const button = document.querySelector('button');
          const output = document.querySelector('output');
          button.onclick = async () => {
            const file = document.querySelector('input').files[0];
            const response = await fetch('/inbox', {
              method: 'POST', headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({name: file.name, text: await file.text()}),
            });
            output.textContent = response.ok ? 'Gespeichert: ' + file.name : 'Erneut versuchen';
          };
        </script>`);
    }
    if (req.url !== '/inbox') return res.writeHead(404).end();
    if (req.headers.cookie !== 'inbox=local') return res.writeHead(403).end();
    if (req.method === 'POST') {
      let body = '';
      for await (const chunk of req.setEncoding('utf8')) body += chunk;
      try { saved.push(JSON.parse(body)); }
      catch { return res.writeHead(400).end(); }
    }
    res.writeHead(req.method === 'POST' ? 201 : 200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(saved));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try { await run('http://127.0.0.1:' + (server.address() as AddressInfo).port); }
  finally { server.close(); server.closeAllConnections(); }
}

const file = { name: 'grüße.txt', mimeType: 'text/plain', buffer: Buffer.from('Hallo 🐝') };

test('importiert eine Datei und liest den Inhalt mit der Browsersitzung', async ({page, context, browser}) => {
  await withInbox(async url => {
    const home = await page.goto(url);
    expect(home?.status()).toBe(200);
    await page.getByLabel('Datei').setInputFiles(file);
    const [response] = await Promise.all([
      page.waitForResponse('**/inbox'),
      page.getByRole('button', {name:'Importieren'}).click(),
    ]);
    expect(response.status()).toBe(201);
    expect(response.request().postDataJSON()).toEqual({name:file.name, text:'Hallo 🐝'});
    await expect(page.getByRole('status')).toHaveText('Gespeichert: ' + file.name);
    const saved = await context.request.get(url + '/inbox');
    await expect(saved).toBeOK();
    expect(await saved.json()).toEqual([{name:file.name, text:'Hallo 🐝'}]);
    const other = await browser.newContext();
    try { expect((await other.request.get(url + '/inbox')).status()).toBe(403); }
    finally { await other.close(); }
  });
});

test('zeigt einen Serverfehler und speichert beim zweiten Versuch genau einmal', async ({page}) => {
  await withInbox(async url => {
    await page.goto(url);
    await page.route('**/inbox', route => route.fulfill({status:503, body:'offline'}), {times:1});
    const chooser = page.waitForEvent('filechooser');
    await page.getByLabel('Datei').click();
    await (await chooser).setFiles(file);
    const submit = page.getByRole('button', {name:'Importieren'});
    await submit.click();
    await expect(page.getByRole('status')).toHaveText('Erneut versuchen');
    await submit.click();
    await expect(page.getByRole('status')).toHaveText('Gespeichert: ' + file.name);
    const saved = await page.request.get(url + '/inbox');
    expect(await saved.json()).toHaveLength(1);
  });
});
