// Exercise resource arbitration in the public CLI without a project manifest.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

for (const reuse of [false, true]) {
  test('CLI locks protect the whole file, reuse=' + reuse, () => {
    const dir = mkdtempSync(join(tmpdir(), 'blood-locks-'));
    const log = join(dir, 'events');
    const spec = (name, body) => {
      const file = join(dir, name + '.spec.ts');
      writeFileSync(file, `
        import { test, expect } from '@playwright/test';
        import { appendFileSync, writeFileSync, existsSync } from 'node:fs';
        const log = text => appendFileSync(${JSON.stringify(log)}, text + '\\n');
        const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
        async function rendezvous(first, other) {
          const prefix = ${JSON.stringify(dir)} + '/';
          writeFileSync(prefix + first, '');
          while (!existsSync(prefix + other)) await sleep(20);
        }
        ${body}
      `);
      return file;
    };
    try {
      const files = [
        spec('a', `
          test('begin', { lock: ['shared', 'own'] }, async ({}, info) => {
            expect(info.locks).toEqual(['shared', 'own']);
            log('a1');
            await rendezvous('a', 'c');
          });
          test('end', async () => { await sleep(120); log('a2'); });
        `),
        spec('b', `
          test.describe.configure({lock:'shared'});
          test('other', async () => log('b'));
        `),
        spec('c', `
          test('free', {lock:'unrelated'}, async () => { await rendezvous('c', 'a'); log('c'); });
        `),
      ];
      const invoke = (...args) => {
        const run = spawnSync('./runner/runner', [
          '--workers', '2', '--json', '--timeout', '5000', '--last-failed-file', join(dir, 'last.json'),
          ...(reuse ? ['--reuse-browser'] : []), ...args, ...files,
        ], {encoding:'utf8', timeout:20000});
        assert.equal(run.status, 0, String(run.error ?? '') + run.stderr + run.stdout);
        return JSON.parse(run.stdout);
      };
      const titles = ['begin', 'end', 'other', 'free'];
      assert.deepEqual(invoke('--list').specs.map(item => item.title), titles);
      const report = invoke();
      assert.equal(report.stats.expected, 4);
      assert.deepEqual(report.specs.map(item => item.title), titles);
      const lines = readFileSync(log, 'utf8').trim().split('\n');
      assert.deepEqual(lines.filter(line => line !== 'c'), ['a1', 'a2', 'b']);
      assert.equal(lines.filter(line => line === 'c').length, 1);
    } finally { rmSync(dir, {recursive:true, force:true}); }
  });
}
