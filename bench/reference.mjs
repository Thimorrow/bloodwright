import { chromium } from 'playwright-core'

const args = process.env.BLOOD_FAST_FRAMES === '1'
  ? ['--disable-frame-rate-limit', '--run-all-compositor-stages-before-draw']
  : []
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, chromiumSandbox: true, args })
try {
  const page = await browser.newPage({ viewport: null })
  page.setDefaultTimeout(3000)
  const url = new URL('./fixture.html', import.meta.url).href
  const name = 'Zoë "O\'Neil" 🐝'
  async function submitForm(name) {
    await page.locator('#name').fill(name)
    await page.locator('button').click()
    await page.waitForFunction(expected => document.querySelector('output').textContent === expected,
      'Hallo ' + name, { polling: 10 })
  }
  await page.goto(url)
  await submitForm(name)
  if (process.env.BENCH_WARM) {
    const inPlace = Boolean(process.env.BENCH_IN_PLACE)
    const timings = []
    for (let i = 0; i < 10; i++) {
      const guest = inPlace ? name + ' ' + i : name
      const start = process.hrtime.bigint()
      if (!inPlace) await page.goto(url)
      await submitForm(guest)
      timings.push(Number(process.hrtime.bigint() - start))
    }
    console.log(JSON.stringify(timings))
  } else {
    console.log('ok')
  }
} finally {
  await browser.close()
}
