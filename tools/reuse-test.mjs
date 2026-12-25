import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'

const dir = await mkdtemp(join(tmpdir(), 'pw-blood-reuse-'))
const spec = join(dir, 'isolation.spec.mts')
const fixture = new URL('../examples/fixture.html', import.meta.url).href
try {
  function run(code, ...args) {
    const child = spawnSync('./runner/runner', ['--json', '--reuse-browser', ...args, spec], {
      encoding: 'utf8', env: { ...process.env, TMPDIR: dir }, timeout: 45000
    })
    assert.equal(child.status, code, child.stderr)
    return JSON.parse(child.stdout)
  }
  await writeFile(spec, `import { test, expect } from '@playwright/test'
    let initialBrowser
    test.beforeEach(async ({browser, page}) => {
      initialBrowser ??= browser
      expect(browser).toBe(initialBrowser)
      expect(browser.contexts().length).toBe(1)
      await page.goto(${JSON.stringify(fixture)})
      expect(await page.evaluate(() => localStorage.length)).toBe(0)
    })
    for (let n=0; n<4; n++) test('isolated ' + n, async ({browser, page}) => {
      console.log(process.pid + ':' + n)
      await page.evaluate(() => localStorage.setItem('test','1'))
      await browser.newContext()
    })
  `)
  for (const workers of [1,2]) {
    const report = run(0, '--workers', String(workers))
    assert.equal(report.stats.expected, 4)
    const pids = new Set()
    report.specs.forEach((s,i) => {
      assert.equal(s.title, 'isolated ' + i)
      const [pid, n] = s.attempts[0].stdout.trim().split(':')
      assert.equal(Number(n), i)
      pids.add(pid)
    })
    assert.equal(pids.size, workers)
  }
  await writeFile(spec, `import { test, expect } from '@playwright/test'
    test('retry in a clean process', async (_, info) => {
      console.log(process.pid)
      expect(info.retry).toBe(1)
    })
    test('next test', () => {})
  `)
  const retried = run(1, '--retries', '1', '--fail-on-flaky-tests')
  assert.deepEqual(retried.stats, {expected:1, unexpected:0, flaky:1})
  const [failed, passed] = retried.specs[0].attempts
  assert.notEqual(failed.stdout, passed.stdout)
  assert.match(failed.stderr, /AssertionError/)
  await writeFile(spec, `import { test } from '@playwright/test'
    test('stuck', async () => { await new Promise(() => {}) })
    test('healthy after timeout', async ({page}) => { await page.title() })
  `)
  const timed = run(1, '--timeout', '3000')
  assert.deepEqual(timed.specs.map(s => s.attempts[0].status), ['timedOut', 'passed'])
  console.log('Warm workers: verified context isolation, worker count, log separation, retry and timeout recovery')
} finally {
  await rm(dir,{recursive:true,force:true})
}
