// End-to-end tests, using only small local JS/TS fixture projects.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInlineTest, startInteractiveTest, parseTestRunnerOutput } from './reference-inline.mjs';

async function run(files, params, env, options) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-plan-'));
  try { return await runInlineTest({outputPath: () => dir}, files, params, env, options); }
  finally { rmSync(dir, {recursive:true, force:true}); }
}

const preamble = "import { test, expect } from '@playwright/test';\n";

test('parallel slots synchronize through files and have different process IDs', async () => {
  const files = {};
  for (const [i, other] of [[0, 1], [1, 0]]) {
    files[i + '.spec.ts'] = preamble + `
      import { writeFileSync, existsSync } from 'node:fs';
      test('rendezvous', async ({}, info) => {
        expect(info.workerIndex).toBe(${i});
        expect(info.parallelIndex).toBe(${i});
        expect(process.env.TEST_PARALLEL_INDEX).toBe('${i}');
        writeFileSync('${i}.ready', 'ready');
        while (!existsSync('${other}.ready')) await new Promise(resolve => setTimeout(resolve, 10));
        console.log('%%pid' + process.pid);
      });
    `;
  }
  const result = await run(files, {workers:2, timeout:5000});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 2);
  assert.equal(new Set(result.outputLines).size, 2);
});

test('serial attempts restart in a fresh process, keeping unrelated tests on their first attempt', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      let state = 0;
      test.describe.serial('together', () => {
        test('prepare', () => {
          expect(++state).toBe(1);
          console.log('%%prepare-' + test.info().retry);
        });
        test('verify', () => {
          expect(state).toBe(1);
          console.log('%%verify-' + test.info().retry);
          expect(test.info().retry).toBe(1);
        });
        test('finish', () => console.log('%%finish'));
      });
      test('other', () => console.log('%%other-' + test.info().retry));
    `,
  }, {workers:1, retries:1});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 3);
  assert.equal(result.flaky, 1);
  assert.deepEqual(result.outputLines, ['prepare-0', 'verify-0', 'prepare-1', 'verify-1', 'finish', 'other-0']);
  assert.deepEqual(result.results.slice(0, 2).map(item => item.workerIndex), [0, 1]);
});

test('static skips have no worker, discovery output is distinct from execution', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      console.log('%%loaded-' + process.env.TEST_WORKER_INDEX);
      test.skip('disabled', () => console.log('%%unreachable'));
    `,
  });
  assert.equal(result.passed, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.results[0].workerIndex, -1);
  assert.deepEqual(result.outputLines, ['loaded-undefined']);
});

test('a process that exits without replying cannot pass and conditionally retries', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.describe.configure({retries:[{count:1, condition:/worker process exited unexpectedly/}]});
      test('restart', () => { if (!test.info().retry) process.exit(0) });
      test('different failure', () => { throw Error('different'); });
    `,
  }, {workers:1});
  assert.equal(result.exitCode, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.flaky, 1);
  assert.deepEqual(result.results.map(item => item.status), ['failed', 'passed', 'failed']);
});

test('an all-filtered shard never runs setup for another project', async () => {
  const result = await run({
    'playwright.config.ts': `export default { projects:[
      {name:'start', testMatch:'setup.ts'}, {name:'tests', dependencies:['start']},
    ] };`,
    'setup.ts': preamble + "test('setup', () => { throw Error('must not run'); });",
    'a.spec.ts': preamble + "test('one', () => {});",
  }, {workers:1, shard:'2/2'});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.results.length, 0);
});

test('a project failure blocks children but keeps their setup teardown', async () => {
  const result = await run({
    'playwright.config.ts': `export default {maxFailures:1, projects:[
      {name:'start', teardown:'close'}, {name:'child', dependencies:['start']},
      {name:'close'}, {name:'unrelated'},
    ]};`,
    'a.spec.ts': preamble + `
      test('project', () => {
        console.log('%%' + test.info().project.name);
        if (test.info().project.name === 'start') throw Error('setup failed');
      });
    `,
  }, {workers:1, project:'child'});
  assert.equal(result.exitCode, 1);
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 1);
  assert.equal(result.didNotRun, 1);
  assert.deepEqual(result.outputLines, ['start', 'close']);
});

test('only synthetic fixture changes propagate to dependents, including deletions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-plan-env-'));
  const info = {outputPath: () => dir};
  try {
    const result = await runInlineTest(info, {
      'playwright.config.ts': `export default {projects:[
        {name:'seed'}, {name:'child', dependencies:['seed']}, {name:'other'},
      ]};`,
      'a.spec.ts': preamble + `
        test('project', () => {
          expect(process.env.BLOOD_UPSTREAM_REFERENCE).toBeUndefined();
          if (test.info().project.name === 'seed') {
            delete process.env.FIXTURE_DEFAULT;
            process.env.FIXTURE_NEW = 'from seed';
          } else if (test.info().project.name === 'child') {
            expect(process.env.FIXTURE_DEFAULT).toBeUndefined();
            expect(process.env.FIXTURE_NEW).toBe('from seed');
          } else {
            expect(process.env.FIXTURE_DEFAULT).toBe('initial');
            expect(process.env.FIXTURE_NEW).toBeUndefined();
          }
        });
      `,
    }, {workers:1}, {FIXTURE_DEFAULT:'initial'});
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.passed, 3);
    await assert.rejects(runInlineTest(info, {}, {}, {BLOOD_DRIVER:'other'}), /Unsupported inline option/);
    await assert.rejects(runInlineTest(info, {}, {}, {PATH:'other'}), /Unsupported inline option/);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('unknown fixtures fail during discovery and earlier callbacks never run', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test('valid', () => console.log('%%unreachable'));
      test('invalid', ({missing}) => {});
    `,
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Test has unknown parameter "missing"/);
  assert.equal(result.results.length, 0);
  assert.deepEqual(result.outputLines, []);
});

