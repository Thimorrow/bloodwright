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
  // With two files two workers should load exactly one host per file.
  const second = join(dir, 'other.spec.mts')
  await writeFile(second, `import { test } from '@playwright/test'
    for (let n=0; n<4; n++) test('other ' + n, () => console.log(process.pid + ':' + n))
  `)
  const multi = run(0, '--workers', '2', second)
  assert.deepEqual(multi.specs.map(s => s.path), [...Array(4).fill(second), ...Array(4).fill(spec)])
  const pids = multi.specs.map(s => s.attempts[0].stdout.trim().split(':')[0])
  assert.equal(new Set(pids.slice(0, 4)).size, 1)
  assert.equal(new Set(pids.slice(4)).size, 1)
  assert.notEqual(pids[0], pids[4])
  // Three files with two workers should reuse the two warm hosts across files.
  const third = join(dir, 'third.spec.mts')
  await writeFile(third, `import { test } from '@playwright/test'
    for (let n=0; n<2; n++) test('third ' + n, () => console.log(process.pid + ':' + n))
  `)
  const packed = run(0, '--workers', '2', second, third)
  assert.equal(packed.stats.expected, 10)
  const packedPids = new Set(packed.specs.map(s => s.attempts[0].stdout.trim().split(':')[0]))
  assert.equal(packedPids.size, 2)
  // Duplicate test titles across two files sharing one worker must execute each file's own test.
  const dupA = join(dir, 'dup-a.spec.mts')
  const dupB = join(dir, 'dup-b.spec.mts')
  await writeFile(dupA, `import { test } from '@playwright/test'\n test('same title', () => console.log('from-a'))\n`)
  await writeFile(dupB, `import { test } from '@playwright/test'\n test('same title', () => { throw Error('from-b') })\n`)
  const dup = spawnSync('./runner/runner', ['--json', '--reuse-browser', '--workers', '1', dupA, dupB], {
    encoding: 'utf8', env: { ...process.env, TMPDIR: dir }, timeout: 45000
  })
  assert.equal(dup.status, 1, dup.stderr)
  const dupReport = JSON.parse(dup.stdout)
  assert.equal(dupReport.specs[0].outcome, 'expected')
  assert.match(dupReport.specs[0].attempts[0].stdout, /from-a/)
  assert.equal(dupReport.specs[1].outcome, 'unexpected')
  assert.match(dupReport.specs[1].attempts[0].stderr, /from-b/)
  // Importing a later file must not change what the first test sees.
  await writeFile(join(dir, 'count.mts'), 'let n = 0; export const next = () => ++n; export const current = () => n;')
  const counted = []
  for (const name of ['a', 'b', 'c']) {
    counted.push(join(dir, `count-${name}.spec.mts`))
    await writeFile(counted.at(-1), `import { test, expect } from '@playwright/test'
      import { next, current } from './count.mts'
      const own = next()
      test('own state ${name}', () => expect(current()).toBe(own))
    `)
  }
  function direct(code, ...args) {
    const child = spawnSync('./runner/runner', ['--json', '--reuse-browser', ...args], {
      encoding: 'utf8', env: { ...process.env, TMPDIR: dir }, timeout: 45000
    })
    assert.equal(child.status, code, child.stdout + child.stderr)
    return JSON.parse(child.stdout)
  }
  for (const workers of ['1', '2'])
    assert.equal(direct(0, '--workers', workers, ...counted).stats.expected, 3)
  // A file without selected tests still reports that its host failed.
  const failing = join(dir, 'failing.spec.mts')
  await writeFile(failing, `import { test } from '@playwright/test'
    process.exitCode = 17
    test('unselected', () => {})
  `)
  for (const files of [[counted[0], failing], [counted[0], failing, counted[1]]]) {
    const report = direct(1, '--workers', '2', '--filter', 'own state a', ...files)
    assert.deepEqual(report.stats, { expected: 1, unexpected: 1, flaky: 0 })
    const broken = report.specs.find(s => s.path === failing)
    assert.match(JSON.stringify(broken), /Discovery failed/)
  }
  const stopped = direct(1, '--workers', '2', '-x', '--filter', 'own state a', counted[0], failing)
  assert.equal(stopped.stats.expected, 0)
  assert.equal(stopped.stats.unexpected, 1)

  const pools = ['a', 'b'].map(name => join(dir, name + '-worker.spec.mts'))
  for (const [i, file] of pools.entries())
    await writeFile(file, `import { test as base, expect } from '@playwright/test'
      const test = base.extend({ worker: [async ({}, use) => {
        expect(globalThis.firstWorker).toBe(undefined)
        globalThis.firstWorker = ${i}
        await use(${i})
      }, { scope: 'worker' }] })
      test('pool ${i}', ({worker}) => expect(worker).toBe(${i}))
    `)
  assert.equal(direct(0, '--workers', '1', ...pools).stats.expected, 2)
  // A context fixture behind another one runs before the page exists.
  await writeFile(spec, `import { test as base, expect } from '@playwright/test'
    const test = base.extend({
      setup: async ({ context }, use) => use(context.pages().length),
      helper: async ({ setup }, use) => use(setup),
    })
    test('pages', async ({ helper, page }) => {
      expect(helper).toBe(0)
      expect(page.context().pages()).toEqual([page])
    })
  `)
  run(0)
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
  assert.match(failed.stderr, /expect\(received\)\.toBe\(expected\)[\s\S]*> \d+ \|/)
  await writeFile(spec, `import { test } from '@playwright/test'
    test('stuck', async () => { await new Promise(() => {}) })
    test('healthy after timeout', async ({page}) => { await page.title() })
  `)
  const timed = run(1, '--timeout', '3000')
  assert.deepEqual(timed.specs.map(s => s.attempts[0].status), ['timedOut', 'passed'])
  await writeFile(spec, `import { test } from '@playwright/test'
    const wait = () => new Promise(resolve => setTimeout(resolve, 1400))
    test('slow', async () => { test.slow(); test.slow(); await wait() })
    test('normal', async () => { test.slow(false); await wait() })
  `)
  const slow = run(1, '--timeout', '1000')
  assert.deepEqual(slow.specs.map(s => s.attempts[0].status), ['passed', 'timedOut'])
  await writeFile(spec, `import { test } from '@playwright/test'
    test('late worker failure', () => { console.error('before exit'); process.exitCode = 17 })
  `)
  const teardown = run(1).specs[0].attempts[0]
  assert.equal(teardown.status, 'failed')
  assert.equal(teardown.error, 'Test host failed during teardown')
  assert.match(teardown.stderr, /before exit\nWorker teardown: exit code 17/)
  console.log('Warm workers: verified context isolation, worker count, log separation, retry and timeout recovery')
} finally {
  await rm(dir,{recursive:true,force:true})
}
