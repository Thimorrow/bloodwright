import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import * as engines from '../index.js';

async function fixture(t) {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><script>
      window.atLoad = Date.now();
      setTimeout(() => window.firedAt = Date.now(), 20);
    </script>${req.url === '/with-frame' ? '<iframe src="/child"></iframe>' : ''}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return 'http://127.0.0.1:' + server.address().port;
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  const options = {skip: !process.env[name.toUpperCase()], timeout:15000};

  test(name + ' fixes Date before document scripts while timers run in real time', options, async t => {
    const base = await fixture(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const epoch = '2024-02-01T12:30:00.000Z';
    const time = Date.parse(epoch);
    await context.clock.setFixedTime(epoch);
    const page = await context.newPage();
    assert.equal(page.clock, context.clock);
    assert.equal(await page.evaluate(() => Date.now()), time);
    await page.goto(base);
    const fired = await page.waitForFunction(() => window.firedAt, undefined, {timeout:2000});
    assert.equal(await fired.jsonValue(), time);
    await fired.dispose();
    assert.deepEqual(await page.evaluate(() => [window.atLoad, new Date().toISOString(), new Date(0).getTime()]), [time, epoch, 0]);
    await page.clock.setFixedTime(new Date(0));
    assert.equal(await page.evaluate(() => Date.now()), 0);
    await page.clock.fastForward(30);
    assert.equal(await page.evaluate(() => Date.now()), 0);
    const isolated = await browser.newPage();
    assert.ok(await isolated.evaluate(() => Date.now()) > time);
  });

  test(name + ' advances timeout, interval and animation callbacks at virtual deadlines', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.clock.install({time:0});
    await page.evaluate(() => setTimeout(() => { window.atPause = Date.now(); }, 500));
    await page.clock.pauseAt(1000);
    assert.deepEqual(await page.evaluate(() => [window.atPause, Date.now(), performance.now(), performance.timeOrigin]),
      [1000, 1000, 1000, 0]);
    await page.evaluate(() => {
      window.events = [];
      const interval = setInterval(() => events.push(['interval', Date.now()]), 10);
      setTimeout(() => {
        events.push(['timeout', Date.now()]);
        Promise.resolve().then(() => queueMicrotask(() => setTimeout(() => events.push(['nested', Date.now()]), 0)));
      }, 10);
      setTimeout(() => clearTimeout(interval), 30);
      const cancelled = setTimeout(() => events.push(['cancelled']), 1);
      clearInterval(cancelled);
      requestAnimationFrame(stamp => events.push(['frame', stamp === performance.now()]));
    });
    await page.clock.runFor(9);
    assert.deepEqual((await page.evaluate(() => events)).filter(event => event[0] !== 'frame'), []);
    await page.clock.runFor(16);
    const stepped = await page.evaluate(() => events);
    assert.deepEqual(stepped.filter(event => event[0] === 'frame'), [['frame', true]]);
    assert.deepEqual(stepped.filter(event => event[0] !== 'frame'), [
      ['interval', 1010], ['timeout', 1010], ['nested', 1011], ['interval', 1020],
    ]);
    await page.clock.fastForward('00:01');
    assert.deepEqual((await page.evaluate(() => events)).slice(stepped.length), [['interval', 2025]]);
    await page.clock.runFor(100);
    assert.equal((await page.evaluate(() => events)).length, stepped.length + 1);
    await page.evaluate(() => {
      setTimeout(() => { throw Error('fixture timer error'); });
      setTimeout(() => { window.otherTimerFired = true; });
    });
    await assert.rejects(page.clock.runFor(0), /fixture timer error/);
    assert.equal(await page.evaluate(() => window.otherTimerFired), true);
  });

  test(name + ' preserves paused time across tabs, frames, reloads and popups', options, async t => {
    const base = await fixture(t);
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext();
    const first = await context.newPage();
    const script = await first.addInitScript(() => {
      window.initTime = Date.now();
      setTimeout(() => { window.initTimer = Date.now(); }, 0);
    });
    await first.clock.pauseAt(500);
    const second = await context.newPage();
    await first.goto(base + '/with-frame');
    await second.goto(base);
    const popupPromise = first.waitForEvent('popup', {timeout:3000});
    await first.evaluate(url => { window.open(url); }, base + '/popup');
    const popup = await popupPromise;
    await popup.waitForLoadState('load');
    const child = first.frames()[1];
    assert.ok(child);
    assert.deepEqual(await first.evaluate(() => [window.initTime, window.initTimer]), [500, undefined]);
    for (const frame of [first.mainFrame(), second.mainFrame(), popup.mainFrame(), child]) {
      assert.deepEqual(await frame.evaluate(() => [window.atLoad, window.firedAt]), [500, undefined]);
    }
    await second.clock.runFor(20);
    assert.equal(await first.evaluate(() => window.initTimer), 500);
    for (const frame of [first.mainFrame(), second.mainFrame(), popup.mainFrame(), child]) {
      assert.deepEqual(await frame.evaluate(() => [Date.now(), window.firedAt]), [520, 520]);
    }
    await first.reload();
    assert.deepEqual(await first.evaluate(() => [window.initTime, window.initTimer]), [520, undefined]);
    assert.deepEqual(await first.evaluate(() => [window.atLoad, window.firedAt, performance.now()]), [520, undefined, 0]);
    await first.clock.fastForward(20);
    assert.equal(await first.evaluate(() => window.firedAt), 540);
    await script.dispose();
    await first.reload();
    assert.deepEqual(await first.evaluate(() => [window.initTime, window.atLoad]), [undefined, 540]);
  });

  test(name + ' keeps evaluation polling live and changes wall time without moving timers', options, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.clock.pauseAt(1000);
    const result = page.evaluate(() => new Promise(resolve => {
      setTimeout(() => resolve(Date.now()), 25);
      window.timerScheduled = true;
      setTimeout(() => { window.observed = Date.now(); }, 25);
    }));
    await (await page.waitForFunction(() => window.timerScheduled, undefined, {timeout:2000})).dispose();
    const wait = page.waitForFunction(() => window.observed, undefined, {timeout:2000});
    const start = await page.evaluate(() => performance.now());
    await page.clock.setSystemTime(5000);
    assert.deepEqual(await page.evaluate(() => [Date.now(), performance.now()]), [5000, start]);
    await assert.rejects(page.clock.pauseAt(4999), /Cannot fast-forward to the past/);
    await assert.rejects(page.clock.runFor(NaN), /Invalid ticks/);
    await assert.rejects(page.clock.setSystemTime('invalid'), /Invalid date/);
    await assert.rejects(page.locator('.missing').evaluate(() => true, undefined, {timeout:80}), /Timeout 80ms exceeded/);
    await page.clock.runFor(25);
    assert.equal(await result, 5025);
    const observed = await wait;
    assert.equal(await observed.jsonValue(), 5025);
    await observed.dispose();
    await page.evaluate(() => setTimeout(() => { window.resumedAt = Date.now(); }, 30));
    await page.clock.resume();
    const resumed = await page.waitForFunction(() => window.resumedAt, undefined, {timeout:2000});
    assert.ok(await resumed.jsonValue() >= 5055);
    await resumed.dispose();
  });
}

test('an implicit Chromium clock can advance from the epoch but cannot go backwards',
  {skip: !process.env.CHROMIUM, timeout:30000}, async t => {
    const browser = await engines.chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.clock.fastForward('00:01');
    await page.clock.pauseAt(60000);
    assert.equal(await page.evaluate(() => Date.now()), 60000);
    await assert.rejects(page.clock.pauseAt(1000), /past/);
  });
