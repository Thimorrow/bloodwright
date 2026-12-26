import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// The tests below use the default path in a private temporary directory.
delete process.env.BLOOD_LAST_FAILED_FILE
const runner = fileURLToPath(new URL('../runner/runner', import.meta.url))
const dir = await mkdtemp(join(tmpdir(), 'blood-last-failed-'))
const defaultFile = join(dir, 'test-results', '.last-run.json')
const customPath = 'cache/custom.json'
const customFile = join(dir, customPath)

function run(args, expectedCode) {
  const result = spawnSync(runner, ['--json', ...args], { cwd: dir, encoding: 'utf8', timeout: 10000 })
  assert.ifError(result.error)
  assert.equal(result.status, expectedCode, `${JSON.stringify(args)}\n${result.stdout}\n${result.stderr}`)
  return { ...JSON.parse(result.stdout), stderr: result.stderr }
}

async function script(name, body) {
  await writeFile(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o700 })
}

try {
  const passing = 'passing'
  const failing = "failing 'ä"
  const alias = 'failing-alias'
  await script(passing, 'exit 0')
  await script(failing, 'exit 7')
  await symlink(failing, join(dir, alias))

  const missing = run(['--list', '--last-failed', passing, failing], 0)
  assert.deepEqual(missing.specs.map(spec => spec.path), [passing, failing])
  await assert.rejects(access(join(dir, 'test-results')), { code: 'ENOENT' })

  const first = run(['--workers=2', passing, failing], 1)
  assert.deepEqual(first.stats, { expected: 1, unexpected: 1, flaky: 0 })
  const saved = await readFile(defaultFile, 'utf8')
  const savedTime = (await stat(defaultFile, { bigint: true })).mtimeNs
  assert.deepEqual(JSON.parse(saved).failedTests, [
    { path: await realpath(join(dir, failing)), browser: '', title: '' },
  ])
  const aliases = run(['--list', '--last-failed', '--repeat-each=2', passing, alias], 0)
  assert.deepEqual(aliases.specs.map(spec => spec.path), [alias, alias])
  assert.equal(await readFile(defaultFile, 'utf8'), saved)
  assert.equal((await stat(defaultFile, { bigint: true })).mtimeNs, savedTime)

  const emptyShard = run(['--last-failed', '--shard=1/2', passing, failing], 0)
  assert.deepEqual(emptyShard.specs, [])
  assert.match(emptyShard.stderr, /No tests in shard 1\/2/)
  assert.deepEqual(run(['--last-failed', '--shard=2/2', passing, failing], 1).specs.map(spec => spec.path), [failing])

  await script(failing, 'exit 0')
  const fixed = run(['--last-failed', '--reuse-browser', passing, join(dir, failing)], 0)
  assert.deepEqual(fixed.specs.map(spec => spec.path), [join(dir, failing)])
  const clean = await readFile(defaultFile, 'utf8')
  assert.deepEqual(JSON.parse(clean).failedTests, [])
  assert.deepEqual(run(['--last-failed', passing, failing], 1).specs, [])
  assert.deepEqual(run(['--last-failed', '--pass-with-no-tests', passing, failing], 0).specs, [])

  await script(failing, 'exit 7')
  const listOnlyCache = run(['--list', '--last-failed-file', customPath, failing], 0)
  assert.equal(listOnlyCache.specs.length, 1)
  await assert.rejects(access(join(dir, 'cache')), { code: 'ENOENT' })
  const repeated = run(['--repeat-each=2', '--last-failed-file', customPath, failing], 1)
  assert.equal(repeated.stats.unexpected, 2)
  const custom = await readFile(customFile, 'utf8')
  assert.equal(JSON.parse(custom).failedTests.length, 1)
  const noMatch = run(['--last-failed', `--last-failed-file=${customPath}`, '--filter=passing', passing, failing], 1)
  assert.deepEqual(noMatch.specs, [])
  assert.equal(await readFile(customFile, 'utf8'), custom)
  assert.equal(await readFile(defaultFile, 'utf8'), clean)

  // A retry that passes is remembered only when flaky results cause failure.
  await script('flaky', 'if [ ! -f flaky.marker ]; then touch flaky.marker; exit 1; fi')
  const flakyOptions = ['--last-failed-file', customPath, '--retries=1', 'flaky']
  assert.equal(run(flakyOptions, 0).stats.flaky, 1)
  assert.deepEqual(JSON.parse(await readFile(customFile, 'utf8')).failedTests, [])
  await rm(join(dir, 'flaky.marker'))
  assert.equal(run(['--fail-on-flaky-tests', ...flakyOptions], 1).stats.flaky, 1)
  assert.equal(JSON.parse(await readFile(customFile, 'utf8')).failedTests.length, 1)

  // A foreign last-run file and an invalid custom file are both preserved.
  const foreign = '{"status":"failed","failedTests":["playwright-test-id"]}'
  await writeFile(defaultFile, foreign)
  const preserved = run([passing], 0)
  assert.match(preserved.stderr, /unrecognized Blood last-run format/)
  assert.equal(await readFile(defaultFile, 'utf8'), foreign)
  await writeFile(customFile, 'unrelated contents\n')
  assert.match(run(['--last-failed-file', customPath, passing], 1).stderr, /Cannot save last-run file/)
  assert.equal(await readFile(customFile, 'utf8'), 'unrelated contents\n')
  await rm(customFile)

  const linkedState = join(dir, 'linked-state.json')
  await symlink(defaultFile, linkedState)
  assert.match(run(['--last-failed-file', linkedState, passing], 1).stderr, /expected a regular file/)
  assert.equal(await realpath(linkedState), await realpath(defaultFile))
  assert.equal(await readFile(defaultFile, 'utf8'), foreign)

  // Use the host protocol without loading the client or launching any browser.
  await mkdir(join(dir, 'client'))
  await writeFile(join(dir, 'client', 'spec-host.mjs'), `
    const [path, action, title, browser] = process.argv.slice(2)
    if (path === 'broken.spec.mjs') {
      console.error('fixture discovery error')
      process.exitCode = 1
    } else if (action === 'list') {
      console.log(JSON.stringify(['same title', 'different title']))
    } else if (path === 'a.spec.mjs' && title === 'same title' && browser === 'firefox') {
      process.exitCode = 1
    }
  `)
  for (const spec of ['a.spec.mjs', 'b.spec.mjs', 'broken.spec.mjs']) {
    await writeFile(join(dir, spec), '')
  }
  const projects = ['--project=chromium', '--project=firefox', '--last-failed-file', customPath]
  const projectRun = run([...projects, 'a.spec.mjs', 'b.spec.mjs'], 1)
  assert.deepEqual(projectRun.stats, { expected: 7, unexpected: 1, flaky: 0 })
  const onlyFailed = run(['--list', '--last-failed', ...projects, 'a.spec.mjs', 'b.spec.mjs'], 0)
  assert.deepEqual(onlyFailed.specs, [{ path: 'a.spec.mjs', title: 'same title', browser: 'firefox' }])
  const discoveryError = run(['--last-failed', ...projects, 'b.spec.mjs', 'broken.spec.mjs'], 1)
  assert.deepEqual(discoveryError.specs.map(spec => spec.title), ['discovery'])
  assert.match(discoveryError.stderr, /fixture discovery error/)
  assert.deepEqual(run(['--last-failed', ...projects, 'a.spec.mjs', 'b.spec.mjs'], 1).specs.map(spec => spec.title), ['same title'])

  console.log('Runner last-failed checks passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
