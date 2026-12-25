import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as engines from '../index.js'

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' native contexts, storage, navigation and input', {
    skip: !process.env[name.toUpperCase()], timeout: 30000
  }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'blood-test-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<!doctype html><title>Storage</title><p></p><button>save</button>
        <script>
          document.querySelector('p').textContent = localStorage.getItem('saved') || 'empty'
          document.querySelector('button').onclick = e => {
            if (e.isTrusted) localStorage.setItem('saved', 'ok')
          }
        </script>`)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => server.close())
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const browser = await engines[name].launch()
    try {
      const first = await browser.newContext()
      const a = await first.newPage()
      await a.goto(url)
      assert.equal(await a.title(), 'Storage')
      await a.locator('button').click()
      const b = await first.newPage()
      await b.goto(url)
      await b.expectText('p', 'ok')
      const second = await browser.newContext()
      const c = await second.newPage()
      await c.goto(url)
      assert.equal(await c.textContent('p'), 'empty')
      assert.equal(await a.urlAsync(), url)
      await a.setContent(`<input data-testid="field"><button>Go</button><output></output>
        <script>document.querySelector('button').onclick = e => {
          if (e.isTrusted) document.querySelector('output').textContent = document.querySelector('input').value
        }</script>`)
      const text = 'Ä "🐝" ' + 'abc'.repeat(5000)
      await a.getByTestId('field').fill(text)
      assert.equal(await a.inputValue('input'), text)
      await a.click('button')
      await a.expectText('output', text)
      assert.equal(await b.locator('button').count(), 1)
      assert.equal(await c.locator('input').isVisible(), false)
      await assert.rejects(a.click('['))
      assert.equal(await a.textContent('output'), text)
      const png = await a.screenshot({path: join(dir, 'test.png')})
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      await a.close()
      assert.equal(first.pages().length, 1)
      await first.close()
      await assert.rejects(b.title(), /closed/)
      assert.equal(await c.title(), 'Storage')
      await second.close()
      assert.equal(browser.contexts().length, 0)
    } finally {
      await browser.close()
    }
    assert.equal(browser.isConnected(), false)
  })
}

for (const name of ['chromium', 'firefox', 'webkit']) {
  test(name + ' nested locators resolve current state and perform real input', {
    skip: !process.env[name.toUpperCase()], timeout: 20000,
  }, async () => {
    const browser = await engines[name].launch()
    try {
      const p = await browser.newPage()
      await p.setContent(`<label>Name <input placeholder="Your name"></label>
          <label><input id="ok" type="checkbox"> Accept</label>
          <ul><li>One <button>Delete</button></li><li>Two <button>Delete</button></li></ul>
          <script>document.querySelector('ul').onclick = e => { if(e.isTrusted) e.target.closest('li').remove() }</script>`)
      await p.getByLabel('Name').fill('Ella')
      assert.equal(await p.getByPlaceholder('your NAME').inputValue(), 'Ella')
      await p.getByLabel("Name").press("Backspace")
      assert.equal(await p.getByLabel("Name").inputValue(), "Ell")
      await p.getByLabel('Name').clear()
      assert.equal(await p.getByLabel('Name').inputValue(), '')
      const box = p.getByRole('checkbox', {name:'Accept'})
      await box.check()
      assert.equal(await box.isChecked(), true)
      assert.equal(await box.getAttribute('id'), 'ok')
      await box.uncheck()
      assert.equal(await box.isChecked(), false)
      const rows = p.getByRole('listitem')
      assert.equal(await rows.count(), 2)
      const first = rows.first()
      assert.equal(await first.textContent(), 'One Delete')
      await rows.filter({hasText:'One'}).getByRole('button', {name:'Delete'}).click()
      assert.equal(await first.textContent(), 'Two Delete')
      assert.deepEqual(await rows.allTextContents(), ['Two Delete'])
      assert.equal(await p.getByText('Two').isVisible(), true)
      assert.equal(await p.evaluate(n => document.querySelectorAll('li').length + n, 3), 4)
      assert.equal(await p.evaluate(async () => 'ok'), 'ok')
    } finally { await browser.close() }
  })
}

test('Chromium intercepts network traffic before it reaches the server', {
  skip: !process.env.CHROMIUM, timeout: 20000,
}, async t => {
  let hits = 0
  const server = createServer((req, res) => {
    if (req.url === '/api') hits++
    res.end('real')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port
  const browser = await engines.chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(url)
    await page.route('**/api', async (route, request) => {
      assert.equal(request.method(), 'POST')
      assert.equal(route.request().postData(), 'hello')
      await route.fulfill({ status: 201, json: { value: 'Ä 🐝' } })
    })
    const response = await page.evaluate(async () => {
      const res = await fetch('/api', {method:'POST', body:'hello'})
      return [res.status, await res.json()]
    })
    assert.deepEqual(response, [201, {value:'Ä 🐝'}])
    assert.equal(hits, 0)
    await page.route('**/api', route => route.abort())
    assert.equal(await page.evaluate(() => fetch('/api').then(()=>false,()=>true)), true)
    assert.equal(hits, 0)
    await page.unroute('**/api')
    await page.route('**/api', route => route.continue())
    assert.equal(await page.evaluate(() => fetch('/api').then(r=>r.text())), 'real')
    assert.equal(hits, 1)
    await page.unrouteAll()
    await page.goto(url + '/api')
    assert.equal(hits, 2)
  } finally { await browser.close() }
})

test('chromium prepared contexts stay isolated, focused and safe to abandon', {
  skip: !process.env.CHROMIUM, timeout: 30000
}, async t => {
  const server = createServer((_, res) => res.end('<!doctype html><input autofocus>'))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  const state = page => page.evaluate(() => [document.visibilityState, document.hasFocus(), localStorage.length, document.cookie])
  const browser = await engines.chromium.launch()
  try {
    let expected
    const open = []
    for (let i = 0; i < 6; i++) {
      const context = await browser.newContext()
      assert.equal(context.pages().length, 0)
      const page = await context.newPage()
      assert.equal(await page.urlAsync(), 'about:blank')
      await page.goto(url)
      // The first context never uses a prepared page.
      expected ??= await state(page)
      assert.deepEqual(await state(page), expected)
      await page.evaluate(i => { localStorage.setItem('n', i); document.cookie = 'n=' + i }, i)
      await page.waitForTimeout(40)
      assert.deepEqual((await state(page)).slice(0, 2), expected.slice(0, 2))
      open.push(page)
      assert.equal(browser.contexts().length, open.length)
    }
    for (const [i, page] of open.entries())
      assert.equal(await page.evaluate(() => localStorage.n + document.cookie), i + 'n=' + i)
    // Close a claimed context before and after its page is ready.
    for (const delay of [0, 0, 60, 60]) {
      const context = await browser.newContext()
      if (delay) await open[0].waitForTimeout(delay)
      await context.close()
    }
    const context = await browser.newContext()
    const pages = [await context.newPage(), await context.newPage()]
    await pages[0].goto(url)
    await pages[0].evaluate(() => localStorage.setItem('n', 'shared'))
    await pages[1].goto(url)
    assert.equal(await pages[1].evaluate(() => localStorage.n), 'shared')
  } finally {
    await browser.close()
  }
})
