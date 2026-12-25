import { chromium } from 'playwright-core'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import assert from 'node:assert/strict'

const mode = process.env.SERIES_MODE
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  chromiumSandbox: true,
  args: ['--disable-frame-rate-limit', '--run-all-compositor-stages-before-draw']
})
try {
  const page = await browser.newPage({ viewport: null })
  page.setDefaultTimeout(3000)
  await page.goto(pathToFileURL(process.env.SERIES_FILE || 'bench/fixture.html').href)
  const cdp = await page.context().newCDPSession(page)
  if (mode === 'virtual') await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'pause' })
  const input = page.locator('#name')
  const button = page.locator('button')
  async function run(round) {
    const names = Array.from({ length: 10 }, (_, i) => 'Zoë "O\'Neil" 🐝 ' + round + '/' + i)
    const expected = names.map(name => 'Hallo ' + name)
    // Keep an ordered log in the renderer so a transient response cannot be missed
    // while Playwright is filling the next field.
    const watch = mode === 'pipeline' && await page.evaluateHandle(() => {
      const results = []
      const read = () => document.querySelector('output').textContent
      let previous = read()
      const observer = new MutationObserver(() => {
        const text = read()
        if (previous !== text) results.push(text)
        previous = text
      })
      observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
      return { results, observer }
    })
    for (let i = 0; i < names.length; i++) {
      await input.fill(names[i])
      await button.click()
      if (mode === 'virtual') {
        const done = once(cdp, 'Emulation.virtualTimeBudgetExpired')
        await cdp.send('Emulation.setVirtualTimePolicy', {
          policy: 'pauseIfNetworkFetchesPending', budget: 50, maxVirtualTimeTaskStarvationCount: 100
        })
        await done
      }
      if (!watch) {
        await page.waitForFunction(text => document.querySelector('output').textContent === text,
          expected[i], { polling: 10 })
      }
    }
    if (watch) {
      await page.waitForFunction(w => w.results.length >= 10, watch, { polling: 1 })
      const actual = await watch.evaluate(w => {
        w.observer.disconnect()
        return w.results
      })
      await watch.dispose()
      assert.deepEqual(actual, expected)
    }
  }
  await run(0)
  const timings = []
  for (let round = 1; round <= 5; round++) {
    const start = process.hrtime.bigint()
    await run(round)
    timings.push(Number(process.hrtime.bigint() - start))
  }
  console.log(JSON.stringify(timings))
} finally {
  await browser.close()
}
