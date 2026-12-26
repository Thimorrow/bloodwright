// Baselines through the public CLI: creation, updates, templates and retries.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'

const dir = await mkdtemp(join(tmpdir(), 'blood-snapshots-'))
const env = {...process.env, BLOOD_LAST_FAILED_FILE:join(dir, 'last.json')}
delete env.BLOOD_UPDATE_SNAPSHOTS
delete env.BLOOD_IGNORE_SNAPSHOTS
function run(status, cwd, ...args) {
  const result = spawnSync(process.execPath, ['client/project-cli.mjs', cwd, '--json', ...args], {env, encoding:'utf8', timeout:30000})
  assert.equal(result.status, status, result.stdout + result.stderr)
  const report = JSON.parse(result.stdout)
  // Without a config the artifacts of failed tests stay in the working directory.
  for (const {stderr} of report.specs.flatMap(spec => spec.attempts))
    for (const [, path] of (stderr ?? '').matchAll(/actual: '(.*test-results.*)'/g)) outputs.add(dirname(path))
  return report
}

const outputs = new Set()
try {
  // A page and text without a config, in the default location.
  const plain = join(dir, 'plain')
  await mkdir(plain)
  const spec = join(plain, 'a.spec.ts')
  const body = (text, color) => `import { test, expect } from '@playwright/test'
    test('shows status', async ({ page }) => {
      await page.setContent('<body style="background:${color}">')
      await expect(page).toHaveScreenshot()
      expect('${text}').toMatchSnapshot('status.txt')
      console.log('reached the end')
    })`
  await writeFile(spec, body('one', 'red'))
  const image = join(plain, `a.spec.ts-snapshots/shows-status-1-chromium-${process.platform}.png`)
  const text = join(plain, `a.spec.ts-snapshots/status-chromium-${process.platform}.txt`)

  const refused = run(1, plain, '--update-snapshots=none', spec)
  assert.match(refused.specs[0].attempts[0].stderr, /snapshot doesn't exist/)
  assert.equal(existsSync(image), false)
  // Warm workers and separate processes report the new files once.
  for (const mode of [['--reuse-browser'], []]) {
    await rm(join(plain, 'a.spec.ts-snapshots'), {recursive:true, force:true})
    const created = run(1, plain, '--retries', '2', ...mode, spec)
    assert.equal(created.stats.unexpected, 1)
    assert.equal(created.specs[0].attempts.length, 1, 'A retry would accept the new baseline')
    assert.match(created.specs[0].attempts[0].stderr, /shows-status-1.*writing actual[\s\S]*status.*writing actual/)
    assert.match(created.specs[0].attempts[0].stdout, /reached the end/)
    assert.equal(run(0, plain, ...mode, spec).stats.expected, 1)
  }

  const before = await readFile(image)
  await writeFile(spec, body('two', 'blue'))
  run(1, plain, spec)
  run(0, plain, '--ignore-snapshots', spec)
  assert.deepEqual(await readFile(image), before)
  // The path after -u is a test file, not a mode.
  run(0, plain, '-u', spec)
  assert.equal(await readFile(text, 'utf8'), 'two')
  assert.notDeepEqual(await readFile(image), before)
  assert.equal(run(0, plain, spec).stats.expected, 1)

  // Configured projects: a template, comparison defaults and CLI precedence.
  const configured = join(dir, 'configured')
  await mkdir(join(configured, 'tests/deep'), {recursive:true})
  await writeFile(join(configured, 'playwright.config.ts'), `export default {
    testDir:'tests', retries:1, updateSnapshots:'none',
    snapshotPathTemplate:'shots/{projectName}/{testFilePath}/{arg}{ext}',
    expect:{toHaveScreenshot:{stylePath:'hide.css', pathTemplate:'images/{arg}{ext}'}},
    projects:[{name:'one'}, {name:'two', ignoreSnapshots:true}],
  }`)
  await writeFile(join(configured, 'hide.css'), 'time { display: none }')
  await writeFile(join(configured, 'tests/deep/b.spec.ts'), `import { test, expect } from '@playwright/test'
    test('uses the template', async ({ page }) => {
      await page.setContent('<time>' + Math.random() + '</time>')
      await expect(page).toHaveScreenshot(['home', 'page.png'])
      expect('ready').toMatchSnapshot()
    })`)
  assert.deepEqual(run(1, configured).stats, {expected:1, unexpected:1, flaky:0})
  run(1, configured, '--update-snapshots=default')
  assert.ok(existsSync(join(configured, 'images/home/page.png')))
  assert.equal(await readFile(join(configured, 'shots/one/deep/b.spec.ts/uses-the-template-1.txt'), 'utf8'), 'ready')
  assert.equal(existsSync(join(configured, 'shots/two')), false)
  assert.equal(run(0, configured).stats.expected, 2)
  // Terminal and JSON reports list each failure at its place in the spec.
  await writeFile(join(configured, 'tests/deep/b.spec.ts'), `import { test, expect } from '@playwright/test'
    interface Order { id: number }
    test('two failures', () => {
      const order: Order = {id:1}
      expect.soft(order.id).toBe(2)
      expect('new').toMatchSnapshot('fresh.txt')
    })`)
  for (const reporter of ['list', 'json']) {
    const report = spawnSync(process.execPath, ['client/project-cli.mjs', configured, '--project=one', '--retries=0', '--reporter=' + reporter],
      {env, encoding:'utf8'})
    assert.equal(report.status, 1, report.stderr)
    if (reporter === 'list') {
      assert.match(report.stderr, /1\) \[one\] › deep\/b\.spec\.ts:3:5 › two failures\n[\s\S]*Expected: 2[\s\S]*> 5 \| +expect\.soft[\s\S]*fresh\.txt[\s\S]*> 6 \|[\s\S]*1 failed/)
      assert.doesNotMatch(report.stderr, /AggregateError|spec-host/)
    } else {
      const {errors} = JSON.parse(report.stdout).suites[0].specs[0].tests[0].results[0]
      assert.deepEqual(errors.map(e => e.location.line), [5, 6])
    }
  }
  const invalid = spawnSync(process.execPath, ['client/project-cli.mjs', configured, '--update-snapshots=some'], {env, encoding:'utf8'})
  assert.equal(invalid.status, 2)
  assert.match(invalid.stderr, /Invalid snapshot update mode: some/)
  console.log('Runner snapshot checks passed')
} finally {
  for (const path of [dir, ...outputs]) await rm(path, {recursive:true, force:true})
}
