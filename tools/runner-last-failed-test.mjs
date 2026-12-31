import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

// The project command follows Playwright's own options, messages and records.
{
  const dir = mkdtempSync(join(tmpdir(), 'blood project command '));
  const {BLOOD_LAST_FAILED_FILE:_, ...env} = process.env;
  function project(name, files) {
    const root = join(dir, name);
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), {recursive:true});
      writeFileSync(join(root, file), source);
    }
    return (args = [], status = 0) => {
      const result = spawnSync(process.execPath, ['client/project-cli.mjs', root, '--reporter=line', ...args], {encoding:'utf8', timeout:30000, env});
      assert.ifError(result.error);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, status, output);
      return {output, root, ran:[...output.matchAll(/^%%(.+)$/gm)].map(match => match[1])};
    };
  }
  const load = "import { test, expect } from '@playwright/test';\n";
  const say = name => `test('${name}', ({}, info) => console.log('\\n%%' + info.project.name + ' ${name}'));\n`;
  try {
    // One .only decides for every file and project.
    const focus = project('focus', {
      'playwright.config.mjs':"export default {workers:1, projects:[{name:'one'}, {name:'two', testMatch:/b\\.spec/}]};",
      'a.spec.ts':load + say('plain') + say('chosen').replace('test(', 'test.only('), 'b.spec.ts':load + say('other'),
    });
    assert.deepEqual(focus().ran, ['one chosen']);
    assert.match(focus(['--forbid-only'], 1).output, /item focused with '\.only' is not allowed due to the '--forbid-only' CLI flag/);

    const lists = project('lists', {
      'a.spec.ts':load + say('first') + say('second'), 'b.spec.ts':load + say('third') + say('fourth'),
      'some.txt':'# comment\na.spec.ts › second\nb.spec.ts\n',
    });
    const listed = ['--workers=1', '--test-list=' + join(dir, 'lists/some.txt')];
    assert.deepEqual(lists(listed).ran, [' second', ' third', ' fourth']);
    assert.deepEqual(lists(['--workers=1', '--test-list-invert=' + join(dir, 'lists/some.txt')]).ran, [' first']);
    const shuffled = lists(['--workers=1', '--shuffle=seed']).ran;
    assert.deepEqual([...shuffled].sort(), [' first', ' fourth', ' second', ' third']);
    assert.deepEqual(lists(['--workers=1', '--shuffle=seed']).ran, shuffled);

    // Together the shards run every test once, also with random order and repetitions.
    const shards = project('shards', {
      'playwright.config.mjs':"export default {workers:1, projects:[{name:'one'}, {name:'two', fullyParallel:true, dependencies:['setup']}, {name:'setup', testMatch:/prepare/}]};",
      'prepare.ts':load + say('ready'), 'a.spec.ts':load + say('first') + say('second'), 'b.spec.ts':load + say('third') + "test.skip('left out', () => {});\n",
    });
    for (const args of [[], ['--shuffle'], ['--repeat-each=2'], ['--shuffle', '--repeat-each=2']]) {
      const parts = [1, 2, 3].map(n => shards([...args, '--shard=' + n + '/3']).ran.filter(line => line !== 'setup ready'));
      assert.ok(parts.every(part => part.length), JSON.stringify(parts));
      const copies = args.includes('--repeat-each=2') ? 2 : 1;
      assert.deepEqual(parts.flat().sort(), ['one', 'two'].flatMap(name => ['first', 'second', 'third'].flatMap(test => Array(copies).fill(name + ' ' + test))).sort());
    }
    assert.match(shards(['--shard=1/2', '--grep=nothing'], 1).output, /No tests found/);
    const empty = project('empty', {'playwright.config.mjs':'export default {projects:[]};', 'a.spec.ts':load + say('first')});
    assert.match(empty([], 1).output, /No tests found/);
    assert.doesNotMatch(empty([], 1).output, /destructure/);

    // Each machine starts with the same files. Setup only runs on shards that own B.
    for (const reporter of [[], ['--reporter=line,./plan.mjs']]) {
      for (const first of [['a1','a2'], ['a1']]) {
        const second = first.length === 2 ? ['b1','b2'] : ['b1','b2','b3'];
        const parts = [1,2].map(n => {
          const generated = project('generated-' + reporter.length + '-' + first.length + '-' + n, {
            'playwright.config.mjs':`export default {workers:1, fullyParallel:true, projects:[
              {name:'A', testMatch:'a.spec.ts'}, {name:'B', testMatch:'b.spec.ts', dependencies:['setup']},
              {name:'setup', testMatch:'setup.ts'}]};`,
            'a.spec.ts':load + first.map(say).join(''),
            'b.spec.ts':load + second.map(say).join(''),
            'setup.ts':load + `import {appendFileSync} from 'node:fs';
              test('generate', () => appendFileSync('b.spec.ts', ${JSON.stringify(say('new1') + say('new2'))}));`,
            'plan.mjs':'export default class { preprocess() {} }',
          });
          return generated(['--shard=' + n + '/2', ...reporter]).ran;
        });
        assert.deepEqual(parts.flat().sort(), [...first.map(t => 'A ' + t), ...[...second,'new1','new2'].map(t => 'B ' + t)].sort());
        assert.deepEqual(parts[0].filter(t => !t.includes('new')).sort(), first.length === 2 ? ['A a1','A a2'] : ['A a1','B b1']);
      }
    }

    const guarded = project('guarded', {
      'playwright.config.mjs':"export default {projects:[{name:'a',testDir:'a',outputDir:'out'},{name:'b',testDir:'out/.playwright-artifacts-tests'}]};",
      'a/main.spec.ts':load + say('one'), 'out/.playwright-artifacts-tests/source.spec.ts':load + say('two'),
    });
    guarded(['--project=a']);
    assert.ok(existsSync(join(dir, 'guarded/out/.playwright-artifacts-tests/source.spec.ts')));

    // Independent shuffle seeds must not change ownership of generated hook groups.
    const shuffledParts = [1,2].map(n => {
      const suite = project('hooks-' + n, {
        'playwright.config.mjs':`export default {workers:1, fullyParallel:true, projects:[
          {name:'B', testMatch:'b.spec.ts', dependencies:['setup']}, {name:'setup', testMatch:'setup.ts'}]};`,
        'b.spec.ts':load + 'test.beforeAll(() => {});' + ['one','two','three','four'].map(say).join(''),
        'setup.ts':load + `import {appendFileSync} from 'node:fs';
          test('generate', () => appendFileSync('b.spec.ts', ${JSON.stringify(say('extra'))}));`,
      });
      return suite(['--shard=' + n + '/2','--shuffle=seed' + n]).ran;
    });
    assert.deepEqual(shuffledParts.flat().sort(), ['B extra','B four','B one','B three','B two']);

    // A shard remembers its own failures.
    const broken = project('shard-failure', {'a.spec.ts':load + say('first') + say('second'), 'b.spec.ts':load + say('third') + "test('bad', () => { console.log('%%bad'); throw Error('no'); });\n"});
    broken(['--shard=2/2'], 1);
    assert.deepEqual(broken(['--shard=2/2', '--last-failed'], 1).ran, ['bad']);

    const helper = project('helper', {'a.spec.ts':"import './helper';", 'helper.ts':load + `
      test.describe.configure({retries:1});
      test('from helper', ({}, info) => { console.log('%%try'+info.retry); expect(info.retry).toBe(1); });`});
    for (const flags of [[], ['--isolate-tests']])
      assert.deepEqual(helper(flags).ran, ['try0','try1']);

    // A flaky test which fails the run is repeated as well.
    const flaky = project('flaky', {'a.spec.ts':load + say('stable') + "test('shaky', ({}, info) => { console.log('%%shaky' + info.retry); expect(info.retry).toBe(1); });\n"});
    flaky(['--retries=1', '--fail-on-flaky-tests'], 1);
    assert.deepEqual(flaky(['--retries=1', '--last-failed']).ran, ['shaky0', 'shaky1']);

    // Titles which look the same in a path keep their own files.
    const twins = project('twins', {'playwright.config.mjs':"export default {workers:1, preserveOutput:'failures-only'};", 'a.spec.ts':load +
      "import { writeFileSync } from 'node:fs';\ntest('a b', ({}, info) => { writeFileSync(info.outputPath('proof'), ''); throw Error('no'); });\n" +
      "test('a-b', ({}, info) => writeFileSync(info.outputPath('other'), ''));\n"});
    twins([], 1);
    assert.deepEqual(readdirSync(join(dir, 'twins/test-results/a-a-b')).filter(name => name === 'proof'), ['proof']);

    const suffix = project('suffix', {'a.spec.mjs':load + `import {writeFileSync} from 'node:fs';
      for (const name of ['a b', 'a-b', 'a-b-a1dc7'])
        test(name, ({}, info) => writeFileSync(info.outputPath('marker'), name));`});
    suffix(['--workers=1']);
    assert.equal(readdirSync(join(dir,'suffix/test-results')).filter(name => name.startsWith('a-a-b')).length, 3);

    // So do files whose paths look the same, also when they run at once.
    const writes = "import { existsSync, writeFileSync } from 'node:fs';\ntest('same', async ({}, info) => { const own = info.outputPath('own'); expect(existsSync(own)).toBe(false); writeFileSync(own, info.file); await new Promise(resolve => setTimeout(resolve, 300)); });\n";
    const paths = project('paths', {'playwright.config.mjs':'export default {workers:2};', 'a-b.spec.ts':load + writes, 'a/b.spec.ts':load + writes});
    paths();
    const folders = readdirSync(join(dir, 'paths/test-results')).filter(name => name.startsWith('a-b-same'));
    assert.equal(folders.length, 2);
    assert.equal(new Set(folders.map(name => readFileSync(join(dir, 'paths/test-results', name, 'own'), 'utf8'))).size, 2);

    // An artifact folder which holds the tests of another project is not emptied, also not through a link.
    const sources = project('sources', {'playwright.config.mjs':"export default {workers:1, projects:[{name:'one', testDir:'one', outputDir:'two'}, {name:'three', testDir:'one', outputDir:'link'}, {name:'two', testDir:'two', outputDir:'out'}]};",
      'one/a.spec.ts':load + say('a'), 'two/b.spec.ts':load + say('b'), 'out/old.txt':'old'});
    symlinkSync('two', join(dir, 'sources/link'));
    assert.deepEqual(sources(['--project=one', '--project=three']).ran, ['one a', 'three a']);
    assert.ok(existsSync(join(dir, 'sources/out/old.txt')));
    assert.deepEqual(sources(['--project=two']).ran, ['two b']);
    assert.ok(!existsSync(join(dir, 'sources/out/old.txt')));

    // A reporter which looks at the plan changes neither the shards nor their failures.
    const observed = project('planned', {'plan.mjs':"export default class { preprocess() { console.log('%%planned'); } }", 'a.spec.ts':load + say('good') + "test('bad', () => { console.log('%%bad'); throw Error('no'); });\n",
      'playwright.config.mjs':"export default {workers:1, fullyParallel:true, };"});
    const both = '--reporter=line,./plan.mjs';
    assert.deepEqual(observed([both, '--shard=2/2'], 1).ran, ['planned', 'bad']);
    assert.deepEqual(observed([both, '--shard=2/2', '--last-failed'], 1).ran, ['planned', 'bad']);
    const nothing = observed([both, '--shard=1/2', '--grep=nothing'], 1);
    assert.deepEqual(nothing.ran, ['planned']);
    assert.match(nothing.output, /No tests found/);

    const weights = project('weights', {'playwright.config.mjs':"process.env.PWTEST_SHARD_WEIGHTS = '0:0'; export default {};", 'a.spec.ts':load + say('first')});
    assert.match(weights(['--shard=1/2'], 1).output, /needs at least one positive weight/);
    const fraction = project('fraction', {'playwright.config.mjs':'export default {shard:{current:1.5, total:2}};', 'a.spec.ts':load + say('first')});
    assert.match(fraction([], 1).output, /config\.shard\.current must be a positive number/);

    // A beforeAll which works in the retry gives the rest of its group back.
    const recovered = project('recovered', {'a.spec.ts':load + `
      test.describe('group', () => {
        test.beforeAll(({}, info) => { if (!info.retry) throw Error('not yet'); });
        ${say('first')} ${say('second')}
      });`});
    assert.deepEqual(recovered(['--retries=1', '--workers=1']).ran, [' first', ' second']);

    const scope = project('scope', {'a.spec.ts':load + `
      const own = test.extend({shared:[async ({}, use) => use(1), {scope:'worker'}]});
      own.use({shared:[async ({}, use) => use(2), {scope:'test'}]});
      own('uses it', ({shared}) => { console.log('%%' + shared); });`});
    assert.match(scope([], 1).output, /Fixture "shared" has already been registered as a \{ scope: 'worker' \} fixture/);

    // Output of a finished test and of its children stays with that test.
    const owned = project('owned', {'playwright.config.mjs':"export default {workers:1};",
      'owner.mjs':"export default class { onStdOut(chunk, test) { for (const [word] of String(chunk).matchAll(/late-\\w+/g)) process.stdout.write('%%' + word + ' ' + test?.title + '\\n'); } }",
      'a.spec.ts':load + `import { spawn, spawnSync } from 'node:child_process';
        test('starts', () => {
          setTimeout(() => console.log('late-timer'), 300);
          const script = "setTimeout(() => console.log('late-grandchild'), 350)";
          spawnSync(process.execPath, ['-e',
            "require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(script) + "], {stdio:'inherit'}).unref()"
          ], {stdio:'inherit'});
          spawn(process.execPath, ['-e', "setTimeout(() => console.log('late-child'), 200)"], {stdio:'inherit'});
        });
        test('waits', async () => {
          const child = spawn(process.execPath, ['-e', "console.log('late-own')"], {stdio:'inherit'});
          await new Promise(resolve => child.once('exit', resolve));
          await new Promise(resolve => setTimeout(resolve, 900));
        });`});
    assert.deepEqual(owned(['--reporter=./owner.mjs']).ran.sort(), ['late-child starts', 'late-grandchild starts', 'late-own waits', 'late-timer starts']);

    // A failed test keeps its own stderr, without the errors which its host prints.
    const loud = project('loud', {'a.spec.ts':load + "test('loud', () => { console.error('%%mine'); throw Error('%%no'); });\n",
      'errors.mjs':"export default class { onTestEnd(test, {stderr, errors}) { process.stdout.write('\\n%%' + JSON.stringify([stderr.join(''), errors.length]) + '\\n'); } }"});
    for (const args of [[], ['--isolate-tests']])
      assert.deepEqual(loud(['--reporter=./errors.mjs', ...args], 1).ran.at(-1), JSON.stringify(['%%mine\n', 1]));

    const verbose = project('verbose', {
      'check.mjs':`export default class {
        onTestEnd(test, result) {
          const length = chunks => chunks.reduce((n, chunk) => n + chunk.length, 0);
          console.log('%%' + [length(result.stdout), length(result.stderr), Buffer.isBuffer(result.stderr[0])].join('/'));
        }
      }`,
      'a.spec.ts':load + `import {spawnSync} from 'node:child_process';
        test('verbose', () => {
          spawnSync(process.execPath, ['-e', 'process.stdout.write("x".repeat(1048576))'], {stdio:'inherit'});
          process.stderr.write(Buffer.alloc(1048576, 255));
        });`,
    });
    assert.deepEqual(verbose(['--reporter=./check.mjs']).ran, ['262144/262144/true']);

    // Many children do not leave files open.
    const many = project('many', {'a.spec.ts':load + `import { spawn, spawnSync } from 'node:child_process';
      import { readdirSync } from 'node:fs';
      test('many', async () => {
        const open = () => readdirSync('/dev/fd').length, before = open();
        for (let i = 0; i < 20; ++i) {
          spawnSync('true', {stdio:'inherit'});
          await new Promise(resolve => spawn('true', {stdio:'inherit'}).once('close', resolve));
        }
        expect(open() - before).toBeLessThan(10);
      });`});
    many();

    // A failure ends its serial group and a broken beforeAll its own group, although a new worker runs the next tests.
    const fails = (title, body = "throw Error('no');") => "test('" + title + "', ({}, info) => { console.log('%%" + title + "' + info.retry); " + body + ' });\n';
    const groups = project('groups', {'a.spec.ts':load + `
      test.describe.serial('serial', () => {
        ${fails('stops')} ${fails('lost')}
        test.describe('inner', () => { ${fails('lost too')} });
      });
      test.describe.serial('recovers', () => { ${fails('flaky', "if (!info.retry) throw Error('no');")} ${fails('goes on', '')} });
      test.describe('setup', () => {
        test.beforeAll(() => { throw Error('no setup'); });
        ${fails('never')} ${fails('never either')}
      });
      ${fails('independent', '')}`});
    const stopped = groups([], 1);
    assert.deepEqual(stopped.ran, ['stops0', 'flaky0', 'independent0']);
    assert.match(stopped.output, /3 failed\n[^]*4 did not run\n[^]*1 passed/);
    const retried = groups(['--retries=1'], 1);
    assert.deepEqual(retried.ran, ['stops0', 'stops1', 'flaky0', 'flaky1', 'goes on0', 'independent0']);
    assert.match(retried.output, /2 failed\n[^]*1 flaky\n[^]*3 did not run\n[^]*2 passed/);

    // Whatever a finished test left behind does not hold up the run.
    const timers = project('timers', {'a.spec.ts':load + "test('timer', () => { setInterval(() => {}, 1000); });\n"});
    const started = performance.now();
    timers();
    assert.ok(performance.now() - started < 8000);

    // Mistakes in a config name the option and end with 1.
    for (const [index, [source, message]] of [
      ["{retries:-1}", /config\.retries must be a non-negative number/],
      ["{projects:[{name:'a', dependencies:['b']}]}", /Project 'a' depends on unknown project 'b'/],
      ["{testDir:5}", /config\.testDir must be a string/],
    ].entries()) assert.match(project('wrong' + index, {'playwright.config.mjs':'export default ' + source, 'a.spec.ts':load + say('never')})([], 1).output, message);

    // The record has Playwright's format and place.
    const failing = project('failing', {'a.spec.ts':load + say('fine') + "test('broken', () => { expect(1).toBe(2); });\n"});
    const {root} = failing(['--workers=1'], 1);
    const record = JSON.parse(readFileSync(join(root, 'test-results/.last-run.json'), 'utf8'));
    assert.equal(record.status, 'failed');
    assert.equal(record.failedTests.length, 1);
    assert.deepEqual(failing(['--workers=1', '--last-failed'], 1).ran, []);

    // A file which cannot load does not hide the reason, and other errors do not end the worker silently.
    const loading = project('loading', {'a.spec.ts':load + say('fine'), 'b.spec.ts':"throw new Error('cannot load');"});
    assert.match(loading([], 1).output, /Error: cannot load[\s\S]*b\.spec\.ts:1/);
    const late = project('late', {'a.spec.ts':load + "test('late', async () => { setTimeout(() => { throw new Error('too late'); }, 5); await new Promise(f => setTimeout(f, 200)); });"});
    assert.match(late([], 1).output, /too late/);

    // Retries of a describe block may exceed those of the project.
    const retries = project('retries', {'a.spec.ts':load + `test.describe('more', () => { test.describe.configure({retries:2});
      test('third time', ({}, info) => { console.log('\\n%%' + info.retry); expect(info.retry).toBe(2); }); });`});
    assert.deepEqual(retries().ran, ['0', '1', '2']);

    // A reporter can change the plan before the first test.
    const plan = project('plan', {
      'playwright.config.mjs':"export default {workers:1, reporter:'./reporter.mjs'};",
      'reporter.mjs':`export default class {
        async preprocess({suite, testRun}) { for (const test of suite.allTests()) if (test.title === 'left out') testRun.exclude(test); }
        onTestEnd(test) { console.log('%%' + test.title); } };`,
      'a.spec.ts':load + say('kept') + say('left out'),
    });
    const planned = spawnSync(process.execPath, ['client/project-cli.mjs', join(dir, 'plan')], {encoding:'utf8', timeout:30000, env});
    assert.equal(planned.status, 0, planned.stdout + planned.stderr);
    assert.deepEqual(planned.stdout.match(/^%%.+$/gm), ['%%kept']);

    if (process.env.CHROMIUM) {
      // The baseline of an ARIA snapshot goes into the source of the test.
      const aria = project('aria', {'a.spec.ts':load + "test('aria', async ({page}) => {\n  await page.setContent('<h1>hello</h1>');\n  await expect(page.locator('body')).toMatchAriaSnapshot(`- heading \"bye\"`);\n});\n"});
      aria(['--update-snapshots=all', '--update-source-method=overwrite']);
      assert.match(readFileSync(join(dir, 'aria/a.spec.ts'), 'utf8'), /- heading "hello" \[level=1\]/);
    }
    console.log('Project command checks passed');
  } finally { rmSync(dir, {recursive:true, force:true}); }
}
