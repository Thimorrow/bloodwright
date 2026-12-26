// Compile-time checks only. This file is not a test and never runs.
import { test, expect, type Page, type Download, type WebSocket, type ConsoleMessage } from '@playwright/test';

export async function checks(page: Page) {
  const custom = expect.extend({ toBeEven: (n: number) => ({ pass: n % 2 === 0 }) });
  const sync: void = custom(2).not.toBeEven();
  await expect(page.locator('p')).not.toHaveText(['a', /b/], { timeout: 1 });
  const later: Promise<void> = expect.poll(() => 1).toBe(1);
  await expect(Promise.reject(Error('x'))).rejects.toThrow('x');
  // @ts-expect-error A count is a number.
  await expect(page.locator('p')).toHaveCount('1');
  await page.exposeFunction('add', (a: number, b: number) => a + b);
  await page.exposeBinding('who', ({frame}) => frame.name());
  const callbacks = {double: (n: number) => n * 2};
  const doubled: number = await page.evaluate(({double}) => double(21), callbacks, {exposeFunctions:true});
  page.context().setDefaultNavigationTimeout(5000);
  page.context().once('weberror', err => err.location().column);
  page.context().once('framenavigated', frame => frame.url());
  page.once('dialog', async dialog => dialog.accept('ok'));
  await page.bringToFront();
  const script = await page.context().addInitScript(({double}) => double(21), callbacks, {exposeFunctions:true});
  await script.dispose();
  const binding = await page.context().exposeBinding('source', ({page}) => page.url());
  await binding.dispose();
  const frame = page.mainFrame();
  await frame.content({includeShadow:true});
  await frame.getAttribute('a', 'href');
  await frame.isChecked('input');
  await frame.waitForURL('**/results', {waitUntil:'commit'});
  await page.locator('div').evaluate((node, {double}) => double(node.childElementCount), callbacks, {exposeFunctions:true});
  await page.removeAllListeners('request', {behavior:'wait'});
  await page.requestGC();
  const message: ConsoleMessage = await page.waitForEvent('console', m => m.type() === 'log');
  page.once('pageerror', error => error.message);
  await page.route('**/save', route => route.fallback({method:'POST'}), {times:1});
  await page.waitForRequest(r => r.method() === 'POST');
  const response = await page.waitForResponse(r => r.status() === 201);
  const bytes: number = (await response.request().sizes()).responseBodySize;
  await expect(await page.request.get('/items')).toBeOK();
  await (await page.waitForEvent('filechooser')).element().waitForElementState('visible');
  const item = page.frameLocator('iframe').getByTestId('item');
  const box = page.frameLocator('iframe').getByRole('list');
  await item.dragTo(box, {steps: 3});
  await page.dragAndDrop('.source', '.target', {trial: true});
  await box.screenshot({mask: [item]});
  await (await item.elementHandle()).scrollIntoViewIfNeeded();
  await page.mainFrame().hover('button');
  const aria = await page.ariaSnapshotJSON({mode: 'ai'});
  if (typeof aria[0] !== 'string' && aria[0]?.ref)
    await page.getByRef(aria[0].ref).normalize();
  await (await page.$('input', {strict:true}))?.selectText();
  await page.context().clearCookies({name: /session/i});
  const socket: WebSocket = await page.waitForEvent('websocket', ws => ws.url().endsWith('/ws'));
  socket.on('close', ws => ws.isClosed()).once('socketerror', error => error.toUpperCase());
  socket.on('framesent', ({payload}) => typeof payload === 'string' ? payload : payload.readUInt8());
  const incoming = await socket.waitForEvent('framereceived', {predicate: async frame => frame.payload.length > 0});
  // @ts-expect-error Frame payloads can be binary.
  const text: string = incoming.payload;
  const download: Download = await page.waitForEvent('download', d => d.page() === page);
  page.context().once('download', d => d.suggestedFilename());
  await download.saveAs('copy.bin');
  const popup: Page = await page.waitForEvent('popup');
  const first: unknown = await (await popup.consoleMessages({ filter: 'all' }))[0].args()[0].jsonValue();
  return [sync, later, doubled, first, message.text(), bytes];
}

export function fixtureChecks() {
  test.use({hasTouch:true, locale:'de-DE', timezoneId:'Europe/Berlin', offline:true, navigationTimeout:2000});
  test('context and api', async ({request, context, page}) => {
    await context.setOffline(false);
    await page.locator('button').tap({trial:true});
    await page.tap('button', {position:{x:1,y:2}});
    await request.post('/upload', {multipart:new FormData()});
    await request.post('/file', {multipart:{file:new File(['ok'], 'name.txt')}});
  });
}
