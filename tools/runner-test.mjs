import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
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
  assert.match(bad.specs[0].attempts[0].stderr, /AssertionError/)
  for (const strict of [false,true]) {
    const report = run(strict ? 1 : 0, '--filter', 'retry', '--retries', '1', ...(strict ? ['--fail-on-flaky-tests'] : []))
    assert.equal(report.stats.flaky, 1)
    assert.deepEqual(report.specs[0].attempts.map(a=>a.status), ['failed','passed'])
  }
  console.log('Runner failure, filter and retry checks passed')
} finally {
  await rm(dir,{recursive:true, force:true})
}
