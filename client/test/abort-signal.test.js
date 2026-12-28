import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { test } from 'node:test';
import * as engines from '../index.js';
import { abortable, command, outsideOperation, pause, settled } from '../abort.js';

const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const aborts = cause => error => {
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'AbortError', error.stack);
  assert.equal(error.cause, cause);
  return true;
};

test('an operation removes its listener and keeps results and errors', async () => {
  const {signal} = new AbortController();
  assert.equal(await abortable(signal, () => 3), 3);
  await assert.rejects(abortable(signal, () => { throw Error('own'); }), /^Error: own$/);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a running command settles before the rejection and later ones never start', async () => {
  const controller = new AbortController(), release = Promise.withResolvers(), calls = [];
  const operation = abortable(controller.signal, async () => {
    await command('click', '', async () => { await release.promise; calls.push('settled'); });
    try { await command('fill', '', () => calls.push('late')); }
    finally { await command('handle.dispose', '', () => calls.push('cleanup')); }
  });
  const outcome = operation.catch(error => { calls.push('rejected'); return error; });
  controller.abort('stop');
  await tick(20);
  assert.deepEqual(calls, []);
  release.resolve();
  aborts('stop')(await outcome);
  await tick(5);
  assert.deepEqual(calls.toSorted(), ['cleanup', 'rejected', 'settled']);
  assert.equal(calls[0], 'settled');
});

test('a blocked command cannot withhold the rejection', async () => {
  const controller = new AbortController();
  const operation = abortable(controller.signal, () => command('click', '', () => new Promise(() => {})));
  controller.abort('stop');
  await assert.rejects(operation, aborts('stop'));
});

test('late handles are released and critical sections finish their cleanup', async () => {
  const controller = new AbortController(), handle = Promise.withResolvers(), calls = [];
  const late = abortable(controller.signal, () => handle.promise);
  const held = abortable(controller.signal, () => settled(async () => {
    try { await pause(60000); }
    finally { await tick(10); calls.push('released'); }
  }));
  controller.abort('stop');
  await Promise.all([assert.rejects(late, aborts('stop')), assert.rejects(held, aborts('stop'))]);
  handle.resolve({dispose() { calls.push('disposed'); }});
  await tick(0);
  assert.deepEqual(calls, ['released', 'disposed']);
});

test('user callbacks and completed operations are independent of the signal', async () => {
  const controller = new AbortController(), release = Promise.withResolvers();
  let callback, background;
  await abortable(controller.signal, () => {
    callback = outsideOperation(async () => { await release.promise; return command('click', '', () => 'callback'); });
    background = release.promise.then(() => command('click', '', () => 'background'));
  });
  controller.abort();
  release.resolve();
  assert.deepEqual(await Promise.all([callback, background]), ['callback', 'background']);
});

const DOM = `<!doctype html><body style="margin:0"><input id=field value=old title=tip><input id=box type=checkbox>
  <button id=go style="display:block">go</button><select id=pick><option>a<option>b</select>
  <input id=file type=file><p id=text>text</p>`;

// [method, selector, arguments before the options]
const actions = [
  ['click', '#go'], ['dblclick', '#go'], ['hover', '#go'], ['focus', '#field'], ['tap', '#go'],
  ['check', '#box'], ['uncheck', '#box'], ['setChecked', '#box', true], ['fill', '#field', 'new'],
  ['type', '#field', 'new'], ['press', '#field', 'x'], ['selectOption', '#pick', 'b'],
  ['dispatchEvent', '#go', 'click', {}], ['setInputFiles', '#file', {name:'a.txt', mimeType:'text/plain', buffer:Buffer.from('a')}],
];
const reads = [['textContent', '#text'], ['innerText', '#text'], ['innerHTML', '#text'], ['inputValue', '#field'],
  ['getAttribute', '#field', 'title'], ['isChecked', '#box'], ['isEnabled', '#go'], ['isDisabled', '#go'], ['isEditable', '#field']];
