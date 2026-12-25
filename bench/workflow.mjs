// Same browser binary, same script, two drivers. The parent owns the web server
// and alternates the order. Each child measures one cold start and warm repeats.
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';

const html = body => '<!doctype html><meta charset=utf-8><link rel=icon href="data:,">' + body;
const pages = {
  '/': html('<title>Start</title><a href="/form">Open form</a>'),
  '/form': html(`<title>Form</title><form><label>Name <input id=name required></label>
    <label>Plan <select id=plan><option>Free<option>Pro</select></label>
    <label><input type=checkbox id=terms> Terms</label><button>Save</button></form><output></output>
    <script>document.forms[0].onsubmit=e=>{e.preventDefault();document.querySelector('output').textContent=
      [e.target.elements[0].value,plan.value,terms.checked].join('|')}</script>`),
  '/dynamic': html(`<title>Dynamic</title><button>Load</button><ul></ul><script>
    document.querySelector('button').onclick=()=>setTimeout(()=>{for(let i=0;i<3;i++){const li=document.createElement('li');
    li.innerHTML='<span>Item '+i+'</span> <button>Remove</button>';li.lastChild.onclick=()=>li.remove();
    document.querySelector('ul').append(li)}},50)</script>`),
  '/visual': html('<title>Visual</title><h1 style="width:200px;background:#eee">Card</h1>'),
  '/store': html('<title>Store</title><p></p><script>document.querySelector("p").textContent=localStorage.user||"empty"</script>'),
};

const workflows = {
  async navigation(browser, url) {
    const page = await browser.newPage();
    await page.goto(url + '/');
    await page.getByRole('link', { name: 'Open form' }).click();
    await page.waitForURL('**/form');
    assert.equal(await page.title(), 'Form');
    await page.close();
  },
  async form(browser, url) {
    const page = await browser.newPage();
    await page.goto(url + '/form');
    await page.getByLabel('Name').fill('Zoë 🐝');
    await page.getByLabel('Plan').selectOption('Pro');
    await page.getByLabel('Terms').check();
    await page.getByRole('button', { name: 'Save' }).click();
    assert.equal(await page.locator('output').textContent(), 'Zoë 🐝|Pro|true');
    await page.close();
  },
  async dynamic(browser, url) {
    const page = await browser.newPage();
    await page.goto(url + '/dynamic');
    await page.getByRole('button', { name: 'Load' }).click();
    await page.locator('li', { hasText: 'Item 1' }).getByRole('button').click();
    assert.deepEqual(await page.locator('li span').allTextContents(), ['Item 0', 'Item 2']);
    await page.close();
  },
  async visual(browser, url) {
    const page = await browser.newPage();
    await page.goto(url + '/visual');
    const before = await page.screenshot();
    assert.ok(before.equals(await page.screenshot()), 'unchanged page must match');
    await page.evaluate(() => { document.querySelector('h1').style.width = '220px'; });
    assert.ok(!before.equals(await page.screenshot()), 'regression must be visible');
    await page.close();
  },
  async contexts(browser, url) {
    const contexts = [];
    for (const user of ['a', 'b', 'c']) {
      const context = await browser.newContext(browser.options);
      const page = await context.newPage();
      await page.goto(url + '/store');
      assert.equal(await page.locator('p').textContent(), 'empty');
      await page.evaluate(user => { localStorage.user = user; }, user);
      await page.reload();
      contexts.push([context, page, user]);
    }
    for (const [context, page, user] of contexts) {
      assert.equal(await page.locator('p').textContent(), user);
      await context.close();
    }
  },
  // A missing field and an ambiguous target must fail. The page stays usable.
  async failures(browser, url) {
    const page = await browser.newPage();
    await page.goto(url + '/form');
    await assert.rejects(page.locator('#missing').fill('x', { timeout: 100 }), /Timeout 100ms/);
    await assert.rejects(page.locator('input').fill('x'), /strict mode violation|Ambiguous/);
    await page.locator('#name').fill('still works');
    assert.equal(await page.locator('#name').inputValue(), 'still works');
    await page.close();
  },
};