test('a cycle in an unused fixture is diagnosed with the definition site', async () => {
  const result = await run({
    'setup.spec.ts': preamble + `
      const derived = test.extend({
        a: ({b}, use) => use(b),
        b: ({a}, use) => use(a),
      });
      derived('unreachable', () => console.log('%%incorrect'));
    `,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results.length, 0);
  assert.match(result.output, /"a" -> "b" -> "a" form a dependency cycle: setup.spec.ts:3/);
  assert.deepEqual(result.outputLines, []);
});

test('fixture values can be promises and fixture names can include then', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      const derived = test.extend({
        then: ({}, use) => use(() => 123),
        promise: ({}, use) => use(Promise.resolve(42)),
      });
      derived('values', async ({then, promise}) => {
        expect(then()).toBe(123);
        expect(typeof promise.then).toBe('function');
        expect(await promise).toBe(42);
      });
    `,
  }, {timeout: 3000});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 1);
});

test('cooperative timeout runs hooks and fixture cleanup before a fresh worker', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      const derived = test.extend({
        token: async ({}, use, info) => {
          await use(11);
          console.log('%%fixture-' + info.status);
          await info.attach('evidence', {body:Buffer.from('abc'), contentType:'text/plain'});
        },
      });
      derived.afterEach(({}, info) => console.log('%%hook-' + info.status));
      derived('late', async ({token}) => {
        expect(token).toBe(11);
        test.setTimeout(150);
        await new Promise(() => {});
      });
      derived('ok', () => {});
    `,
  }, {workers:1, timeout:3000});
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(result.results.map(r => [r.status, r.workerIndex]), [['timedOut', 0], ['passed', 1]]);
  assert.deepEqual(result.outputLines, ['hook-timedOut', 'fixture-timedOut', 'hook-passed']);
  const [evidence, context] = result.results[0].attachments;
  assert.deepEqual(evidence, {name:'evidence', body:'YWJj', contentType:'text/plain'});
  // As in Playwright, every failed attempt leaves its error context.
  assert.equal(context.name, 'error-context');
  assert.equal(result.results[0].attachments.length, 2);
});

test('native watchdog stops a synchronous callback even after a timeout override', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test('blocked', () => {
        test.setTimeout(150);
        const until = Date.now() + 3000;
        while (Date.now() < until) {}
        console.log('%%unreachable');
      });
      test('next', () => console.log('%%continued'));
    `,
  }, {workers:1, timeout:6000});
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(result.results.map(r => r.status), ['timedOut', 'passed']);
  assert.deepEqual(result.outputLines, ['continued']);
});

test('a worker teardown fault fails the command but keeps both passed test outcomes', async () => {
  const result = await run({
    'worker.spec.ts': preamble + `
      const derived = test.extend({
        worker: [async ({}, use) => {
          await use(42);
          throw Error('close failed');
        }, {scope:'worker'}],
      });
      derived('first', ({worker}) => expect(worker).toBe(42));
      derived('second', ({worker}) => expect(worker).toBe(42));
    `,
  }, {workers:1, retries:1});
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.report.errors.length, 1);
  assert.match(result.report.errors[0].message, /close failed/);
  assert.equal(result.passed, 2);
  assert.equal(result.failed, 0);
  assert.deepEqual(result.results.map(r => r.status), ['passed', 'passed']);
});

test('beforeAll timeout retires only that subtree and cleanup has its own budget', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.describe('setup failure', () => {
        test.beforeAll(async () => { test.setTimeout(100); await new Promise(() => {}); });
        test.afterAll(async () => {
          await new Promise(done => setTimeout(done, 180));
          console.log('%%closed');
        });
        test('first', () => console.log('%%unreachable'));
        test('second', () => console.log('%%unreachable'));
      });
      test('outside', () => console.log('%%ran'));
    `,
  }, {workers:1, timeout:2000});
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.failed, 1);
  assert.equal(result.didNotRun, 1);
  assert.equal(result.passed, 1);
  assert.deepEqual(result.outputLines, ['closed', 'ran']);
  assert.match(result.output, /"beforeAll" hook timeout of 100ms exceeded/);
});

