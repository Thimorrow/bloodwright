import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

async function run(t, name, engine, source, env = process.env) {
  const dir = await mkdtemp(join(tmpdir(), 'blood-use-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/plain');
    if (req.url === '/login') res.setHeader('set-cookie', 'id=local;Path=/');
    res.end([req.url, req.headers['x-scope'], req.headers.cookie].join('|'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port;
  await writeFile(join(dir, name + '.spec.ts'), `
    import { test, expect } from '@playwright/test';
    import assert from 'node:assert/strict';
    test.use({contextOptions:{baseURL:${JSON.stringify(baseURL)}, extraHTTPHeaders:{'x-scope':'outer'}}});
    ${source}
  `);
  const {stdout} = await promisify(execFile)('./runner/runner', [
    '--json', '--reuse-browser', '--project', engine, dir,
  ], {env, timeout:30000});
  assert.deepEqual(JSON.parse(stdout).stats, {expected:2, unexpected:0, flaky:0});
}

test('standalone request fixture inherits options, isolates cookies and disposes after use', async t => {
  await run(t, 'request', 'chromium', `
    let previous;
    test('login', async ({ request }) => {
      previous = request;
      await request.get('/login');
      expect(await (await request.get('/check')).text()).toBe('/check|outer|id=local');
    });
    test.describe('isolated', () => {
      test.use({extraHTTPHeaders:{'x-scope':'inner'}});
      test('next', async ({ request }) => {
        await assert.rejects(previous.get('/check'), /disposed/);
        expect(await (await request.get('/check')).text()).toBe('/check|inner|');
      });
    });
  `, {...process.env, BLOOD_DRIVER:'/missing/browser-driver'});
});

for (const name of ['chromium','firefox','webkit']) {
  test(name + ' context options and nested test.use apply to the real page fixture', {
    skip: !process.env[name.toUpperCase()],
  }, async t => {
    await run(t, 'page', name, `
      test.describe('inner', () => {
        test.use({extraHTTPHeaders:{'x-scope':'inner'}, hasTouch:true, locale:'de-DE', timezoneId:'Europe/Berlin', userAgent:'Blood test', offline:true, navigationTimeout:50});
        test('override', async ({page, context}) => {
          expect(await page.evaluate(() => navigator.onLine)).toBe(false);
          await context.setOffline(false);
          await page.goto('/nested', {timeout:5000});
          expect(await page.evaluate(() => navigator.language)).toBe('de-DE');
          expect(await page.evaluate(() => navigator.userAgent)).toBe('Blood test');
          expect(await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('Europe/Berlin');
          await page.locator('body').tap({trial:true});
          await expect(page.locator('body')).toHaveText('/nested|inner|');
          await assert.rejects(page.waitForURL('**/missing'), /Timeout 50ms exceeded/);
        });
      });
      test('outer', async ({page, baseURL}) => {
        await page.goto('/outer');
        expect(page.url()).toBe(baseURL + '/outer');
        await expect(page.locator('body')).toHaveText('/outer|outer|');
      });
    `);
  });
}
