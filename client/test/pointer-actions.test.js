import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import * as engines from '../index.js';
import { pointerOptions } from '../input.js';

test('pointer options accept only finite coordinates and supported flags', () => {
  for (const options of [{position:null}, {position:{x:1}}, {position:{x:Infinity,y:0}},
    {trial:1}, {force:'yes'}, {scroll:false}])
    assert.throws(() => pointerOptions(options, 'check'), TypeError);
  for (const options of [{steps:0}, {clickCount:1.5}])
    assert.throws(() => pointerOptions(options, 'click'), RangeError);
  for (const options of [{button:'unknown'}, {strict:1}])
    assert.throws(() => pointerOptions(options, 'click'), TypeError);
  const position = {x:2, y:3, toJSON:() => 'ignored'};
  assert.deepEqual(pointerOptions({position, trial:true, scroll:'none'}, 'hover'),
    {position:{x:2,y:3}, trial:true, scroll:'none'});
});

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' trusted pointer and focus actions', { skip: !process.env[name.toUpperCase()], timeout: 30000 }, async t => {
    const browser = await engines[name].launch();
    try {
      const page = await browser.newPage();

      await t.test('clicks preserve the position of fully visible controls', async () => {
        await page.setContent('<div style="overflow:auto;height:160px"><div style="height:600px;padding-top:115px"><button>choose</button></div></div>');
        const button = page.locator('button');
        const before = await button.boundingBox();
        await button.click();
        assert.deepEqual(await button.boundingBox(), before);
      });

      await t.test('getAttribute waits for the target but not for a missing attribute', async () => {
        await page.setContent('<select></select>');
        const selected = page.locator('option').filter({hasText:'Tasks'}).first();
        const [value] = await Promise.all([
          selected.getAttribute('value', {timeout:2000}),
          page.evaluate(() => { document.querySelector('select').add(new Option('Tasks','tasks')); }),
        ]);
        assert.equal(value, 'tasks');
        assert.equal(await selected.getAttribute('absent'), null);
        await page.evaluate(() => { document.querySelector('select').add(new Option('More','other')); });
        assert.equal(await page.getAttribute('option','value'), 'tasks');
        await assert.rejects(page.locator('option').getAttribute('value'), /strict mode violation/);
        await assert.rejects(page.locator('missing').getAttribute('value', {timeout:50}), engines.errors.TimeoutError);
      });

      await t.test('inputValue waits for an attached control and fill bypasses framework tracking', async () => {
        await page.setContent('<main></main>');
        const date = page.locator('input');
        await assert.rejects(date.inputValue({timeout:50}), error =>
          error instanceof engines.errors.TimeoutError && error.message.includes('Timeout 50ms'));
        const value = date.inputValue({timeout:2000});
        await page.evaluate(() => {
          const field = document.createElement('input');
          field.type = 'date';
          field.value = '2026-01-01';
          let tracked = field.value;
          const {get,set} = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
          Object.defineProperty(field, 'value', {get, set(value) { tracked = value; set.call(this, value); }});
          field.oninput = () => { if (field.value !== tracked) document.title = field.value; };
          document.body.append(field);
        });
        assert.equal(await value, '2026-01-01');
        await date.fill('2026-02-02');
        assert.equal(await page.title(), '2026-02-02');
        await assert.rejects(page.inputValue('main'), /not an <input>/);
        await page.setContent('<iframe></iframe>');
        const child = page.frames()[1];
        const [fromFrame] = await Promise.all([
          child.inputValue('input', {timeout:2000}),
          child.evaluate(() => { document.body.innerHTML = '<input value="child">'; }),
        ]);
        assert.equal(fromFrame, 'child');
        await page.setContent('<input value="first"><input value="second">');
        assert.equal(await page.inputValue('input'), 'first');
        await assert.rejects(page.locator('input').inputValue(), /strict mode violation/);
        const [text] = await Promise.all([
          page.locator('p').textContent({timeout:2000}),
          page.evaluate(() => { document.body.innerHTML = '<p>new document</p>'; }),
        ]);
        assert.equal(text, 'new document');
      });

      await t.test('page clicks select the first match while locators enforce strictness', async () => {
        await page.setContent('<button>first</button><button>second</button>');
        await page.evaluate(() => {
          window.presses = [];
          document.onmousedown = e => presses.push([e.target.textContent, e.button, e.isTrusted]);
        });
        await assert.rejects(page.locator('button').click(), /strict mode violation/);
        await assert.rejects(page.click('button', {strict:true}), /strict mode violation/);
        await page.dblclick('button', {trial:true});
        await page.click('button', {clickCount:2, steps:3});
        await page.locator('button').last().click({button:'right'});
        assert.deepEqual(await page.evaluate(() => presses),
          [['first',0,true], ['first',0,true], ['second',2,true]]);
      });

      await t.test('expired callbacks cannot dispatch a late click', async () => {
        await page.setContent('<button onclick="window.lateClick=true">go</button>');
        const release = Promise.withResolvers();
        let entered = false;
        const click = page.click('button', {timeout:400, __testHookBeforePointerAction() {
          entered = true;
          return release.promise;
        }});
        await assert.rejects(click, engines.errors.TimeoutError);
        assert.equal(entered, true);
        release.resolve();
        await page.waitForTimeout(100);
        assert.equal(await page.evaluate(() => window.lateClick), undefined);
        await page.click('button');
        assert.equal(await page.evaluate(() => window.lateClick), true);
      });

      await t.test('reports the blocking node and preserves abort reasons', async () => {
        await page.setContent('<button>go</button><div id=mask style="position:fixed;inset:0"></div>');
        await assert.rejects(page.click('button', {timeout:450}), error =>
          error instanceof engines.errors.TimeoutError && error.message.includes('<div id="mask"></div> intercepts pointer events'));
        const controller = new AbortController();
        const click = page.click('button', {signal:controller.signal, timeout:0});
        const reason = Error('cancel click');
        controller.abort(reason);
        await assert.rejects(click, error => error.name === 'AbortError' && error.cause === reason);
      });

      await t.test('verify a replaced checkbox without dispatching a second click', async () => {
        for (const checked of [false, true]) {
          await page.setContent('<label for="box">Toggle</label><input id="box" type="checkbox">');
          await page.evaluate(initial => {
            document.querySelector('#box').checked = initial;
            window.changes = 0;
            document.onchange = event => {
              ++window.changes;
              event.target.replaceWith(event.target.cloneNode());
            };
          }, checked);
          await page.locator(checked ? 'label' : '#box').setChecked(!checked, {timeout:2000});
          assert.equal(await page.isChecked('#box'), !checked);
          assert.equal(await page.evaluate(() => window.changes), 1);
        }
      });

      await t.test('a missing, ambiguous or unchanged replacement cannot pass a check', async () => {
        for (const [copies, error] of [[0, /not attached/], [1, /did not change/], [2, /strict mode/]]) {
          await page.setContent('<input type="checkbox">');
          await page.evaluate(count => {
            window.changes = 0;
            document.onchange = event => {
              ++window.changes;
              event.target.outerHTML = '<input type="checkbox">'.repeat(count);
            };
          }, copies);
          await assert.rejects(page.locator('input').check({timeout:1500}), error);
          assert.equal(await page.evaluate(() => window.changes), 1);
        }
      });

      await t.test('a trial and an already satisfied check send no input', async () => {
        await page.setContent(`<!doctype html><style>
          body {margin:0} label {display:block; border:4px solid; width:160px; height:40px}
          </style><label for=box>Toggle</label><input id=box type=checkbox hidden>`);
        await page.evaluate(() => {
          window.presses = [];
          document.addEventListener('mousedown', e => presses.push([e.isTrusted,e.clientX,e.clientY]));
        });
        const label = page.locator('label');
        await label.setChecked(true, {trial:true});
        assert.equal(await label.isChecked(), false);
        assert.deepEqual(await page.evaluate(() => presses), []);
        await page.setChecked('label', true, {position:{x:12,y:14}});
        await label.check();
        await label.uncheck({trial:true});
        assert.equal(await label.isChecked(), true);
        assert.deepEqual(await page.evaluate(() => presses), [[true,16,18]]);
      });

      await t.test('rechecks the goal after hover and never retries a canceled click', async () => {
        await page.setContent(`<input type=checkbox id=box style="margin:100px">
          <script>
            window.clicks = [];
            box.onmousemove = () => box.checked = true;
            box.onclick = e => { clicks.push(e.isTrusted); e.preventDefault() };
          </script>`);
        await page.check('#box');
        assert.equal(await page.isChecked('#box'), true);
        assert.deepEqual(await page.evaluate(() => clicks), []);
        await page.evaluate(() => { box.onmousemove = null; });
        await assert.rejects(page.uncheck('#box'), /did not change its state/);
        assert.deepEqual(await page.evaluate(() => clicks), [true]);
      });

      await t.test('waits for label controls and yields to commands that enable them', async () => {
        await page.setContent('<label for=box>Toggle</label><input id=box type=checkbox disabled>');
        const checking = page.check('label', {timeout:2000});
        await page.evaluate(() => { box.disabled = false; });
        await checking;
        assert.equal(await page.isChecked('#box'), true);
        await page.setContent('<input type=radio checked onclick="window.clicked=true">');
        await assert.rejects(page.uncheck('input'), /Cannot uncheck radio button/);
        assert.equal(await page.evaluate(() => window.clicked), undefined);
      });

      await t.test('no scrolling on request and instant retries around a sticky header', async () => {
        await page.setContent(`<!doctype html><style>
          html {scroll-behavior:smooth} body {margin:0} header {position:fixed; inset:0 0 60px}
          div {height:2000px}</style>
          <header></header><div></div><button onclick="window.trusted=event.isTrusted">go</button><div></div>`);
        const button = page.locator('button');
        await assert.rejects(button.hover({scroll:'none',timeout:150}), /outside of the viewport/);
        await assert.rejects(button.click({scroll:'none',timeout:150}), /outside of the viewport/);
        assert.equal(await page.evaluate(() => scrollY), 0);
        await button.click({timeout:2000});
        assert.equal(await page.evaluate(() => window.trusted), true);
      });

      await t.test('keeps literal frame syntax in a text locator', async () => {
        const text = 'left >> internal:control=enter-frame >> right';
        await page.setContent('<button onclick="window.clicked=event.isTrusted"></button>');
        await page.evaluate(value => document.querySelector('button').textContent = value, text);
        const button = page.getByText(text, {exact:true});
        await button.focus();
        assert.equal(await page.evaluate(() => document.activeElement.tagName), 'BUTTON');
        await button.click();
        assert.equal(await page.evaluate(() => window.clicked), true);
      });

      await t.test('a frame trial never moves or clicks the mouse, real input honors position and modifiers', async () => {
        await page.setContent('<iframe></iframe>');
        const frame = page.frames()[1];
        await frame.setContent('<button style="margin:15px;width:100px;height:60px">Click</button>');
        await frame.evaluate(() => {
          window.presses = [];
          window.moves = 0;
          document.addEventListener('mousemove', () => window.moves++);
          document.addEventListener('mousedown', e => window.presses.push([e.isTrusted,e.shiftKey,e.offsetX,e.offsetY]));
        });
        const options = {position:{x:6, y:8}, modifiers:['Shift']};
        await frame.click('button', {...options, trial:true});
        assert.deepEqual(await frame.evaluate(() => [window.moves, window.presses]), [0,[]]);
        await frame.click('button', options);
        assert.deepEqual(await frame.evaluate(() => window.presses), [[true,true,6,8]]);
        await assert.rejects(frame.click('#absent', {timeout:80}), engines.errors.TimeoutError);
      });

      await t.test('focus and blur dispatch exposed callbacks before returning', async () => {
        await page.setContent('<input>');
        const calls = [];
        await page.exposeFunction('recordFocus', type => calls.push(type));
        await page.evaluate(() => {
          for (const type of ['focus','blur'])
            document.querySelector('input').addEventListener(type, e => recordFocus(e.type));
        });
        await page.locator('input').focus({timeout:1000});
        assert.deepEqual(calls, ['focus']);
        await page.blur('input');
        assert.deepEqual(calls, ['focus','blur']);
      });

      await t.test('checkbox actions remain verifiable when author scripts are disabled', async () => {
        const plain = await browser.newPage({javaScriptEnabled:false});
        try {
          await plain.setContent('<input id="opt" type="checkbox"><script>document.getElementById("opt").checked=true</script>');
          const checkbox = plain.locator('#opt');
          assert.equal(await checkbox.isChecked(), false);
          await checkbox.check({timeout:2000});
          assert.equal(await checkbox.isChecked(), true);
          await checkbox.uncheck({timeout:2000});
          assert.equal(await checkbox.isChecked(), false);
        } finally { await plain.close(); }
      });
    } finally { await browser.close(); }
  });
}