test('a config importing test hooks fails before spec execution', async () => {
  const result = await run({
    'playwright.config.ts': "import './helper'; export default {};",
    'helper.ts': preamble + 'test.beforeEach(() => {});',
    'spec.test.ts': preamble + "test('not executed', () => console.log('%%invalid'));",
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results.length, 0);
  assert.match(result.output, /did not expect test.beforeEach/);
  assert.deepEqual(result.outputLines, []);
});

test('a failing beforeEach blocks the body and keeps remaining hooks', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.beforeEach(() => { throw Error('before failed'); });
      test.beforeEach(() => console.log('%%second hook'));
      test.afterEach(({}, info) => console.log('%%' + info.status + ': ' + info.errors[0].message));
      test('body', () => console.log('%%unreachable'));
    `,
  });
  assert.equal(result.failed, 1, result.output);
  assert.deepEqual(result.outputLines, ['second hook', 'failed: before failed']);
});

test('after exclusive work ends, two independent groups can rendezvous', async () => {
  const files = {
    '0.spec.ts': preamble + `
      import { writeFileSync } from 'node:fs';
      test('exclusive', {lock:'-exclusive-'}, async () => {
        await new Promise(resolve => setTimeout(resolve, 120));
        writeFileSync('ready', '');
      });
    `,
  };
  for (const [a, b] of [['1','2'], ['2','1']]) {
    files[a + '.spec.ts'] = preamble + `
      import { writeFileSync, existsSync } from 'node:fs';
      test('rendezvous', {lock:'${a}'}, async ({}, info) => {
        expect(info.locks).toEqual(['${a}']);
        expect(existsSync('ready')).toBe(true);
        writeFileSync('${a}.ready', '');
        while (!existsSync('${b}.ready')) await new Promise(resolve => setTimeout(resolve, 10));
        console.log('%%worker=' + info.workerIndex);
      });
    `;
  }
  const result = await run(files, {workers:2, timeout:3000});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 3);
  assert.equal(new Set(result.outputLines).size, 2);
});

test('titles carry inherited locks even when describe.configure follows the test', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.describe('suite', {lock:'initial'}, () => {
        test('first', {lock:['inner', 'initial']}, ({}, info) => {
          expect(info.locks.slice().sort()).toEqual(['extra', 'initial', 'inner']);
        });
        test.describe.configure({lock:'extra'});
      });
    `,
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 1);
});

test('file attachments preserve bytes after teardown and cannot escape the fixture', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      import { writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
      test('artifact', async ({}, info) => {
        const path = info.outputPath('data.txt');
        writeFileSync(path, 'proof');
        await info.attach('../my note', {path});
        rmSync(path);
        expect(readFileSync(info.attachments[0].path, 'utf8')).toBe('proof');
        await test.step('binary', async step => {
          await step.attach('raw', {body:Buffer.from([0, 0xff])});
          await step.attach('empty', {body:''});
        });
        symlinkSync(info.attachments[0].path, 'alias.txt');
        await expect(info.attach('invalid', {path:'alias.txt'})).rejects.toThrow(/symlink/);
        await expect(info.attach('denied', {path:'../never-read.txt'})).rejects.toThrow(/outside project/);
      });
    `,
  });
  assert.equal(result.exitCode, 0, result.output);
  const [file, raw, empty] = result.results[0].attachments;
  assert.equal(file.name, '../my note');
  assert.match(file.path, /attachments[\\/]-my-note-[0-9a-f]{40}\.txt$/);
  assert.equal(file.contentType, 'text/plain');
  assert.deepEqual(raw, {name:'raw', body:'AP8=', contentType:'application/octet-stream'});
  assert.deepEqual(empty, {name:'empty', body:'', contentType:'text/plain'});
});

test('attachment diagnostics truncate text and do not render binary contents', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test('failure', async ({}, info) => {
        await info.attach('big', {body:'A'.repeat(500)});
        await info.attach('binary', {body:Buffer.from([66,66,66])});
        throw Error('diagnostic');
      });
    `,
  });
  assert.equal(result.failed, 1);
  assert.ok(result.output.includes('A'.repeat(300) + '...'));
  assert.ok(!result.output.includes('A'.repeat(301)));
  assert.ok(!result.output.includes('BBB'));
});

test('output cleanup never removes sources or follows a redirected destination', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-plan-files-'));
  const info = {outputPath: () => dir};
  const {existsSync, symlinkSync, writeFileSync, mkdirSync} = await import('node:fs');
  try {
    const source = {'a.test.ts':preamble + "test('a', () => {});"};
    const sentinel = join(dir, 'keep');
    mkdirSync(sentinel);
    writeFileSync(join(sentinel, 'sentinel.txt'), 'preserve');
    symlinkSync(sentinel, join(dir, 'redirect'));
    await assert.rejects(runInlineTest(info, source, {output:'.'}), /contain project sources/);
    await assert.rejects(runInlineTest(info, source, {output:'redirect'}), /symlink/);
    await assert.rejects(runInlineTest(info, source, {output:'../unrelated'}), /outside project/);
    assert.ok(existsSync(join(dir, 'a.test.ts')));
    assert.ok(existsSync(join(sentinel, 'sentinel.txt')));
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('retry artifacts, project IDs, and nested snapshot paths stay distinct', async () => {
  const result = await run({
    'playwright.config.js': "module.exports = {projects:[{name:'same'}, {name:'same'}]};",
    'my.test.ts': preamble + `
      test('output path', async ({}, info) => {
        info.snapshotSuffix = 'unit';
        expect(info.snapshotPath('folder', 'a.txt')).toContain('folder/a-same-unit.txt');
        expect(info.snapshotPath('a.yml', {kind:'aria'})).toContain('snapshots/a.yml');
        expect(() => info.snapshotPath('..', 'outside.txt')).toThrow(/snapshot directory/);
        console.log('%%' + info.outputDir.split('/').pop());
        if (!info.retry) throw Error('again');
      });
    `,
  }, {workers:1, retries:'1'});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.flaky, 2);
  assert.deepEqual(result.outputLines, [
    'my-output-path-same', 'my-output-path-same-retry1', 'my-output-path-same1', 'my-output-path-same1-retry1',
  ]);
});

test('one project catalog loads each helper once while file registries remain separate', async () => {
  const files = {
    'setup.ts': `
      console.log('%%load-' + (process.env.TEST_WORKER_INDEX ?? 'catalog'));
      export { test } from '@playwright/test';
    `,
    'empty.spec.ts': 'export const empty = 1;',
  };
  for (const name of ['a','b','c']) files[name + '.spec.ts'] = `
    import { test } from './setup';
    test('same', () => console.log('%%run-${name}'));
  `;
  const result = await run(files, {workers:1});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 3);
  assert.deepEqual(result.outputLines, ['load-catalog','load-0','run-a','run-b','run-c']);
  assert.deepEqual(result.report.suites.map(s => s.title), ['a.spec.ts','b.spec.ts','c.spec.ts']);
});

