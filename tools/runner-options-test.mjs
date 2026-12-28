import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import assert from 'node:assert/strict'

const dir = await mkdtemp(join(tmpdir(), 'blood-runner-opts-'))
try {
  async function makeScript(name, body) {
    const path = join(dir, name)
    await writeFile(path, `#!/bin/sh\n${body}\n`)
    await chmod(path, 0o700)
    return path
  }

  function run(args, expectedCode, cwd) {
    const res = spawnSync(resolve('runner/runner'), args, { cwd, encoding: 'utf8', timeout: 30000 })
    assert.equal(
      res.status,
      expectedCode,
      `args=${JSON.stringify(args)}\nstdout=${res.stdout}\nstderr=${res.stderr}`
    )
    return res
  }

  // Real JS/TS spec for discovery-only options (no browser launch required).
  const spec = join(dir, 'options.spec.mts')
  await writeFile(spec, `import { test } from '@playwright/test'
    // test.only('commented out', () => {})
    const note = "describe.only('string literal')"
    test('alpha case', async () => {})
    test('beta skip', async () => {})
    test('gamma case', async () => {})
    test('delta case', async () => {})
    test('epsilon case', async () => {})
  `)

  // --list (plain text) with --filter and --grep-invert
  const listed = run(['--list', '--browser', 'chromium', '--filter', 'case', '--grep-invert', 'gamma', spec], 0)
  assert.equal(
    listed.stdout,
    [
      `[chromium] ${spec} › alpha case`,
      `[chromium] ${spec} › delta case`,
      `[chromium] ${spec} › epsilon case`,
      '',
    ].join('\n')
  )
  assert.match(listed.stderr, /Total: 3 tests in 1 file/)

  // --list --json with --repeat-each and --shard partitions deterministically and balances within 1.
  const allRepeated = JSON.parse(run(['--list', '--json', '--repeat-each', '2', spec], 0).stdout)
  assert.equal(allRepeated.specs.length, 10)
  const shardSizes = []
  const seen = []
  for (let i = 1; i <= 3; i++) {
    const part = JSON.parse(
      run(['--list', '--json', '--repeat-each', '2', '--shard', `${i}/3`, spec], 0).stdout
    )
    shardSizes.push(part.specs.length)
    for (const s of part.specs) seen.push(`${s.browser}:${s.title}`)
  }
  assert.deepEqual(shardSizes, [4, 3, 3])
  assert.deepEqual(
    seen,
    allRepeated.specs.map(s => `${s.browser}:${s.title}`)
  )

  // Empty shard exits 0 when tests existed before sharding; empty filter exits 1 even with --shard.
  const emptyShard = run(['--list', '--json', '--filter', 'alpha', '--shard', '2/2', spec], 0)
  assert.deepEqual(JSON.parse(emptyShard.stdout).specs, [])
  assert.match(emptyShard.stderr, /No tests in shard 2\/2\./)
  run(['--list', '--filter', 'nonexistent', '--shard', '1/2', spec], 1)

  // Invalid option values exit 2.
  run(['--repeat-each', '0', spec], 2)
  for (const badShard of ['0/2', '3/2', '1/0', '1', '1/2/3', 'a/b']) {
    run(['--shard', badShard, spec], 2)
  }

  // --forbid-only ignores comments/strings on clean spec, rejects real focused calls.
  run(['--forbid-only', '--list', spec], 0)
  const focused = join(dir, 'focused.spec.mts')
  await writeFile(focused, `import { test } from '@playwright/test'
    test.only('focused', async () => {})
  `)
  const forbidRes = run(['--forbid-only', '--list', focused], 1)
  assert.match(forbidRes.stderr, /--forbid-only.*line 2/)

  // Only walk explicit directories. These fixtures also guard against loading
  // helpers, following links, running programs or importing generated tests.
  const suiteName = "suite ' ; $"
  const suite = join(dir, suiteName)
  const nested = join(suite, 'a', 'nested')
  await mkdir(nested, { recursive: true })
  const first = join(suite, 'a.spec.ts')
  const second = join(nested, '検索.test.mjs')
  const last = join(suite, 'z.spec.js')
  const sentinel = join(dir, 'imports')
  const trap = "throw new Error('unexpected import')"
  await writeFile(last, `import { test } from '@playwright/test'; test('last', () => {})`)
  await writeFile(second, `import { test, expect } from '@playwright/test'
    test('case retry', async (_, info) => expect(info.retry).toBe(1))
    test('case after', async () => {})
  `)
  await writeFile(first, `import { test } from '@playwright/test'
    import { appendFileSync } from 'node:fs'
    appendFileSync(${JSON.stringify(sentinel)}, 'loaded\\n')
    test('case first', () => {})
  `)
  await writeFile(join(suite, '.gitignore'), 'generated/\n**/ignored-*.spec.ts\n')
  await writeFile(join(nested, 'ignored-one.spec.ts'), trap)
  for (const sub of ['node_modules', '.hidden', 'build', 'dist', 'out', 'coverage', 'generated',
    'test-results', 'playwright-report', 'blob-report', 'artifacts']) {
    await mkdir(join(suite, sub))
    await writeFile(join(suite, sub, 'trap.spec.js'), trap)
  }
  for (const name of ['.hidden.test.ts', 'helper.js', 'helper.ts', 'wrong.spec.ts.map']) {
    await writeFile(join(suite, name), trap)
  }
  const program = await makeScript(join(suiteName, 'program'), 'exit 1')
  await symlink(suite, join(nested, 'loop'))
  await symlink(focused, join(suite, 'alias.spec.mts'))
  await symlink(dir, join(suite, 'outside'))
  const noPaths = run(['--json'], 1, suite)
  assert.deepEqual(JSON.parse(noPaths.stdout).specs, [])
  assert.match(noPaths.stderr, /No tests found/)
  const empty = join(dir, 'empty')
  await mkdir(empty)
  assert.deepEqual(JSON.parse(run(['--list', '--json', empty], 1).stdout).specs, [])

  // Keep the first spelling and argument order, with paths sorted per directory.
  const roots = [last, suite + '/', nested, relative(process.cwd(), first), suite, join(suite, 'outside') + '/']
  const found = run(['--list', '--json', '--browser=all', ...roots], 0)
  const expected = [[last, ['last']], [first, ['case first']], [second, ['case retry', 'case after']]]
  assert.deepEqual(JSON.parse(found.stdout).specs, expected.flatMap(([path, titles]) =>
    ['chromium', 'firefox', 'webkit'].flatMap(browser => titles.map(title => ({ path, browser, title })))))
  assert.match(found.stderr, /Total: 12 tests in 3 files/)
  assert.equal(await readFile(sentinel, 'utf8'), 'loaded\n')
  assert.equal(run(['--list', '--filter=program', suite, program], 0).stdout, program + '\n')
  const selection = ['--list', '--json', '--filter=case', '--grep-invert=after', '--repeat-each=2', '--shard=2/3']
  assert.equal(run([...selection, suite], 0).stdout, run([...selection, first, second, last], 0).stdout)

  for (const options of [[], ['--reuse-browser', '--workers=2']]) {
    const report = JSON.parse(run(['--json', '--retries=1', '--filter=case', ...options, suite, first], 0).stdout)
    assert.deepEqual(report.stats, { expected: 2, unexpected: 0, flaky: 1 })
    assert.deepEqual(report.specs.map(s => s.path), [first, second, second])
    assert.deepEqual(report.specs[1].attempts.map(a => a.status), ['failed', 'passed'])
  }
  const broken = join(empty, 'broken.test.ts')
  await writeFile(broken, "throw new Error('broken discovery')")
  const errors = run(['--list', '--json', '--shard=2/2', empty, first], 1)
  assert.match(JSON.parse(errors.stdout).specs[0].error, /broken discovery/)
  await writeFile(broken, "test.only('focused', () => {})")
  assert.match(run(['--forbid-only', '--list', empty], 1).stderr, /--forbid-only.*line 1/)

  const common = join(dir, 'common')
  await mkdir(common)
  await writeFile(join(common, 'one.test.cjs'), `const { test } = require('@playwright/test')
    test('common JS', () => {})
  `)
  await writeFile(join(common, 'two.spec.cts'), `const { test } = require('@playwright/test')
    const title: string = 'common TS'
    test(title, () => {})
  `)
  const commonReport = JSON.parse(run(['--json', common], 0).stdout)
  assert.deepEqual(commonReport.specs.map(s => s.title), ['common JS', 'common TS'])

  // Executable tests: --shard, --repeat-each, --grep-invert, JSON stats omit skipped when zero.
  const log = join(dir, 'calls.log')
  const e1 = await makeScript('e1-alpha', `echo e1 >> "${log}"\necho ok1`)
  const e2 = await makeScript('e2-skip', `echo e2 >> "${log}"\necho ok2`)
  const e3 = await makeScript('e3-gamma', `echo e3 >> "${log}"\necho ok3`)
  const exeRes = run(['--json', '--grep-invert', 'skip', '--repeat-each', '2', e1, e2, e3], 0)
  const exeJson = JSON.parse(exeRes.stdout)
  assert.deepEqual(exeJson.stats, { expected: 4, unexpected: 0, flaky: 0 })
  assert.equal('skipped' in exeJson.stats, false)
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 4)

  // Executable tests: --max-failures stops scheduling remaining specs in serial mode.
  const mfLog = join(dir, 'mf-serial.log')
  const m1 = await makeScript('m1', `echo m1 >> "${mfLog}"\nexit 1`)
  const m2 = await makeScript('m2', `echo m2 >> "${mfLog}"\nexit 1`)
  const m3 = await makeScript('m3', `echo m3 >> "${mfLog}"\nexit 0`)
  const mfRes = run(['--json', '--max-failures', '1', m1, m2, m3], 1)
  const mfJson = JSON.parse(mfRes.stdout)
  assert.equal(mfJson.stats.unexpected, 1)
  assert.equal(mfJson.specs.length, 1)
  assert.equal(await readFile(mfLog, 'utf8'), 'm1\n')
  assert.match(mfRes.stderr, /max-failures \(1\)/)

  // Executable tests: --max-failures stops scheduling unstarted specs in parallel mode.
  const pmfLog = join(dir, 'mf-par.log')
  // p1 fails only once p2 runs. Otherwise the runner may rightly never start p2.
  const p2Started = join(dir, 'p2-started')
  const p1 = await makeScript('p1', `while [ ! -f "${p2Started}" ]; do sleep 0.01; done\necho p1 >> "${pmfLog}"\nexit 1`)
  const p2 = await makeScript('p2', `: > "${p2Started}"\nwhile [ ! -f "${pmfLog}" ]; do sleep 0.01; done\nsleep 0.1\necho p2 >> "${pmfLog}"\nexit 0`)
  const p3 = await makeScript('p3', `echo p3 >> "${pmfLog}"\nexit 0`)
  const pmfRes = run(['--json', '--workers', '2', '--max-failures', '1', p1, p2, p3], 1)
  const pmfJson = JSON.parse(pmfRes.stdout)
  assert.equal(pmfJson.stats.unexpected, 1)
  assert.equal(pmfJson.specs.length, 2)
  assert.ok(!(await readFile(pmfLog, 'utf8')).includes('p3'))

  // Executables exiting 77/78/79 remain normal failures (special codes are JS/TS host only).
  const s77 = await makeScript('exit77', 'exit 77')
  const s78 = await makeScript('exit78', 'exit 78')
  const s79 = await makeScript('exit79', 'exit 79')
  const specialExe = JSON.parse(run(['--json', s77, s78, s79], 1).stdout)
  assert.deepEqual(specialExe.stats, { expected: 0, unexpected: 3, flaky: 0 })
  for (const s of specialExe.specs) assert.equal(s.attempts[0].status, 'failed')

  // --junit writes well-formed XML to a nested directory even when a test fails, escaping XML and stripping ESC.
  const junitPath = join(dir, 'reports', 'junit', 'results.xml')
  const okEsc = await makeScript('ok&<>"', 'printf "hello \\033[32mworld\\033[0m\\n"')
  const failXml = await makeScript('fail-xml', 'printf "bad <tag> & \\"q\\"\\n" >&2\nexit 5')
  run(['--junit', junitPath, okEsc, failXml], 1)
  const xml = await readFile(junitPath, 'utf8')
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'))
  assert.match(xml, /<testsuites tests="2" failures="1" errors="0" skipped="0" time="\d+\.\d{3}">/)
  assert.ok(xml.includes('&amp;&lt;&gt;&quot;'))
  assert.ok(xml.includes('&lt;tag&gt; &amp; &quot;q&quot;'))
  assert.ok(!xml.includes('\x1b'))
  assert.ok(xml.includes('<failure message="exit 5" type="FAILURE">'))
  assert.ok(xml.includes('<system-out>hello [32mworld[0m\n</system-out>'))

  // Sanity: --junit on a passing single executable works too.
  const passXmlPath = join(dir, 'pass.xml')
  run(['--junit', passXmlPath, okEsc], 0)
  const passXml = await readFile(passXmlPath, 'utf8')
  assert.match(passXml, /<testsuites tests="1" failures="0" errors="0" skipped="0"/)

  console.log('Runner options checks passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
