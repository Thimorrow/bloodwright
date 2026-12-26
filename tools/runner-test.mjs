import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const dir = await mkdtemp(join(tmpdir(), 'blood-runner-'))
try {
  const path = join(dir, 'runner.spec.mts')
  await writeFile(path, `import { test, expect } from '@playwright/test'
    test('always fails', async () => { expect(1).toBe(2) })
    test('passes on retry', async (_, info) => { expect(info.retry).toBe(1) })
  `)
  function run(code, ...args) {
    const res = spawnSync('./runner/runner', ['--json', ...args, path], { encoding: 'utf8', timeout: 30000 })
    assert.equal(res.status, code, res.stderr)
    return JSON.parse(res.stdout)
  }
  const bad = run(1, '--filter', 'always')
  assert.equal(bad.stats.unexpected, 1)
  assert.match(bad.specs[0].attempts[0].stderr, /expect\(received\)\.toBe\(expected\)[\s\S]*> \d+ \|/)
  for (const strict of [false,true]) {
    const report = run(strict ? 1 : 0, '--filter', 'retry', '--retries', '1', ...(strict ? ['--fail-on-flaky-tests'] : []))
    assert.equal(report.stats.flaky, 1)
    assert.deepEqual(report.specs[0].attempts.map(a=>a.status), ['failed','passed'])
  }
  const log = join(dir, 'outputs')
  await writeFile(path, `import { test, expect } from '@playwright/test'
    import { appendFileSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    test('own output / retry', async (_, info) => {
      const file = test.info().outputPath('result.txt')
      expect(file).toBe(join(info.outputDir, 'result.txt'))
      expect(() => info.outputPath('..', 'outside')).toThrow(/outputPath is not allowed outside of the parent directory/)
      writeFileSync(file, String(info.retry))
      appendFileSync(${JSON.stringify(log)}, JSON.stringify(info.outputDir) + '\\n')
      expect(info.retry).toBe(1)
    })
  `)
  const retried = run(0, '--reuse-browser', '--retries', '1')
  assert.equal(retried.stats.flaky, 1)
  const outputs = (await readFile(log, 'utf8')).trim().split('\n').map(s => JSON.parse(s))
  assert.equal(new Set(outputs).size, 2)
  for (const [retry, output] of outputs.entries()) {
    assert.ok(output.startsWith(join(process.cwd(), 'test-results', 'own-output-retry-')))
    assert.equal(await readFile(join(output, 'result.txt'), 'utf8'), String(retry))
    await rm(output, {recursive:true})
  }
  // Reload real TypeScript from the Blood runner. A changed snapshot must
  // select only the affected project and title, also with a shared worker.
  const snapshotDir = path + '-snapshots'
  const state = join(dir, 'last.json')
  const opts = ['--last-failed-file', state, '--project=chromium', '--project=firefox', '--reuse-browser']
  await mkdir(snapshotDir)
  await writeFile(path, `import { test, expect } from '@playwright/test'
    import { writeFileSync } from 'node:fs'
    test('reads the baseline from snapshotPath', () => {
      const info = test.info()
      writeFileSync(info.snapshotPath('sample.txt'), 'platform')
      expect('platform').toMatchSnapshot('sample.txt')
      info.snapshotSuffix = 'custom'
      writeFileSync(info.snapshotPath('sample.txt'), 'custom')
      expect('custom').toMatchSnapshot('sample.txt')
    })
  `)
  assert.equal(run(0, ...opts).stats.expected, 2)
  await writeFile(join(snapshotDir, 'name.txt'), 'Ada')
  await writeFile(join(snapshotDir, 'name-firefox.txt'), 'Grace')
  await writeFile(path, `import { test, expect } from '@playwright/test'
    test('matches snapshot', () => expect('Ada').toMatchSnapshot('name.txt'))
    test('unaffected', () => expect(true).toBe(true))
  `)
  const changed = run(1, ...opts)
  assert.deepEqual(changed.stats, {expected:3,unexpected:1,flaky:0})
  const failure = changed.specs.find(spec => spec.outcome === 'unexpected')
  assert.equal(failure.browser, 'firefox')
  assert.match(failure.attempts[0].stderr, /Text snapshots differ/)
  await writeFile(join(snapshotDir, 'name-firefox.txt'), 'Ada')
  const fixed = run(0, ...opts, '--last-failed')
  assert.deepEqual(fixed.specs.map(spec => [spec.browser, spec.title]), [['firefox', 'matches snapshot']])
  assert.deepEqual(JSON.parse(await readFile(state, 'utf8')).failedTests, [])

  console.log('Runner failure, filter, retry and output isolation checks passed')
} finally {
  await rm(dir,{recursive:true, force:true})
}