test('one bad module prevents all project callbacks and keeps its real path', async () => {
  const result = await run({
    'a.spec.ts': preamble + "test('a', () => console.log('%%wrong'));",
    'b.spec.ts': "throw Error('catalog failure');",
    'c.spec.ts': preamble + "test('c', () => console.log('%%wrong'));",
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(result.outputLines, []);
  assert.equal(result.results.length, 0);
  assert.equal(result.report.errors.length, 1);
  assert.match(result.report.errors[0].message, /catalog failure/);
  assert.match(result.report.errors[0].message, /b\.spec\.ts/);
});

test('incompatible helper overrides fail before the affected callback starts', async () => {
  const files = {
    'setup.ts': `
      import { test as base } from '@playwright/test';
      export const test = base.extend({key:[async ({}, use) => use('initial'), {scope:'worker'}]});
      test.use({key:'changed'});
    `,
  };
  for (const name of ['a','b','c']) files[name + '.spec.ts'] = `
    import { test } from './setup';
    test('${name}', ({key}) => console.log('%%${name}-' + key));
  `;
  const result = await run(files, {workers:1});
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(result.outputLines, ['a-changed','b-changed']);
  assert.deepEqual(result.results.map(r => [r.status, r.workerIndex]), [['passed',0],['passed',1],['failed',-1]]);
  assert.match(result.output, /inconsistent test.use/);
});

test('expected detached rejection still replaces the worker for the next test', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test('expected', async () => {
        test.fail();
        Promise.reject(Error('detached'));
        await new Promise(resolve => setTimeout(resolve, 300));
      });
      test('next', ({}, info) => expect(info.workerIndex).toBe(1));
    `,
  }, {workers:1});
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.results.map(r => [r.status,r.workerIndex]), [['failed',0],['passed',1]]);
  assert.equal(result.passed, 2);
});

test('a late rejection fails shutdown without retroactively failing the test', async () => {
  const result = await run({
    'a.spec.ts': preamble + "test('ok', () => { Promise.reject(Error('unhandled')); });",
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 0);
  assert.equal(result.report.errors.length, 1);
  assert.match(result.report.errors[0].message, /unhandled/);
});

test('late test registration in a project fails discovery', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.describe('async', async () => {
        await Promise.resolve();
        test('late', () => console.log('%%unreachable'));
      });
    `,
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.match(result.output, /async test.describe/);
  assert.deepEqual(result.outputLines, []);
});

test('quiet suppresses terminal streams while preserving text and binary chunks in the report', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test('streams', () => {
        process.stdout.write('plain');
        process.stdout.write(Buffer.from('text 😀'));
        process.stderr.write(Buffer.from([0xff, 0x80]));
        process.stderr.write('end');
      });
    `,
  }, {quiet:true});
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(!result.output.includes('plain'));
  assert.ok(!result.output.includes('text 😀'));
  assert.deepEqual(result.results[0].stdout, [{text:'plain'}, {text:'text 😀'}]);
  assert.deepEqual(result.results[0].stderr, [{buffer:'/4A='}, {text:'end'}]);
});

test('stderr output stays separate from assertion details', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test('failure', () => {
        process.stderr.write('user output\\n');
        throw Error('different failure');
      });
    `,
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.deepEqual(result.results[0].stderr, [{text:'user output\n'}]);
  assert.equal(result.results[0].error.message, 'Error: different failure');
  assert.equal(result.output.split('user output').length, 2);
});

