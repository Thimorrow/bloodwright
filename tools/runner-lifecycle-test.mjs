// Public config path only. No upstream adapter or private scheduler options.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as immediate, setTimeout as delay } from 'node:timers/promises';
import { signalGroup } from '../client/project-server.mjs';

// Block the event loop so Node cannot reap the exited leader. macOS answers
// EPERM for that group, which used to hide the actual web server error.
const leader = spawn('exit 0', {shell:true, detached:true, stdio:'ignore'});
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
assert.doesNotThrow(() => signalGroup(leader, 'SIGKILL'));
await once(leader, 'exit');
assert.equal(signalGroup(leader, 0), false);

// Releasing its memory keeps an exiting process around for a moment. macOS
// answers EPERM during that time as well.
for (let i = 0; i < 12; i++) {
  const exiting = spawn(process.execPath, ['-e', 'Buffer.alloc(2e8, 1); console.log(1); setInterval(() => {}, 1000)'],
    {detached:true, stdio:['ignore','pipe','ignore']});
  const closed = once(exiting, 'close');
  await once(exiting.stdout, 'data');
  signalGroup(exiting, 'SIGTERM');
  // Yield, because Linux keeps signalling a zombie until Node has reaped it.
  while (signalGroup(exiting, 0)) await immediate();
  await closed;
}

