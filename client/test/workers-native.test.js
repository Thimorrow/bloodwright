import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

async function fixture(t, engine) {
  const server = createServer((request, response) => {
    if (request.url === '/worker.js') {
      response.writeHead(200, {'content-type':'text/javascript'}).end(`
        self.label = 'ready';
        console.log('worker started', 42);
        self.onmessage = ({data}) => console.log(data);
      `);
    } else {
      response.writeHead(200, {'content-type':'text/html'}).end(
        request.url === '/start' ? '<!doctype html><script>window.worker = new Worker("/worker.js")</script>' : '<!doctype html><title>Worker fixture</title>');
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  await once(server, 'listening');
  const browser = await engines[engine].launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  context.setDefaultTimeout(4000);
  return {browser, context, root:'http://127.0.0.1:' + server.address().port};
}

async function createWorker(page, root, navigate = false) {
  const [worker] = await Promise.all([
    page.waitForEvent('worker'),
    navigate ? page.goto(root + '/start') : page.evaluate(() => { window.worker = new Worker('/worker.js'); }),
  ]);
  return worker;
}

for (const engine of ['chromium', 'firefox', 'webkit']) {
  const options = {skip:!process.env[engine.toUpperCase()], timeout:20000};

  test(engine + ' tracks native workers, evaluates by value and forwards console once', options, async t => {
    const {context, root} = await fixture(t, engine);
    const page = await context.newPage();
    const logs = [];
    page.on('console', message => logs.push(message.text()));
    const [start, worker] = await Promise.all([
      page.waitForEvent('console', message => message.text() === 'worker started 42'),
      createWorker(page, root, true),
    ]);
    const workerUrl = root + '/worker.js';
    assert.equal(new URL(worker.url(), page.url()).href, workerUrl);
    assert.equal(await worker.evaluate('location.href'), workerUrl);
    assert.equal(await worker.evaluate('self.label'), 'ready');
    assert.equal(await worker.evaluate(() => typeof document), 'undefined');
    assert.equal(await worker.evaluate(() => self instanceof DedicatedWorkerGlobalScope), true);
    const argument = {date:new Date(123), id:99n, special:[undefined, NaN, -0], text:'🌱\n"\\</script>'};
    argument.self = argument;
    const result = await worker.evaluate(async value => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return value;
    }, argument);
    assert.deepEqual(result, argument);
    await assert.rejects(worker.evaluate(() => { throw new RangeError('worker failure'); }), {name:'RangeError',message:'worker failure'});
    await assert.rejects(worker.evaluate(async () => {
      await Promise.resolve();
      throw new TypeError('async failure');
    }), {name:'TypeError',message:'async failure'});

    assert.equal(start.page(), page);
    assert.equal(start.worker(), worker);
    assert.equal(await start.args()[1].jsonValue(), 42);
    assert.ok(start.location().url);
    const [fromWorker, fromPage, fromContext] = await Promise.all([
      worker.waitForEvent('console', message => message.text() === 'from evaluation'),
      page.waitForEvent('console', message => message.text() === 'from evaluation'),
      context.waitForEvent('console', message => message.text() === 'from evaluation'),
      worker.evaluate(() => console.log('from evaluation')),
    ]);
    assert.equal(fromWorker, fromPage);
    assert.equal(fromWorker, fromContext);
    await page.removeAllListeners('console');
    const [onlyWorker] = await Promise.all([
      worker.waitForEvent('console', message => message.text() === 'from message'),
      page.evaluate(() => window.worker.postMessage('from message')),
    ]);
    assert.equal(onlyWorker.worker(), worker);
    assert.deepEqual(logs, ['worker started 42', 'from evaluation']);
    assert.deepEqual((await page.consoleMessages()).map(message => message.text()),
      ['worker started 42', 'from evaluation', 'from message']);
    assert.deepEqual(page.workers(), [worker]);

    const closed = worker.waitForEvent('close');
    await page.evaluate(() => window.worker.terminate());
    assert.equal(await closed, worker);
    assert.deepEqual(page.workers(), []);
    await assert.rejects(worker.evaluate('1'), /has been closed/);
    await assert.rejects(worker.waitForEvent('console', {timeout:0}), /has been closed/);
  });

  test(engine + ' keeps inspector objects and console arguments inside their worker', options, async t => {
    const {context, root} = await fixture(t, engine);
    const page = await context.newPage();
    await page.goto(root);
    const worker = await createWorker(page, root);
    const started = performance.now();
    const obj = await worker.evaluateHandle(() => ({value: 41}));
    assert.equal(await obj.evaluate((item, n) => item.value + n, 1), 42);
    // Idle Firefox workers delay promise reactions by about five seconds.
    assert.ok(performance.now() - started < 4000);
    assert.deepEqual(await obj.jsonValue(), {value:41});
    assert.equal(await worker.evaluate(item => item.value, obj), 41);
    await assert.rejects(page.evaluate(item => item.value, obj), /context they were created/);
    const [message] = await Promise.all([
      worker.waitForEvent('console', m => m.text().startsWith('value ')),
      worker.evaluate(item => console.log('value', item), obj),
    ]);
    const [label, logged] = message.args();
    assert.equal(await worker.evaluate(str => str, label), 'value');
    assert.equal(await (await logged.getProperty('value')).jsonValue(), 41);
    assert.equal(await logged.evaluate((item, other) => item === other, obj), true);
    await obj.dispose();
    await assert.rejects(obj.jsonValue(), /disposed/);
    await context.close();
    await assert.rejects(logged.jsonValue(), /has been closed/);
  });

  test(engine + ' separates same-URL workers and preserves repeated console messages', options, async t => {
    const {context, root} = await fixture(t, engine);
    const page = await context.newPage();
    await page.goto(root);
    assert.deepEqual(page.workers(), []);
    const first = await createWorker(page, root);
    await page.evaluate(() => { window.first = window.worker; });
    const second = await createWorker(page, root);
    assert.notEqual(first, second);
    assert.equal(first.url(), second.url());
    assert.deepEqual(page.workers(), [first, second]);
    const results = await Promise.all([
      second.evaluate(() => new Promise(resolve => { self.finish = resolve; })),
      second.evaluate(() => { self.finish(self.label); self.label = 'second'; }),
      first.evaluate(() => self.label),
    ]);
    assert.deepEqual(results, ['ready', undefined, 'ready']);
    const messages = [];
    page.on('console', message => {
      if (message.text() === 'repeat') messages.push(message.worker());
    });
    await first.evaluate(() => { for (let i = 0; i < 3; i++) console.log('repeat'); });
    await page.evaluate(() => console.log('repeat'));
    await second.evaluate(() => console.log('repeat'));
    await page.consoleMessages();
    assert.deepEqual(messages, [first, first, first, null, second]);

    const closed = first.waitForEvent('close');
    const pending = assert.rejects(first.waitForEvent('console', {timeout:0}), /has been closed/);
    await page.evaluate(() => window.first.terminate());
    await Promise.all([closed, pending]);
    assert.deepEqual(page.workers(), [second]);
    assert.equal(await second.evaluate('self.label'), 'second');
    const remaining = second.waitForEvent('close');
    await context.close();
    assert.equal(await remaining, second);
    assert.deepEqual(page.workers(), []);
  });

  test(engine + ' isolates worker identity and interrupts evaluations on document or page close', options, async t => {
    const {browser, context, root} = await fixture(t, engine);
    const page = await context.newPage();
    const otherContext = await browser.newContext();
    otherContext.setDefaultTimeout(4000);
    const other = await otherContext.newPage();
    const [first, second] = await Promise.all([createWorker(page, root, true), createWorker(other, root, true)]);
    assert.notEqual(first, second);
    assert.deepEqual(page.workers(), [first]);
    assert.deepEqual(other.workers(), [second]);
    const [a, b] = await Promise.all([first.evaluate('self.label = "first"'), second.evaluate('self.label = "second"')]);
    assert.deepEqual([a, b], ['first', 'second']);
    await page.evaluate(() => { location.hash = 'same-document'; });
    assert.deepEqual(page.workers(), [first]);

    const running = first.waitForEvent('console', message => message.text() === 'pending');
    const evaluating = assert.rejects(first.evaluate(() => {
      console.log('pending');
      return new Promise(() => {});
    }), /has been closed|Execution context was destroyed/);
    await Promise.race([running, evaluating]);
    const closed = first.waitForEvent('close');
    const [closedFirst] = await Promise.all([closed, evaluating, page.goto(root + '/next')]);
    assert.equal(closedFirst, first);
    assert.deepEqual(page.workers(), []);
    assert.equal(await second.evaluate('self.label'), 'second');

    const stillEvaluating = assert.rejects(second.evaluate(() => new Promise(() => {})), /has been closed|Execution context was destroyed/);
    const otherClosed = second.waitForEvent('close');
    const [closedSecond] = await Promise.all([otherClosed, stillEvaluating, other.close()]);
    assert.equal(closedSecond, second);
    assert.deepEqual(other.workers(), []);
  });
}

test('Firefox retires only the replaced frame’s workers before publishing its navigation', {
  skip:!process.env.FIREFOX, timeout:30000,
}, async t => {
  const {context, root} = await fixture(t, 'firefox');
  const page = await context.newPage();
  const top = await createWorker(page, root, true);
  await page.evaluate(() => new Promise(resolve => {
    const child = document.createElement('iframe');
    child.onload = () => resolve();
    child.src = '/child';
    document.body.appendChild(child);
  }));
  const child = page.frames()[1];
  const [nested] = await Promise.all([
    page.waitForEvent('worker'),
    child.evaluate(() => { window.worker = new Worker('/worker.js'); }),
  ]);
  assert.equal(await nested.evaluate('self.label'), 'ready');
  const closed = [];
  for (const worker of [top, nested]) worker.on('close', () => closed.push(worker));
  const counts = [];
  page.on('framenavigated', frame => counts.push([frame === child, page.workers().length]));
  await child.goto(root + '/next-child');
  assert.equal(page.workers().length, 1);
  assert.equal(page.workers()[0], top);
  assert.equal(await top.evaluate('self.label'), 'ready');
  await page.goto(root + '/next');
  assert.equal(page.workers().length, 0);
  assert.deepEqual(counts, [[true,1],[false,0]]);
  assert.equal(closed.length, 2);
  assert.equal(closed[0], nested);
  assert.equal(closed[1], top);
});