test('JSON output is round-trippable and excludes runner and fixture environment internals', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-plan-report-'));
  const {readFileSync} = await import('node:fs');
  try {
    const result = await runInlineTest({outputPath:() => dir}, {
      'sub/playwright.config.js': "module.exports = { reporter:[['json',{outputFile:'../reports/out.json'}]], metadata:{build:3} };",
      'sub/a.test.ts': preamble + `
        test('nested', async ({}, info) => {
          await Promise.all(['a','b'].map(parent => test.step(parent, async outer => {
            await new Promise(resolve => setImmediate(resolve));
            await test.step('inner-' + parent, async child => {
              expect(child.titlePath).toEqual(['a.test.ts','nested',parent,'inner-' + parent]);
            });
          })));
          await info.attach('proof', {body:Buffer.from([1,2,3])});
          throw Error('file evidence');
        });
      `,
    }, {config:'sub/playwright.config.js'}, {SYNTHETIC_VALUE:'keep-inside-worker'});
    assert.equal(result.exitCode, 1, result.output);
    const raw = readFileSync(join(dir,'reports/out.json'), 'utf8');
    assert.ok(!raw.includes('keep-inside-worker'));
    assert.ok(!raw.includes('events.jsonl'));
    const saved = JSON.parse(raw);
    assert.deepEqual(saved, JSON.parse(JSON.stringify(result.report)));
    assert.deepEqual(saved.config.projects[0].metadata, {build:3});
    const attempt = saved.suites[0].specs[0].tests[0].results[0];
    assert.deepEqual(attempt.steps.map(step => [step.title,step.steps[0].title]), [['a','inner-a'],['b','inner-b']]);
    assert.equal(attempt.attachments[0].body, 'AQID');
    assert.match(attempt.errors[0].message, /file evidence/);
    assert.ok(attempt.errorLocation.line > 0 && attempt.errorLocation.column > 0);
    assert.ok(Number.isFinite(Date.parse(attempt.startTime)));
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('JSON file names cannot escape the local fixture', async () => {
  await assert.rejects(run({
    'playwright.config.js': "module.exports = { reporter:[['json',{outputFile:'../outside.json'}]] };",
    'a.spec.ts': preamble + "test('valid', () => {});",
  }), /outside project/);
});

test('reporter status override leaves real failures in the report', async () => {
  const result = await run({
    'playwright.config.js': "module.exports = {reporter:[['dot'], ['./reporter.js',{key:42}]]};",
    'reporter.js': `
      module.exports = class {
        constructor(options) { this.key = options.key; }
        async onEnd(result) {
          if (result.status !== 'failed' || this.key !== 42) throw Error('bad reporter input');
          return {status:'passed'};
        }
      };
    `,
    'a.spec.ts': preamble + "test('failed', () => { throw Error('real failure'); });",
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.failed, 1);
  assert.equal(result.results[0].status, 'failed');
  assert.match(result.results[0].error.message, /real failure/);
});

test('a reporter exception fails the command while preserving passing results', async () => {
  const result = await run({
    'playwright.config.js': "module.exports = {reporter:'./reporter.js'};",
    'reporter.js': "module.exports = class { onTestEnd() { throw Error('report failure'); } };",
    'a.spec.ts': preamble + "test('passed', () => {});",
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.passed, 1);
  assert.equal(result.report.errors.length, 1);
  assert.match(result.report.errors[0].message, /report failure/);
});

test('forked output stays inside the attempt and off the worker protocol', async () => {
  const result = await run({
    'child.js': "process.stdout.write('from child'); process.stderr.write('warning');",
    'a.spec.ts': preamble + `
      import { fork } from 'node:child_process';
      import { once } from 'node:events';
      test('child', async () => { await once(fork('child.js'), 'close'); });
    `,
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.results[0].stdout, [{text:'from child'}]);
  assert.deepEqual(result.results[0].stderr, [{text:'warning'}]);
});

test('worker exit watchdog preserves the pass and cleans its artifact directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-worker-'));
  try {
    const result = await runInlineTest({outputPath:() => dir}, {
      'a.spec.ts': preamble + `
        import { existsSync } from 'node:fs';
        test('hang on exit', () => {
          expect(existsSync('test-results/.playwright-artifacts-0')).toBe(true);
          process.exit = (() => {}) as any;
          setInterval(() => {}, 1000);
        });
      `,
    }, {}, {PWTEST_CHILD_PROCESS_TIMEOUT:'300'});
    assert.equal(result.exitCode, 1);
    assert.equal(result.passed, 1);
    assert.match(result.report.errors[0].message, /within 300ms after stop, force-killed/);
    assert.equal(existsSync(join(dir, 'test-results/.playwright-artifacts-0')), false);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('reporter preprocessing prevents skipped bodies and preserves test identity', async () => {
  const result = await run({
    'playwright.config.ts': "export default {reporter:'./reporter.ts'}",
    'reporter.ts': `
      export default class {
        preprocess({suite, testRun}) {
          this.original = suite.allTests()[0];
          testRun.skip(this.original, 'filtered');
        }
        onTestEnd(test, result) {
          console.log('%%' + (this.original === test) + ':' + result.status);
        }
      }`,
    'a.spec.ts': preamble + "test('omitted', () => { throw Error('unexpected'); }); test('included', () => {});",
  }, {workers:1});
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 1);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.outputLines, ['true:skipped', 'false:passed']);
});

const stepReporter = `
  import { Reporter } from '@playwright/test/reporter';
  export default class implements Reporter {
    onStepEnd(test, result, step) {
      if (step.category !== 'test.step' && step.category !== 'expect') return;
      console.log('%%' + step.title + ' ' + (step.location?.line ?? '-') + (step.error ? ' failed' : ''));
    }
  }`;

test('reporters see step locations, soft failures and expect titles', async () => {
  const result = await run({
    'playwright.config.ts': "export default {reporter:'./reporter.ts'}",
    'reporter.ts': stepReporter,
    'a.spec.ts': preamble + `test('steps', async () => {
      await test.step('outer', async () => {
        await test.step('inner', async () => {});
        expect.soft(1).not.toBe(1);
      });
      await test.step.skip('omitted', async () => {});
    });`,
  }, {workers:1});
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.outputLines,
    ['inner 4', 'Expect "soft not toBe" 5 failed', 'outer 3 failed', 'omitted 7']);
});

test('--last-failed reruns failures and tests which did not run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-plan-'));
  const info = {outputPath: () => dir};
  const files = {'a.spec.ts': preamble + "test('good', () => {}); test('bad', () => expect(1).toBe(2));"};
  const again = () => runInlineTest(info, files, {workers:1}, {}, {additionalArgs:['--last-failed']});
  try {
    const first = await again();
    assert.equal(first.passed + first.failed, 2, first.output);
    const second = await again();
    assert.equal(second.passed, 0, second.output);
    assert.equal(second.failed, 1, second.output);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('configuration and option mistakes use Playwright messages', async () => {
  const files = {
    'playwright.config.ts': "export default {projects:[{name:'one'}]}",
    'a.spec.ts': preamble + "test('x', () => {});",
  };
  assert.match((await run(files, {project:'two'})).output, /Project\(s\) "two" not found\. Available projects: "one"/);
  assert.match((await run(files, {'--project':['z*']})).output, /No projects matched/);
  assert.match((await run(files, {retries:'abc'})).output, /--retries must be a non-negative number/);
  assert.match((await run(files, {tsconfig:'missing.json'})).output, /--tsconfig "missing.json" does not exist/);
  const duplicate = await run({'a.spec.ts': preamble + "test('x', () => {});\ntest('x', () => {});"});
  assert.match(duplicate.output, /duplicate test title "x", first declared in a\.spec\.ts:2/);
});

test('different project testDirs merge under rootDir and format paths relative to rootDir', async () => {
  const result = await run({
    'playwright.config.ts': "export default { projects: [{ testDir: '.' }, { testDir: 'dir' }] };",
    'a.test.ts': preamble + "test('once', () => {});",
    'dir/b.test.ts': preamble + "test('twice', () => { expect(1).toBe(2); });",
  });
  assert.equal(result.passed, 1);
  assert.equal(result.failed, 2);
  assert.equal(result.report.suites[0].specs[0].tests.length, 1);
  assert.equal(result.report.suites[1].specs[0].tests.length, 2);
  assert.match(result.output, /1\) dir\/b\.test\.ts:2:/);
});

test('unknown project with ui flag reports available projects', async () => {
  const result = await run({
    'playwright.config.ts': "export default { projects: [{ name: 'one' }] };",
    'a.test.ts': preamble + "test('x', () => {});",
  }, { project: 'missing', ui: true });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /Project\(s\) "missing" not found\. Available projects: "one"/);
});

