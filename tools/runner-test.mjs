import { spawnSync } from 'node:child_process'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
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
  const log = join(dir, 'outputs')
  await writeFile(path, `import { test, expect } from '@playwright/test'
    import { appendFileSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    test('own output / retry', async (_, info) => {
      const file = test.info().outputPath('result.txt')
      expect(file).toBe(join(info.outputDir, 'result.txt'))
      expect(() => info.outputPath('..', 'outside')).toThrow(/inside/)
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
  console.log('Runner failure, filter, retry and output isolation checks passed')
} finally {
  await rm(dir,{recursive:true, force:true})
}