const dir = mkdtempSync(join(tmpdir(), 'blood lifecycle #'));
const read = file => readFileSync(join(dir, file), 'utf8');
function write(file, source) {
  mkdirSync(dirname(join(dir, file)), {recursive:true});
  writeFileSync(join(dir, file), source);
}
function launch(args, env = {}, json = ['--json']) {
  const child = spawn(process.execPath, ['client/project-cli.mjs', dir, ...json, ...args], {
    timeout:20000, env:{...process.env, BLOOD_LAST_FAILED_FILE:join(dir, 'last.json'), ...env},
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => stdout += data);
  child.stderr.on('data', data => stderr += data);
  const result = once(child, 'close').then(([code]) => ({code, stdout, stderr}));
  return {child, result};
}
async function run(args, code = 0, env) {
  write('events', '');
  const result = await launch(args, env).result;
  assert.equal(result.code, code, result.stderr + result.stdout);
  return result.stdout ? JSON.parse(result.stdout) : result.stderr;
}
async function listen(port = 0) {
  const server = createServer((_, res) => res.end('external'));
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return server;
}
async function free(port = 0) {
  const server = await listen(port);
  const selected = server.address().port;
  await new Promise(done => server.close(done));
  return selected;
}

try {
  const port = await free();
  const url = 'http://127.0.0.1:' + port;
  write('package.json', '{"type":"module"}');
  write('server/start.cjs', `
    const {appendFileSync} = require('node:fs');
    const server = require('node:http').createServer((req, res) => {
      res.statusCode = req.url === '/ready' ? 200 : 404;
      res.end(process.env.REPLY);
    });
    server.listen(Number(process.env.PORT), '127.0.0.1', () => {
      appendFileSync('../events', 'server ');
      console.log('listening on ' + server.address().port);
    });
    process.on('SIGTERM', () => { appendFileSync('../events', 'stopped '); server.close(); });
  `);
  const server = {command:'node start.cjs', cwd:'server', url:url+'/ready',
    env:{PORT:String(port), REPLY:'live'}, gracefulShutdown:{signal:'SIGTERM',timeout:1000}};
  write('setup.ts', `
    import type { FullConfig } from '@playwright/test';
    import {appendFileSync} from 'node:fs';
    export default async function(config: FullConfig) {
      if (config.projects.length !== 4 || config.projects[0].use.baseURL !== '${url}') throw Error('config');
      if (await (await fetch('${url}/ready')).text() !== 'live') throw Error('server not ready');
      process.env.SETUP_DONE = 'yes';
      console.log('hook output');
      appendFileSync('events', 'setup ');
      return () => appendFileSync('events', 'cleanup ');
    }
  `);
  write('second.cjs', `
    module.exports = () => {
      if (process.env.BREAK_SETUP) throw Error('intentional setup failure');
      return () => require('node:fs').appendFileSync('events', 'second ');
    };
  `);
  write('teardown.cjs', `
    module.exports = async () => {
      await fetch('${url}/ready');
      require('node:fs').appendFileSync('events', 'teardown ');
    };
  `);
  const config = source => write('playwright.config.ts', `import {defineConfig} from '@playwright/test';
    export default defineConfig({ ${source} });`);
  config(`
    webServer:${JSON.stringify(server)}, globalSetup:['./setup.ts','./second.cjs'], globalTeardown:'./teardown.cjs',
    workers:'50%', use:{baseURL:'${url}'}, outputDir:'artifacts',
    reporter:[['list'],['json',{outputFile:'reports/results.json'}]],
    projects:[
      {name:'web', testMatch:'web.spec.ts', dependencies:['seed'], grep:/@fast/g, grepInvert:[/excluded/]},
      {name:'clean', testMatch:'clean.spec.ts'},
      {name:'seed', testMatch:'seed.spec.ts', teardown:'clean'},
      {name:'other', testMatch:'other.spec.ts'},
    ]
  `);
  const common = `
    import {test, expect} from '@playwright/test';
    import {appendFileSync} from 'node:fs';
    const mark = (name:string) => appendFileSync('events', name + ' ');
  `;
  write('seed.spec.ts', common + `test('initialize', () => {
    process.env.BLOOD_SEED_TEST_VALUE = 'produced';
    mark('seed');
    expect(process.env.SETUP_DONE).toBe('yes');
    if (process.env.BREAK_SEED) throw Error('intentional failure');
  });`);
  write('web.spec.ts', common + `
    test('works', {tag:'@fast'}, async ({baseURL}, info) => {
      expect(process.env.BLOOD_SEED_TEST_VALUE).toBe('produced');
      mark('web');
      expect(await (await fetch(baseURL + '/ready')).text()).toBe('live');
      expect(info.outputPath('log').startsWith(info.project.outputDir + '/')).toBe(true);
    });
    test('excluded @fast', () => { throw Error('excluded') });
    test('slow', () => { throw Error('wrong tag') });
  `);
  write('clean.spec.ts', common + `test('cleanup', () => {
    expect(process.env.BLOOD_SEED_TEST_VALUE).toBe('produced');
    mark('clean');
  });`);
  write('other.spec.ts', common + "test.skip('independent', () => {});");
  const args = ['--project=W*', '-g', 'WORKS', 'web.spec.ts'];
  const names = report => report.specs.map(spec => spec.project);
  assert.deepEqual(names(await run([...args, '--list'])), ['seed','web','clean']);
  assert.equal(read('events'), '');
  assert.deepEqual(names(await run([...args, '--list', '--no-deps'])), ['web']);
  assert.deepEqual((await run(args)).stats, {expected:3, unexpected:0, flaky:0});
  assert.equal(read('events'), 'server setup seed web clean second cleanup teardown stopped ');
  await free(port);
  const empty = await run(['--project=web', '-g', 'not-found'], 1);
  assert.deepEqual(empty.specs, []);
  assert.equal(read('events'), 'server setup second cleanup teardown stopped ');
  const failed = await run([...args, '--project=other'], 1, {BREAK_SEED:'1'});
  assert.deepEqual(failed.specs.map(spec => spec.outcome), ['unexpected','skipped','expected']);
  assert.equal(read('events'), 'server setup seed clean second cleanup teardown stopped ');
  const report = JSON.parse(read('reports/results.json'));
  assert.ok(!JSON.stringify(report).includes('BLOOD_SEED_TEST_VALUE'));
  assert.equal(report.stats.unexpected, 1);
  assert.equal(report.stats.skipped, 1);
  assert.equal(report.suites[0].specs[0].tests[0].results[0].status, 'failed');
  assert.match((await run(args, 1, {BREAK_SETUP:'1'})).errors[0].message, /intentional setup failure/);
  assert.equal(read('events'), 'server setup cleanup teardown stopped ');
  await free(port);
  write('slow.cjs', 'module.exports = () => new Promise(resolve => setTimeout(resolve,30000))');
  config(`webServer:${JSON.stringify(server)}, globalTimeout:1200, globalSetup:'slow.cjs', globalTeardown:'teardown.cjs'`);
  assert.match((await run([], 1)).errors[0].message, /Timed out waiting 1.2s for the global setup to run/);
  assert.equal(read('events'), 'server teardown stopped ');
  await free(port);
  config("projects:[{name:'a', dependencies:['b']},{name:'b', dependencies:['a']}]");
  assert.match(await run([], 1), /Circular/);
  config("projects:[{name:'a', dependencies:['absent']}]");
  assert.match(await run([], 1), /unknown project/);
  config("testMatch:'other.spec.ts'");
  symlinkSync(dir, join(dir, 'alias'), 'dir');
  assert.equal((await run(['--list','alias/other.spec.ts'])).specs.length, 1);
  assert.equal((await run(['--grep','missing'], 1)).specs.length, 0);
  assert.equal((await run(['--grep','missing','--pass-with-no-tests'])).specs.length, 0);
  assert.equal((await run([])).stats.skipped, 1);

  const external = await listen(port);
  try {
    config(`testMatch:'other.spec.ts', webServer:{command:'exit 9', port:${port}}`);
    assert.match((await run([], 1)).errors[0].message, /already used/);
    config(`testMatch:'other.spec.ts', webServer:{command:'exit 9', port:${port}, reuseExistingServer:true}`);
    await run([]);
    assert.equal(await (await fetch(url)).text(), 'external');
  } finally { external.close(); }
  config(`webServer:[${JSON.stringify(server)}, {command:'exit 9', wait:{stdout:/ready/}}]`);
  assert.match((await run([], 1)).errors[0].message, /was not able to start/);
  await free(port);
  config(`webServer:{...${JSON.stringify(server)}, url:'${url}/missing', timeout:450}`);
  assert.match((await run([], 1)).errors[0].message, /Timed out/);
  await free(port);
  config(`webServer:{...${JSON.stringify(server)}, url:undefined, wait:{stdout:/listening on (?<bound>\\d+)/}}, testMatch:'wait.spec.ts'`);
  write('wait.spec.ts', common + `test('ready', () => expect(process.env.BOUND).toBe('${port}'));`);
  await run([]);
  await free(port);
  write('events', '');
  write('wait.spec.ts', common + `test('waiting', async () => {
    appendFileSync('worker.pid', String(process.pid));
    mark('running');
    await new Promise(ok => setTimeout(ok, 15000));
  });`);
  const {child, result} = launch([]);
  for (let i=0; i<200 && !read('events').includes('running'); ++i) await delay(50);
  child.kill('SIGINT');
  assert.equal((await result).code, 130);
  assert.equal(read('events'), 'server running stopped ');
  const worker = Number(read('worker.pid'));
  const gone = () => {
    try { process.kill(worker, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  };
  for (let i=0; i<40 && !gone(); ++i) await delay(25);
  assert.ok(gone(), 'An interrupted test worker survived its scheduler');
  await free(port);
  // A backend supplied by a worker fixture should survive a file boundary,
  // while beforeAll/afterAll and duplicate test titles stay file-local.
  config("testDir:'./backend', workers:1");
  write('backend/service.ts', `
    import {test as base, expect} from '@playwright/test';
    import {appendFileSync} from 'node:fs';
    export const mark = value => appendFileSync('events', value + ' ');
    export const test = base.extend({
      service:[async ({}, use) => {
        mark('start');
        try { await use({seen:0}); } finally { mark('stop'); }
      }, {scope:'worker'}],
    });
    export {expect};
  `);
  for (const n of [1,2]) write('backend/' + n + '.spec.ts', `
    import {test, expect, mark} from './service';
    test.beforeAll(() => mark('before${n}'));
    test.afterAll(() => mark('after${n}'));
    test('same', async ({service}, info) => {
      mark('test${n}');
      expect(info.file.endsWith('/${n}.spec.ts')).toBe(true);
      expect(++service.seen).toBe(${n});
    });
  `);
  const shared = await run([]);
  assert.equal(read('events'), 'before1 start test1 after1 before2 test2 after2 stop ');
  assert.deepEqual(shared.specs.map(s => s.attempts[0].workerIndex), [0,0]);
  assert.equal(new Set(shared.specs.map(s => s.id)).size,2);
  // After a failure, the replacement worker must start with the correct file.
  write('backend/1.spec.ts', `
    import {test, mark} from './service';
    test('same',async ({service}) => { mark('broken'); throw Error('intentional'); });
  `);
  write('backend/2.spec.ts', `
    import {test, expect, mark} from './service';
    test('same',async ({service}) => { mark('fresh'); expect(service.seen).toBe(0); });
  `);
  const restarted = await run([],1);
  assert.deepEqual(restarted.specs.map(s => s.outcome),['unexpected','expected']);
  assert.equal(read('events'), 'start broken stop start fresh stop ');
  // Same source, different closures. A worker fixture from the same
  // factory must not leak process globals to another fixture instance.
  config("testDir:'./grouped', workers:1");
  write('grouped/shared.ts', `
    import {test as base, expect} from '@playwright/test';
    import {appendFileSync} from 'node:fs';
    const mark = value => appendFileSync('events', value + ' ');
    const make = label => base.extend({
      backend:[async ({}, use, info) => {
        expect(globalThis.activeBackend).toBeUndefined();
        globalThis.activeBackend = label;
        mark('start' + label);
        try { await use({label, seen:0}); } finally { mark('stop' + label); }
      }, {scope:'worker'}],
      mode:['default', {scope:'worker', option:true}],
    });
    export const a = make('A'), b = make('B');
    export {mark, expect};
  `);
  for (const [i, fixture, mode] of [[1,'a','red'],[2,'b','red'],[3,'a','red'],[4,'a','blue']]) {
    write('grouped/' + i + '.spec.ts', `
      import {${fixture} as test, mark, expect} from './shared';
      test.use({mode:'${mode}', locale:'${i === 3 ? 'fr' : 'de'}'});
      test('same', async ({backend, mode}, info) => {
        expect(mode).toBe('${mode}');
        expect(info.parallelIndex).toBe(0);
        expect(String(info.workerIndex)).toBe(process.env.TEST_WORKER_INDEX);
        mark('${i}.' + ++backend.seen);
      });
    `);
  }
  const grouped = await run([]);
  assert.equal(read('events'), 'startA 1.1 3.2 stopA startB 2.1 stopB startA 4.1 stopA ');
  assert.deepEqual(grouped.specs.map(s => s.attempts[0].workerIndex), [0,1,0,2]);
  // Terminal reporters show an attempt while later tests still run, and never twice.
  config("testDir:'./live', workers:1, retries:1, projects:[{name:'web'}]");
  write('live/a.spec.ts', `
    import {test, expect} from '@playwright/test';
    import {existsSync} from 'node:fs';
    test('first', () => { process.stdout.write('hello'); });
    test('waits', async () => { await expect.poll(() => existsSync('seen'), {timeout:10000}).toBe(true); });
    test.skip('later', () => {});
    test('again', ({}, info) => { expect(info.retry).toBe(1); });
    test('crash', () => { process.exit(3); });
  `);
  for (const [reporter, first, all] of [
    ['list', /✓  1 \[web\] › live\/a\.spec\.ts:4:5 › first \(\d+m?s\)\n/, [/^  -  \d \[web\] › live\/a\.spec\.ts:6:10 › later$/mg, /^  ✘  \d .* › again \(/mg, /^  ✓  \d .* › again \(retry #1\) \(/mg, /^  ✘  \d .* › crash \(\d+ms\)$/mg]],
    ['line', /^\[1\/5\] \[web\] › live\/a\.spec\.ts:4:5 › first\n/m, [/^\[\d\/5\] .* › later$/mg, /^\[\d\/5\] .* › again$/mg, /^\[\d\/5\] \(retries\) .* › again \(retry #1\)$/mg, /^\[\d\/5\] .* › crash$/mg]],
    ['dot', /hello·/, [/^hello··°×±×F$/mg]],
  ]) {
    rmSync(join(dir, 'seen'), {force:true});
    const child = spawn(process.execPath, ['client/project-cli.mjs', dir, '--reporter=' + reporter],
      {timeout:30000, env:{...process.env, BLOOD_LAST_FAILED_FILE:join(dir, 'last.json')}});
    let output = '';
    child.stdout.on('data', data => { if (first.test(output += data)) write('seen', ''); });
    const [code] = await once(child, 'close');
    assert.equal(code, 1, output);
    for (const pattern of all) assert.equal(output.match(pattern)?.length, 1, reporter + ' ' + pattern + '\n' + output);
    assert.equal(output.match(/hello/g).length, 1);
  }
  // Processes started with inherited stdio print through the test, not into the protocol of the worker.
  config("testDir:'./children', workers:1, reporter:'json'");
  write('children/a.spec.ts', `
    import {test} from '@playwright/test';
    import {fork, spawn, spawnSync} from 'node:child_process';
    import {setTimeout as wait} from 'node:timers/promises';
    const exit = child => new Promise(ok => child.on('exit', ok));
    test('sync', async () => {
      spawnSync(process.execPath, ['-e', 'console.log("one"); console.error("two")'], {stdio:'inherit'});
      await wait(300);
    });
    test('async', async () => {
      await exit(spawn(process.execPath, ['-e', 'console.log("three")'], {stdio:['ignore', process.stdout, 'pipe']}));
      await exit(fork(import.meta.dirname + '/child.mjs'));
      process.stdout.write(Buffer.from('fünf'));
      process.stderr.write(Buffer.from([0xff]));
    });
  `);
  write('children/child.mjs', "process.stdout.write('four ');");
  const children = await launch([], {}, []).result;
  assert.equal(children.code, 0, children.stdout + children.stderr);
  const [sync, async_] = JSON.parse(children.stdout).suites[0].specs.map(spec => spec.tests[0].results[0]);
  const text = list => list.map(item => item.text ?? item.buffer).join('');
  assert.deepEqual([text(sync.stdout), text(sync.stderr)], ['one\n', 'two\n']);
  assert.deepEqual([text(async_.stdout), text(async_.stderr)], ['three\nfour fünf', '/w==']);
  // A cancelled run lets the test clean up. A second signal gives up on it.
  if (process.platform !== 'win32') {
    config("testDir:'./cancel', workers:1, reporter:'line', timeout:0, globalTeardown:'./cancel/teardown.ts'");
    write('cancel/teardown.ts', "import {appendFileSync} from 'node:fs'; export default () => appendFileSync('events', 'global ');");
    write('cancel/a.spec.ts', `
      import {test as base} from '@playwright/test';
      import {appendFileSync, existsSync} from 'node:fs';
      const mark = value => appendFileSync('events', value + ' ');
      const test = base.extend({
        item:async ({}, use) => { await use(1); mark('item'); throw Error('Broken teardown'); },
        service:[async ({}, use) => { await use(1); mark('service'); }, {scope:'worker'}],
      });
      test.afterEach(async () => { mark('afterEach'); if (existsSync('hang')) await new Promise(() => setInterval(() => {}, 1000)); });
      test.afterAll(() => mark('afterAll'));
      test('waits', async ({item, service}) => { mark('running'); await new Promise(() => {}); });
      test('later', () => mark('later'));
    `);
    for (const hang of [false, true]) {
      write('events', '');
      if (hang) write('hang', '');
      const {child, result} = launch([], {}, []);
      const seen = async value => {
        for (let i=0; i<200 && !read('events').includes(value); ++i) await delay(50);
      };
      await seen('running');
      child.kill('SIGINT');
      if (hang) {
        await seen('afterEach');
        await delay(1100);
        child.kill('SIGINT');
      }
      const {code, stdout} = await result;
      assert.equal(code, 130, stdout);
      assert.match(stdout, /1 interrupted\n.*waits.*\n  1 did not run/);
      if (!hang) assert.match(stdout, /Test was interrupted\.[^]*Error: Broken teardown/);
      assert.equal(read('events'), hang ? 'running afterEach global ' : 'running afterEach item afterAll service global ');
    }
    rmSync(join(dir, 'hang'));
  }
  console.log('Project lifecycle, dependency failures, reporting and server cleanup passed');
} finally { rmSync(dir, {recursive:true, force:true}); }