test('unstable project name across worker load fails with project not found message', async () => {
  const result = await run({
    'playwright.config.ts': "export default { projects: [{ name: `calculated ${Date.now()}` }] };",
    'a.test.ts': preamble + "test('x', () => {});",
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.output, /not found in the worker process\. Make sure project name does not change\./);
});

test('inconsistent suite titles report missing tests with Playwright message', async () => {
  const normal = await run({
    'a.spec.js': preamble + `
      const names = process.env.TEST_WORKER_INDEX !== undefined ? ['foo'] : ['foo', 'bar', 'baz'];
      for (const [i, name] of names.entries()) test('T' + i + '-' + name, () => {});
    `,
  }, { workers: 1 });
  assert.equal(normal.exitCode, 1);
  assert.equal(normal.passed, 1);
  assert.equal(normal.failed, 2);
  assert.equal(normal.output.split('Test not found in the worker process. Make sure test title does not change.').length - 1, 2);

  const serial = await run({
    'a.spec.js': preamble + `
      test.describe.configure({ mode: 'serial' });
      const inWorker = process.env.TEST_WORKER_INDEX !== undefined;
      test('first', () => {});
      test('second', () => { expect(false).toBeTruthy(); });
      test('dyn-' + inWorker, () => {});
    `,
  }, { workers: 1 });
  assert.equal(serial.exitCode, 1);
  assert.equal(serial.passed, 0);
  assert.equal(serial.failed, 1);
  assert.match(serial.output, /Test not found in the worker process\. Make sure test title does not change\./);
});

test('sourcemapped file filter matches original source without loading unrelated files', async () => {
  const map = Buffer.from(JSON.stringify({version:3, sources:['feature.gherkin'], names:[], mappings:'AAAAA;AAAAA;AAAAA;AAAAA'})).toString('base64');
  const result = await run({
    'gen.spec.js': `\nimport { test } from '@playwright/test';\ntest('runs', () => {});\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${map}`,
    'other.spec.js': `\nthrow Error('must not load');\n`,
  }, {}, {}, { additionalArgs: ['feature.gherkin'] });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 1);
  assert.doesNotMatch(result.output, /must not load/);
  assert.match(result.output, /feature\.gherkin:/);
});

test('module-load crash skips remaining tests in the same file', async () => {
  const result = await run({
    'example.spec.js': preamble + `
      if (process.env.TEST_WORKER_INDEX) process.exit(1);
      test('one', () => {});
      test('two', () => {});
    `,
  }, { timeout: 3000 });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results[0].status, 'failed');
  assert.match(result.results[0].error.message, /Error: worker process exited unexpectedly/);
  assert.equal(result.results[1].status, 'skipped');
});