// The page changes when the press arrives, after the last check of the driver.
const REPLACED = `<body style="margin:0"><div id="behind" style="height:200px"><button>Save</button></div><script>
  window.log = [];
  window.swaps = 1;
  addEventListener('pointerdown', () => {
    if (!window.swaps) return;
    window.swaps--;
    const old = document.querySelector('button'), next = old.cloneNode(true);
    next.className = 'new';
    next.style.marginLeft = innerWidth > 600 && old.style.marginLeft !== '300px' ? '300px' : '150px';
    old.replaceWith(next);
  }, true);
  for (const type of ['mousedown', 'mouseup', 'click'])
    document.addEventListener(type, e => log.push(type + ' ' + (e.target.className || e.target.id || e.target.tagName)), true);
</script>`;

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' never presses what replaced the target after the last check', {skip: !process.env[name.toUpperCase()], timeout:45000}, async t => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      const {port} = server.address();
      response.end(request.url === '/' ? REPLACED :
        `<body style="margin:0"><iframe style="margin:20px;width:700px;height:300px" src="http://${request.url.slice(1)}:${port}/"></iframe>`);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const browser = await engines[name].launch();
    t.after(async () => { await browser.close(); server.closeAllConnections(); server.close(); });
    const page = await browser.newPage();
    const root = 'http://localhost:' + server.address().port + '/';
    for (const path of ['', 'localhost', '127.0.0.1']) {
      await page.goto(root + path);
      const scope = path ? page.frameLocator('iframe') : page;
      await scope.locator('button').click({timeout:5000});
      const log = scope.locator('body');
      assert.deepEqual(await log.evaluate(() => window.log), ['mousedown new', 'mouseup new', 'click new'], path);

      // A target which changes on every press never receives one. The next
      // plain mouse press reaches the page again.
      await log.evaluate(() => { window.log = []; window.swaps = Infinity; });
      const started = performance.now();
      await assert.rejects(scope.locator('button').click({timeout:600}), /Timeout 600ms exceeded/);
      assert.ok(performance.now() - started < 5000);
      assert.deepEqual(await log.evaluate(() => window.log), [], path);
      await log.evaluate(() => { window.swaps = 0; });
      await page.mouse.click(60, 180);
      assert.deepEqual(await log.evaluate(() => window.log), ['mousedown behind', 'mouseup behind', 'click behind'], path);
    }
  });
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' cancelled submissions do not wait for a navigation', { skip: !process.env[name.toUpperCase()], timeout: 30000 }, async t => {
    const server = createServer((request, response) => {
      response.setHeader('content-type', 'text/html');
      response.end(request.url === '/' ? '<a href="/link">link</a><form action="/form"><button>send</button></form>' : request.url);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    const browser = await engines[name].launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const root = 'http://127.0.0.1:' + server.address().port;
    await page.goto(root);
    await page.evaluate(() => {
      window.sent = 0;
      document.querySelector('form').onsubmit = event => { event.preventDefault(); ++window.sent; };
    });
    // Waiting for a navigation takes at least 50 ms on every click.
    let fastest = Infinity;
    for (let i = 0; i < 12; ++i) {
      const start = performance.now();
      await page.click('button');
      fastest = Math.min(fastest, performance.now() - start);
    }
    assert.equal(await page.evaluate(() => window.sent), 12);
    if (name === 'chromium') assert.ok(fastest < 50, fastest + ' ms');

    // A router can cancel the link and still load a document itself.
    await page.evaluate(() => {
      document.querySelector('a').onclick = event => { event.preventDefault(); location.href = '/router'; };
    });
    await page.click('a');
    await page.waitForURL(root + '/router');
    for (const [selector, path] of [['a', '/link'], ['button', '/form?']]) {
      await page.goto(root);
      await page.click(selector);
      await page.waitForURL(root + path);
    }

    // Only the last event of each click tells whether the page navigates.
    for (const clickCount of [2, 1]) {
      await page.goto(root);
      await page.evaluate(twice => {
        document.querySelector('button').onclick = event => {
          if (event.detail === 1) event.preventDefault();
          if (!twice) event.target.form.requestSubmit();
        };
      }, clickCount === 2);
      await page.click('button', {clickCount});
      assert.equal(page.url(), root + '/form?', 'clickCount ' + clickCount);
    }
  });
}
