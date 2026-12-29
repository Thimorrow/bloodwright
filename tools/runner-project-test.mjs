import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = await mkdtemp(join(tmpdir(), 'blood-runner-projects-'))
try {
  function run(args, expectedCode) {
    const result = spawnSync('./runner/runner', args, { encoding: 'utf8', timeout: 15000 })
    assert.ifError(result.error)
    assert.equal(result.status, expectedCode, `${JSON.stringify(args)}\n${result.stdout}\n${result.stderr}`)
    return result
  }

  const isolated = ['a','b'].map(name => join(dir, name + '.spec.mts'))
  await writeFile(join(dir, 'counter.mts'), 'let i = 0; export const next = () => ++i')
  for (const path of isolated)
    await writeFile(path, `import {test} from '@playwright/test'
      import {next} from './counter.mts'
      test('title ' + next(), () => {})
    `)
  const list = JSON.parse(run(['--list', '--json', ...isolated], 0).stdout)
  assert.deepEqual(list.specs.map(s => s.title), ['title 1', 'title 1'])

  const marker = join(dir, 'firefox-started')
  const spec = join(dir, 'projects.spec.mts')
  await writeFile(spec, `import { test, expect } from '@playwright/test'
    import { existsSync, writeFileSync } from 'node:fs'
    import { setTimeout } from 'node:timers/promises'
    const marker = ${JSON.stringify(marker)}

    test('checks project metadata', async ({ browserName }, info) => {
      expect(info.project.name).toBe(browserName)
      if (browserName === 'firefox') writeFileSync(marker, '')
      if (browserName === 'chromium') {
        const deadline = Date.now() + 3000
        while (!existsSync(marker) && Date.now() < deadline) await setTimeout(10)
        expect(existsSync(marker)).toBe(true)
      }
      console.log(browserName)
    })
  `)

  const help = run(['--help'], 0).stdout
  for (const option of ['-x', '-j, --workers', '--project', '--pass-with-no-tests']) {
    assert.ok(help.includes(option), help)
  }

  const text = run(['--list', '--project', 'webkit', '--project=firefox', spec], 0)
  assert.equal(text.stdout, `[firefox] ${spec} › checks project metadata\n[webkit] ${spec} › checks project metadata\n`)
  assert.match(text.stderr, /Total: 2 tests in 1 file/)
  await assert.rejects(access(marker), { code: 'ENOENT' })

  const browsers = ['chromium', 'firefox', 'webkit']
  for (const [options, expected] of [
    [[], ['chromium']],
    [['--browser=firefox'], ['firefox']],
    [['--browser=all'], browsers],
    [['--browser=chromium', '--project=webkit', '--project', 'firefox', '--project=webkit'], ['firefox', 'webkit']],
  ]) {
    const listed = JSON.parse(run(['--list', '--json', ...options, spec], 0).stdout)
    assert.deepEqual(listed.specs.map(entry => entry.browser), expected)
  }

  const executable = join(dir, 'standalone')
  await writeFile(executable, '#!/bin/sh\necho standalone\n', { mode: 0o700 })
  for (const mode of [[], ['--reuse-browser']]) {
    await rm(marker, { force: true })
    const { stdout } = run(['--json', '-j', '2', '--timeout=6000', ...mode,
      '--project=webkit', '--project', 'chromium', '--project=firefox', executable, spec], 0)
    const report = JSON.parse(stdout)
    assert.deepEqual(report.stats, { expected: 4, unexpected: 0, flaky: 0 })
    assert.deepEqual(report.specs.map(entry => entry.browser), ['', ...browsers])
    assert.deepEqual(report.specs.map(entry => entry.attempts[0].stdout.trim()), ['standalone', ...browsers])
  }

  // One worker boots for discovery. A shard of another engine must not take it.
  const single = join(dir, 'single.spec.mts')
  await writeFile(single, `import { test } from '@playwright/test'
    test('engine', async ({ browser, browserName }) => console.log(browser.browserType().name() + ' ' + browserName))
  `)
  for (const [index, name] of browsers.entries()) {
    if (!process.env[name.toUpperCase()]) continue
    const { stdout } = run(['--json', '--reuse-browser', '--browser', 'all', '--workers', '1', '--shard', `${index + 1}/3`, single], 0)
    assert.deepEqual(JSON.parse(stdout).specs.map(s => [s.browser, s.attempts[0].stdout.trim()]), [[name, `${name} ${name}`]])
  }

  const invalid = run(['--list', '--pass-with-no-tests', '--project=firefox', '--project', 'mobile', spec], 2)
  assert.match(invalid.stderr, /Unknown project 'mobile'.*Available projects: chromium, firefox, webkit/)
  assert.equal(invalid.stdout, '')
  const browserError = run(['--list', '--browser=mobile', spec], 2)
  assert.match(browserError.stderr, /Unknown browser mobile/)
  for (const workers of ['0', '17']) {
    const workerError = run(['-j', workers, spec], 2)
    assert.match(workerError.stderr, /--workers must be between 1 and 16/)
  }

  for (const mode of [[], ['--list']]) {
    const args = ['--json', ...mode, '--project=webkit', '--filter=unmatched-title', spec]
    const empty = run(args, 1)
    const permitted = run(['--pass-with-no-tests', ...args], 0)
    assert.match(empty.stderr, /No tests found\./)
    const emptyReport = mode.length ? { specs: [] } : { stats: { expected: 0, unexpected: 0, flaky: 0 }, specs: [] }
    assert.deepEqual(JSON.parse(empty.stdout), emptyReport)
    assert.deepEqual(JSON.parse(permitted.stdout), emptyReport)

    const missing = run(['--json', '--pass-with-no-tests', ...mode, join(dir, 'missing.spec.mts')], 1)
    assert.match(missing.stderr, /Discovery failed/)
  }

  const failure = join(dir, 'failure.spec.mts')
  await writeFile(failure, `import { test, expect } from '@playwright/test'
    test('first fails every attempt', async () => { expect(1).toBe(2) })
    test('second should not run with -x', async () => {})
  `)
  for (const mode of [[], ['--reuse-browser'], ['--shard=1/1']]) {
    const { stdout, stderr } = run(['--json', '-x', '--max-failures=2', '--retries=1',
      '--pass-with-no-tests', '--project=webkit', ...mode, failure], 1)
    const stopped = JSON.parse(stdout)
    assert.match(stderr, /Stopping after reaching max-failures \(1\)/)
    assert.deepEqual(stopped.stats, { expected: 0, unexpected: 1, flaky: 0 })
    assert.deepEqual(stopped.specs.map(entry => entry.title), ['first fails every attempt'])
    assert.deepEqual(stopped.specs[0].attempts.map(attempt => attempt.status), ['failed', 'failed'])
  }

  console.log('Runner project and CLI compatibility checks passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