test('testInfo.config.projects is exposed inside test workers', async () => {
  const result = await run({
    'a.spec.ts': preamble + "test('has projects', ({}, info) => { expect(info.config.projects.length).toBeGreaterThan(0); expect(info.config.projects[0].outputDir).toBeTruthy(); });",
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.passed, 1);
});

test('interactive SIGINT stops workers, writes JSON report and handles teardown errors', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-int-'));
  const proc = startInteractiveTest({outputPath: () => dir}, {
    'a.spec.js': preamble + `
      test('int1', async () => { console.log('\\n%%READY%%1'); await new Promise(f => setTimeout(f, 5000)); });
      test('skip1', async () => { console.log('\\n%%SKIP1'); });
    `,
    'b.spec.js': preamble + `
      test('int2', async () => { console.log('\\n%%READY%%2'); await new Promise(f => setTimeout(f, 5000)); });
      test('skip2', async () => { console.log('\\n%%SKIP2'); });
    `,
  }, { workers: 2, reporter: 'line,json' }, { PW_TEST_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: 'report.json' });
  try {
    await proc.waitForOutput('%%READY%%', 2);
    process.kill(-proc.process.pid, 'SIGINT');
    const { exitCode } = await proc.exited;
    assert.equal(exitCode, 130, proc.output);
    const parsed = parseTestRunnerOutput(proc.output);
    assert.equal(parsed.passed, 0);
    assert.equal(parsed.failed, 0);
    assert.equal(parsed.interrupted, 2);
    assert.equal(parsed.didNotRun, 2);
    assert.match(parsed.output, /Test was interrupted\./);
    assert.doesNotMatch(parsed.output, /Test timeout of/);
    assert.doesNotMatch(parsed.output, /%%SKIP/);
    const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
    assert.equal(report.suites[1].specs[1].tests[0].results.length, 0);
  } finally {
    await proc.dispose();
    rmSync(dir, {recursive:true, force:true});
  }
});

test('interactive SIGINT stops worker and reports fixture teardown error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-int-err-'));
  const proc = startInteractiveTest({outputPath: () => dir}, {
    'a.spec.ts': `
      import { test as base } from '@playwright/test';
      const test = base.extend({
        boom: async ({}, use) => {
          let reject;
          await use(new Promise((_, r) => { reject = r; }));
          reject(new Error('INTERRUPT'));
        },
      });
      test('int', async ({ boom }) => { console.log('\\n%%READY%%'); await boom; });
    `,
  });
  try {
    await proc.waitForOutput('%%READY%%');
    process.kill(-proc.process.pid, 'SIGINT');
    const { exitCode } = await proc.exited;
    assert.equal(exitCode, 130, proc.output);
    const parsed = parseTestRunnerOutput(proc.output);
    assert.equal(parsed.interrupted, 1);
    assert.match(parsed.output, /Error: INTERRUPT/);
  } finally {
    await proc.dispose();
    rmSync(dir, {recursive:true, force:true});
  }
});

test('interactive SIGINT stops globalSetup and respects fast vs slow double SIGINT', async () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'blood-int-gs-'));
  const p1 = startInteractiveTest({outputPath: () => dir1}, {
    'playwright.config.ts': "export default { globalSetup: './gs', globalTeardown: './gt' };",
    'gs.ts': "export default () => { console.log('GS_START'); console.log('%%READY%%'); return new Promise(f => setTimeout(f, 30000)); };",
    'gt.ts': "export default () => { console.log('GT_DONE'); };",
    'a.spec.js': preamble + "test('never', () => { console.log('NEVER_RAN'); });",
  }, { workers: 1 });
  try {
    await p1.waitForOutput('%%READY%%');
    process.kill(-p1.process.pid, 'SIGINT');
    const { exitCode } = await p1.exited;
    assert.equal(exitCode, 130, p1.output);
    assert.match(p1.output, /GS_START/);
    assert.match(p1.output, /GT_DONE/);
    assert.doesNotMatch(p1.output, /NEVER_RAN/);
  } finally {
    await p1.dispose();
    rmSync(dir1, {recursive:true, force:true});
  }

  const dir2 = mkdtempSync(join(tmpdir(), 'blood-int-fast-'));
  const p2 = startInteractiveTest({outputPath: () => dir2}, {
    'playwright.config.ts': "export default { globalTeardown: './gt' };",
    'gt.ts': "export default async () => { console.log('TD1'); await new Promise(f => setTimeout(f, 1200)); console.log('TD2'); };",
    'a.spec.js': preamble + "test('int', async () => { console.log('\\n%%READY%%'); await new Promise(() => {}); });",
  });
  try {
    await p2.waitForOutput('%%READY%%');
    process.kill(-p2.process.pid, 'SIGINT');
    process.kill(-p2.process.pid, 'SIGINT');
    const { exitCode } = await p2.exited;
    assert.equal(exitCode, 130, p2.output);
    assert.match(p2.output, /TD1/);
    assert.match(p2.output, /TD2/);
  } finally {
    await p2.dispose();
    rmSync(dir2, {recursive:true, force:true});
  }

  const dir2b = mkdtempSync(join(tmpdir(), 'blood-int-slow-'));
  const p2b = startInteractiveTest({outputPath: () => dir2b}, {
    'playwright.config.ts': "export default { globalTeardown: './gt' };",
    'gt.ts': "export default async () => { console.log('SLOW_TD1'); await new Promise(f => setTimeout(f, 100000)); };",
    'a.spec.js': preamble + "test('int', async () => { console.log('\\n%%READY%%'); await new Promise(() => {}); });",
  });
  try {
    await p2b.waitForOutput('%%READY%%');
    process.kill(-p2b.process.pid, 'SIGINT');
    await p2b.waitForOutput('SLOW_TD1');
    await new Promise(f => setTimeout(f, 1200));
    process.kill(-p2b.process.pid, 'SIGINT');
    const { exitCode } = await p2b.exited;
    assert.equal(exitCode, 130, p2b.output);
    const parsed = parseTestRunnerOutput(p2b.output);
    assert.equal(parsed.interrupted, 1, p2b.output);
    assert.match(p2b.output, /SLOW_TD1/);
  } finally {
    await p2b.dispose();
    rmSync(dir2b, {recursive:true, force:true});
  }

  const dir3 = mkdtempSync(join(tmpdir(), 'blood-int-onexit-'));
  const p3 = startInteractiveTest({outputPath: () => dir3}, {
    'playwright.config.ts': "export default { reporter: './rep.ts' };",
    'rep.ts': "export default class { onStdOut(c){process.stdout.write(c);} async onExit(){ console.log('ONEXIT_START'); await new Promise(f => setTimeout(f, 100000)); console.log('ONEXIT_END'); } }",
    'a.spec.js': preamble + "test('int', async () => { console.log('\\n%%READY%%'); await new Promise(() => {}); });",
  }, { reporter: '' });
  try {
    await p3.waitForOutput('%%READY%%');
    process.kill(-p3.process.pid, 'SIGINT');
    await p3.waitForOutput('ONEXIT_START');
    await new Promise(f => setTimeout(f, 1200));
    process.kill(-p3.process.pid, 'SIGINT');
    const { exitCode, signal } = await p3.exited;
    assert.equal(exitCode, null);
    assert.equal(signal, 'SIGINT');
    assert.match(p3.output, /ONEXIT_START/);
    assert.doesNotMatch(p3.output, /ONEXIT_END/);
  } finally {
    await p3.dispose();
    rmSync(dir3, {recursive:true, force:true});
  }
});

