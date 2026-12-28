// Compile-time checks only. This file is not a test and never runs.
import { defineConfig, type FullConfig, test, expect, request, mergeExpects, type Page, type Download, type WebSocket, type ConsoleMessage } from '@playwright/test';

import { _android, type AndroidDevice, type AndroidWebView } from '@playwright/test';

export async function checks(page: Page) {
  await page.context().clock.install({time: new Date(0)});
  await page.clock.runFor('00:01');
  await page.routeWebSocket('**/events', socket => {
    const backend = socket.connectToServer();
    socket.onMessage(message => backend.send(message));
  });
  const worker = await page.waitForEvent('worker');
  const value: number = await worker.evaluate(() => 123);
  const peer = await (await page.request.get('/items')).serverAddr();
  expect('example').toMatchSnapshot(['directory', 'example.txt']);
  await expect(page).toHaveScreenshot('example.png', {maxDiffPixels:5, threshold:0.1});
  const custom = expect.extend({ toBeEven: (n: number) => ({ pass: n % 2 === 0 }) });
  const sync: void = custom(2).not.toBeEven();
  const combined = mergeExpects(custom, expect.extend({
    toBeMultipleOf: async (n: number, divisor: number) => ({pass:n % divisor === 0}),
  }));
  const even: void = combined(4).toBeEven();
  const divisible: Promise<void> = combined(4).toBeMultipleOf(2);
  // @ts-expect-error Merging must retain each matcher's argument types.
  combined(4).toBeMultipleOf('2');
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
  await frame.focus('input');
  await frame.type('input', 'hello');
  await frame.check('#accept');
  await frame.uncheck('#accept');
  await frame.setChecked('#accept', true);
  const selected: string[] = await frame.selectOption('select', {label:'Berlin'});
  await frame.dispatchEvent('button', 'click');
  await frame.dblclick('button');
  await frame.dragAndDrop('.item', '.basket');
  await frame.tap('button');
  await frame.setInputFiles('[type=file]', []);
  // @ts-expect-error A checked state is a boolean.
  await frame.setChecked('#accept', 'yes');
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

export async function browserChecks(chromium: typeof import('../client/index.js').chromium) {
  const browser = await chromium.launch({args:['--remote-debugging-port=9339', '--site-per-process']});
  await browser.startTracing(undefined, {categories:['blink.user_timing'], screenshots:true});
  const recording: Buffer = await browser.stopTracing();
  // @ts-expect-error Trace categories are strings.
  await browser.startTracing(undefined, {categories:[1]});
  const client = await chromium.connectOverCDP('http://127.0.0.1:9339', {timeout:1000, noDefaults:true, headers:{a:'b'}});
  await chromium.connectOverCDP({endpointURL:'http://127.0.0.1:9339'});
  // @ts-expect-error An endpoint is required.
  await chromium.connectOverCDP({timeout:1});
  client.on('disconnected', closed => closed.version().split('.'));
  const context = await chromium.launchPersistentContext('', {locale:'de-DE', timeout:1000});
  return [browser.contexts(), context.pages()[0].url()];
}

export const configured = defineConfig({
  workers: '50%', webServer: [{command:'node app.js', port:3456}],
  globalSetup: ['./setup.ts'], globalTeardown: './cleanup.ts',
  reporter: [['list'], ['json', {outputFile:'test-results/results.json'}], ['html', {open:'never'}]],
  use: {trace:{mode:'retain-on-failure', screenshots:true}, screenshot:'only-on-failure', testIdAttribute:'data-qa'},
  globalTimeout:120000, expect:{timeout:2000}, fullyParallel:false,
  projects: [{name:'seed', teardown:'cleanup'}, {name:'web', dependencies:['seed'], grep:/@fast/}, {name:'cleanup'}],
});
export function setup(config: FullConfig) {
  const url: string | undefined = config.projects[0].use.baseURL;
  return url;
}

test.use({clientCertificates:[{origin:'https://localhost:8443', certPath:'alice.pem', keyPath:'alice.key'}]});
void request.newContext({clientCertificates:[{origin:'https://localhost:8443', pfx:Buffer.from(''), passphrase:'secret'}]});

export async function androidTypes() {
  const devices: AndroidDevice[] = await _android.devices({host:'localhost', port:5037});
  for (const device of devices) {
    device.on('close', closed => closed.serial());
    device.once('webview', view => view.pkg());
    const view: AndroidWebView = await device.waitForEvent('webview', item => item.pid() > 0);
    view.on('close', () => {});
    const page: Page = await view.page();
    // @ts-expect-error A WebView close listener receives no device.
    view.on('close', (closed: AndroidDevice) => closed.model());
    await page.close();
    await device.close();
  }
}