// RSS counts shared pages once per process, equally for both drivers.
function memory() {
  const rows = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map(r => r.trim().split(/\s+/).map(Number));
  const tree = new Set([process.pid]);
  for (let size = 0; size !== tree.size;) {
    size = tree.size;
    for (const [pid, parent] of rows) if (tree.has(parent)) tree.add(pid);
  }
  return rows.reduce((sum, [pid, , rss]) => sum + (tree.has(pid) ? rss : 0), 0) / 1024;
}

async function child(driver, url, repeats) {
  const rows = [];
  const run = async (phase, name, fn) => {
    const start = performance.now();
    let error;
    try { await fn(); } catch (e) { error = e.message.split('\n')[0]; }
    rows.push({ driver, phase, name, ms: performance.now() - start, error });
  };
  let browser;
  await run('cold', 'launch + form', async () => {
    const { chromium } = driver === 'blood' ? await import('../client/index.js') : createRequire(import.meta.url)('playwright-core');
    browser = await chromium.launch({ executablePath: process.env.CHROMIUM, ...(driver === 'playwright' && { chromiumSandbox: true }) });
    // Blood does not emulate a viewport. Remove that extra work from Playwright too.
    if (driver === 'playwright') {
      browser.options = { viewport: null };
      const newPage = browser.newPage.bind(browser);
      browser.newPage = () => newPage(browser.options);
    }
    await workflows.form(browser, url);
  });
  for (let i = 0; i < repeats; i++)
    for (const name in workflows) await run('warm', name, () => workflows[name](browser, url));
  const rss = memory();
  await run('cold', 'close', () => browser.close());
  process.stdout.write(JSON.stringify({ rows, rss }));
}

const quantile = (values, q) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * q) - 1];

if (process.argv[2] === 'child') {
  await child(process.argv[3], process.argv[4], Number(process.argv[5]));
} else {
  assert.ok(process.env.CHROMIUM, 'Set CHROMIUM');
  const [rounds = 8, repeats = 5] = process.argv.slice(2).map(Number);
  const server = createServer((req, res) => {
    res.writeHead(pages[req.url] ? 200 : 404, { 'content-type': 'text/html' });
    res.end(pages[req.url]);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const groups = {}, rss = {}, errors = {};
  for (let i = 0; i < rounds; i++) {
    for (const driver of i % 2 ? ['playwright', 'blood'] : ['blood', 'playwright']) {
      const proc = spawn(process.execPath, [fileURLToPath(import.meta.url), 'child', driver, url, String(repeats)], { stdio: ['ignore', 'pipe', 'inherit'], timeout: 60000 });
      let out = '';
      proc.stdout.on('data', chunk => { out += chunk; });
      const [code] = await once(proc, 'close');
      assert.equal(code, 0, driver + ' child failed');
      const result = JSON.parse(out);
      (rss[driver] ??= []).push(result.rss);
      for (const row of result.rows) {
        ((groups[row.phase + ' ' + row.name] ??= {})[driver] ??= []).push(row);
        if (row.error) errors[driver + ' ' + row.name + ': ' + row.error] = (errors[driver + ' ' + row.name + ': ' + row.error] ?? 0) + 1;
      }
    }
  }
  server.close();
  const table = {};
  for (const [name, drivers] of Object.entries(groups)) {
    table[name] = {};
    for (const [driver, rows] of Object.entries(drivers)) {
      const times = rows.map(r => r.ms);
      table[name][driver] = { p50: +quantile(times, .5).toFixed(1), p95: +quantile(times, .95).toFixed(1), ok: rows.filter(r => !r.error).length, runs: rows.length };
    }
  }
  console.log(JSON.stringify({ chromium: execFileSync(process.env.CHROMIUM, ['--version'], { encoding: 'utf8' }).trim(),
    node: process.version, rounds, repeats, results: table,
    treeRssMiB: Object.fromEntries(Object.entries(rss).map(([k, v]) => [k, Math.round(quantile(v, .5))])), errors }, null, 2));
}