test('the generated shuffle seed reproduces the order in a fresh project', async () => {
  const files = Object.fromEntries(['a', 'b', 'c', 'd'].map(name =>
    [name + '.spec.js', preamble + `test('run', () => console.log('%%${name}'));`]));
  const first = await run(files, {workers:1, shuffle:true});
  assert.equal(first.passed, 4, first.output);
  const seed = first.output.match(/shuffle seed (\d+)/)?.[1];
  assert.ok(seed, first.output);
  const replay = await run(files, {workers:1, shuffle:seed});
  assert.equal(replay.passed, 4, replay.output);
  assert.deepEqual(replay.outputLines, first.outputLines);
});

test('line output retains module writes once in discovery and execution order', async () => {
  const result = await run({
    'a.spec.ts': preamble + "console.log('%%load'); test('write', () => console.log('%%body'));",
  }, {workers:1, reporter:'line'});
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.outputLines, ['load', 'load', 'body']);
  assert.deepEqual(result.results[0].stdout, [{text:'%%body\n'}]);
});

test('suite overrides apply to skipped tests as well as running ones', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.describe.configure({timeout:5432, retries:2});
      test.skip('off', () => {});
      test('on', () => {});
    `,
  });
  assert.equal(result.passed, 1, result.output);
  const tests = result.report.suites[0].specs.map(spec => spec.tests[0]);
  assert.deepEqual(tests.map(t => [t.timeout, t.retries]), [[5432, 2], [5432, 2]]);
});

test('blocked siblings appear in progress without creating callback attempts', async () => {
  const result = await run({
    'a.spec.ts': preamble + `
      test.beforeAll(() => { throw Error('setup failed'); });
      test('first', () => {});
      test('second', () => {});
    `,
  }, {retries:1, reporter:'dot'});
  assert.equal(result.didNotRun, 1, result.output);
  assert.deepEqual(result.results.map(r => r.retry), [0, 1]);
  assert.match(result.output, /×°F°/);
});

test('ESM config hooks handle custom files and a failed preflight is recoverable', async () => {
  const result = await run({
    'package.json': '{"type":"module"}',
    'playwright.config.ts': `
      import {register} from 'node:module';
      register('./hook.mjs', import.meta.url);
      export default {};
    `,
    'hook.mjs': `
      export function resolve(name, context, next) {
        if (name.endsWith('.esm.preflight')) throw Error('preflight rejected');
        return next(name, context);
      }
      export function load(url, context, next) {
        if (url.endsWith('.example')) return {format:'module', source:'export default 42', shortCircuit:true};
        return next(url, context);
      }
    `,
    'value.example': '',
    'a.spec.ts': preamble + "import value from './value.example'; test('value', () => expect(value).toBe(42));",
  }, {}, {PLAYWRIGHT_FORCE_ASYNC_LOADER:'1', DEBUG:'pw:test'});
  assert.equal(result.passed, 1, result.output);
  assert.match(result.output, /Failed to load preflight.*preflight rejected/);
});

test('async loader preloads stay inside the project and arbitrary Node flags stay disabled', async () => {
  const env = {PLAYWRIGHT_FORCE_ASYNC_LOADER:'1'};
  await assert.rejects(run({}, {}, {...env, NODE_OPTIONS:'--import file:///outside.mjs'}), /outside project/);
  await assert.rejects(run({}, {}, {...env, NODE_OPTIONS:'--import file:///a.mjs --trace-warnings'}), /Unsupported inline option/);
});

test('inline raw output keeps worker colors unless disabled', async () => {
  const files = {'a.spec.ts': preamble + "test('write', () => console.log('\\x1b[32mgreen\\x1b[39m'));"};
  const normal = await run(files);
  assert.match(normal.rawOutput, /\x1b\[32mgreen\x1b\[39m/);
  assert.doesNotMatch(normal.output, /\x1b/);
  const plain = await run(files, {}, {NO_COLOR:'1'});
  assert.match(plain.rawOutput, /green/);
  assert.doesNotMatch(plain.rawOutput, /\x1b/);
});