const locatorOnly = [['blur', '#field'], ['clear', '#field'], ['pressSequentially', '#field', 'new'], ['selectText', '#field'],
  ['scrollIntoViewIfNeeded', '#go'], ['boundingBox', '#go'], ['elementHandle', '#go'], ['ariaSnapshot', '#text'],
  ['ariaSnapshotJSON', '#text'], ['waitFor', '#go'], ['drop', '#go', {data:{'text/plain':'x'}}],
  ['evaluate', '#go', () => { window.touched = true; }, undefined], ['evaluateHandle', '#go', () => { window.touched = true; }, undefined]];

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' DOM actions and reads honor their signal', {skip:!process.env[name.toUpperCase()], timeout:60000}, async t => {
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const context = await browser.newContext({hasTouch:true});
    const open = async (body = DOM) => {
      const page = await context.newPage();
      await page.setContent(body);
      return page;
    };
    const record = page => page.evaluate(() => {
      window.seen = [];
      for (const type of ['mousedown', 'mousemove', 'mouseup', 'click', 'keydown', 'keyup', 'input', 'change', 'focus', 'blur', 'touchstart', 'dragenter', 'drop'])
        document.addEventListener(type, event => seen.push(event.type), true);
    });

    await t.test('an aborted signal rejects before the page observes anything', async () => {
      const page = await open('<iframe></iframe>');
      const child = page.frames()[1];
      await child.setContent(DOM);
      await page.evaluate(html => document.body.insertAdjacentHTML('beforeend', html), DOM);
      await record(page);
      await record(child);
      const reason = Error('already');
      const options = {signal:AbortSignal.abort(reason), timeout:0};
      for (const [method, selector, ...args] of [...actions, ...reads]) {
        for (const target of [page, child]) await assert.rejects(target[method](selector, ...args, options), aborts(reason), method);
      }
      for (const [method, selector, ...args] of [...actions, ...reads, ...locatorOnly]) {
        for (const target of [page, child, page.frameLocator('iframe')])
          await assert.rejects(target.locator(selector)[method](...args, options), aborts(reason), method);
      }
      await assert.rejects(page.dragAndDrop('#go', '#text', options), aborts(reason));
      await assert.rejects(child.dragAndDrop('#go', '#text', options), aborts(reason));
      await assert.rejects(page.locator('#go').dragTo(page.locator('#text'), options), aborts(reason));
      await assert.rejects(page.ariaSnapshot(options), aborts(reason));
      await assert.rejects(page.locator('#text').textContent(options), {message:'locator.textContent: The operation was aborted'});
      for (const target of [page, child]) assert.deepEqual(await target.evaluate(() => [seen, window.touched]), [[], undefined]);
      await page.close();
    });

    await t.test('an unused signal keeps results and leaves no listener', async () => {
      const page = await open();
      const {signal} = new AbortController();
      const options = {signal};
      const field = page.locator('#field');
      await field.fill('new', options);
      assert.equal(await field.inputValue(options), 'new');
      await field.press('End', options);
      await field.press('Shift+A', {signal, delay:5});
      await field.press('+', {signal, delay:5});
      await field.type('b文', options);
      await field.pressSequentially('c界', {signal, delay:5});
      assert.equal(await page.inputValue('#field', options), 'newA+b文c界');
      await page.check('#box', options);
      assert.equal(await page.isChecked('#box', options), true);
      assert.equal(await page.isDisabled('#go', options), false);
      assert.equal(await page.getAttribute('#field', 'title', options), 'tip');
      assert.equal(await page.innerHTML('#text', options), 'text');
      assert.equal(await page.locator('#text').innerText(options), 'text');
      assert.deepEqual(await page.selectOption('#pick', 'b', options), ['b']);
      await page.setInputFiles('#file', {name:'a.txt', mimeType:'text/plain', buffer:Buffer.from('a')}, options);
      assert.equal(await page.locator('#file').evaluate(el => el.files[0].name, undefined, options), 'a.txt');
      const box = await page.locator('#go').boundingBox(options);
      assert.deepEqual(box, await page.locator('#go').boundingBox());
      const element = await page.locator('#go').elementHandle(options);
      await element.click(options);
      await element.press('Enter', options);
      await element.dispose();
      await page.locator('#go').tap(options);
      assert.match(await page.ariaSnapshot(options), /button "go"/);
      await assert.rejects(page.locator('input').press('x', options), /strict mode violation/);
      for (const [method, ...args] of [['fill','x'], ['type','x'], ['press','x'], ['innerText'], ['isEnabled'], ['evaluate',() => 1,undefined], ['click']])
        await assert.rejects(page.locator('missing')[method](...args, {signal, timeout:40}), /Timeout 40ms/, method);
      assert.equal(getEventListeners(signal, 'abort').length, 0);
      await page.close();
    });

    await t.test('aborting a wait is prompt and its target appearing later stays untouched', async () => {
      const page = await open('<main></main><iframe></iframe>');
      const child = page.frames()[1];
      await child.setContent('<main></main>');
      for (const target of [page, child, page.frameLocator('iframe')]) {
        const controller = new AbortController();
        const reason = Error('cancel');
        const pending = [];
        const start = (label, promise) => pending.push(promise.then(() => assert.fail(label + ' resolved'), error => [label, error, performance.now()]));
        const options = {signal:controller.signal, timeout:0};
        for (const [method, selector, ...args] of [...actions, ...reads, ...locatorOnly])
          start(method, target.locator(selector)[method](...args, options));
        if (target !== page && target !== child) start('dragTo', target.locator('#go').dragTo(target.locator('#text'), options));
        else {
          for (const [method, selector, ...args] of [...actions, ...reads]) start(method, target[method](selector, ...args, options));
          start('dragAndDrop', target.dragAndDrop('#go', '#text', options));
        }
        await tick(250);
        controller.abort(reason);
        const stopped = performance.now();
        for (const [label, error, time] of await Promise.all(pending)) {
          aborts(reason)(error);
          assert.match(error.message, /Call log:[\s\S]*operation was aborted: cancel/, label);
          assert.ok(time - stopped < 900, label + ' took ' + (time - stopped));
        }
        assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
        const world = target === page ? page : child;
        await record(world);
        await world.evaluate(html => { document.querySelector('main').innerHTML = html; }, DOM);
        await tick(600);
        assert.deepEqual(await world.evaluate(() => [seen, window.touched, document.querySelector('#field').value, document.querySelector('#file').files.length]), [[], undefined, 'old', 0]);
        await world.evaluate(() => { document.querySelector('main').innerHTML = ''; });
      }
      await page.close();
    });

    await t.test('actionability waits abort without input', async () => {
      const page = await open(DOM);
      await page.evaluate(() => { for (const el of document.querySelectorAll('input,button,select')) el.disabled = true; });
      await record(page);
      const controller = new AbortController();
      const options = {signal:controller.signal, timeout:0};
      const pending = [page.fill('#field', 'new', options), page.click('#go', options), page.check('#box', options),
        page.selectOption('#pick', 'b', options)].map(promise => assert.rejects(promise, aborts('disabled')));
      await tick(200);
      controller.abort('disabled');
      await Promise.all(pending);
      await page.evaluate(() => { for (const el of document.querySelectorAll('input,button,select')) el.disabled = false; });
      await tick(300);
      assert.deepEqual(await page.evaluate(() => [seen.filter(type => type !== 'mousemove'), document.querySelector('#field').value]), [[], 'old']);
      await page.close();
    });

    await t.test('interrupted typing stops, releases its key and the page remains usable', async () => {
      const page = await open();
      await page.evaluate(() => {
        window.keys = [];
        for (const type of ['keydown', 'keyup']) document.addEventListener(type, event => keys.push(type + event.key));
      });
      const field = page.locator('#field');
      await field.fill('');
      const typing = new AbortController();
      const typed = assert.rejects(field.pressSequentially('abcdefghijkl', {delay:100, signal:typing.signal}), aborts('typing'));
      await page.waitForFunction(() => document.querySelector('#field').value.length >= 2);
      typing.abort('typing');
      await typed;
      const value = await field.inputValue();
      assert.ok(value.length < 12, value);
      const held = new AbortController();
      const press = assert.rejects(field.press('Shift+Q', {delay:60000, signal:held.signal}), aborts('held'));
      await page.waitForFunction(() => keys.at(-1) === 'keydownQ');
      held.abort('held');
      await press;
      const keys = await page.evaluate(() => window.keys);
      assert.deepEqual(keys.slice(-4), ['keydownShift', 'keydownQ', 'keyupQ', 'keyupShift']);
      assert.equal(keys.filter(key => key.startsWith('keydown')).length, keys.filter(key => key.startsWith('keyup')).length);
      await tick(250);
      assert.equal(await field.inputValue(), value + 'Q');
      await field.press('z');
      assert.equal(await field.inputValue(), value + 'Qz');
      await page.close();
    });

    await t.test('drags complete with a signal and release the button on abort', async () => {
      const page = await open(`<!doctype html><style>div{position:absolute;width:60px;height:60px}</style>
        <div id=from style="left:10px;top:10px"></div><div id=to style="left:200px;top:10px"></div>`);
      await page.evaluate(() => {
        window.mouse = [];
        for (const type of ['mousedown', 'mouseup']) document.addEventListener(type, event => mouse.push(type + ' ' + event.target.id));
        window.moves = 0;
        document.addEventListener('mousemove', event => { if (event.buttons) ++moves; });
      });
      const controller = new AbortController();
      const options = {signal:controller.signal, timeout:0};
      await page.dragAndDrop('#from', '#to', {...options, trial:true});
      assert.deepEqual(await page.evaluate(() => mouse), []);
      await page.dragAndDrop('#from', '#to', {...options, steps:4});
      assert.deepEqual(await page.evaluate(() => mouse), ['mousedown from', 'mouseup to']);
      assert.equal(await page.evaluate(() => moves), 4);
      const drag = assert.rejects(page.locator('#from').dragTo(page.locator('#absent'), options), aborts('drag'));
      await page.waitForFunction(() => mouse.length === 3);
      controller.abort('drag');
      await drag;
      assert.deepEqual(await page.evaluate(() => mouse.slice(2)), ['mousedown from', 'mouseup from']);
      await page.close();
    });

    await t.test('locator handlers outlive the aborted action', async () => {
      const page = await open('<button id=go>go</button><div id=mask>mask</div>');
      const entered = Promise.withResolvers(), release = Promise.withResolvers(), finished = Promise.withResolvers();
      await page.addLocatorHandler(page.locator('#mask'), async () => {
        entered.resolve();
        await release.promise;
        await page.locator('#mask').evaluate(node => node.remove()).then(finished.resolve, finished.reject);
      });
      const controller = new AbortController();
      await page.evaluate(() => { document.querySelector('#go').onclick = () => { window.clicked = true; }; });
      const click = assert.rejects(page.click('#go', {signal:controller.signal, timeout:0}), aborts('handler'));
      await entered.promise;
      controller.abort('handler');
      await click;
      release.resolve();
      await finished.promise;
      assert.equal(await page.evaluate(() => window.clicked), undefined);
      await page.click('#go');
      assert.equal(await page.evaluate(() => window.clicked), true);
      await page.close();
    });
  });
}
