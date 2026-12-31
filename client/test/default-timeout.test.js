import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reporters } from '../project-report.mjs';

test('the JSON report keeps an error raised before the first attempt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-report-'));
  try {
    const outputFile = join(dir, 'results.json');
    const project = {id:'p', name:'p', testDir:'/work', retries:0, timeout:1000};
    const config = {rootDir:'/work', configDir:dir, workers:1, projects:[project]};
    const report = await reporters([['json', {outputFile}]], config, {json:true});
    report.begin([]);
    report.progress([{projectId:'p', path:'/work/a.spec.ts', title:'example', outcome:'unexpected', error:'setup failed', attempts:[]}]);
    await report.finish('failed');
    assert.deepEqual(JSON.parse(readFileSync(outputFile, 'utf8')).errors.map(error => error.message), ['setup failed']);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('actions wait for late elements and the test timeout names the waiting line', {
  skip:!process.env.CHROMIUM, timeout:60000,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-timeout-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(dir, 'playwright.config.ts'), `import { defineConfig } from '@playwright/test';
export default defineConfig({workers:4});`);
    writeFileSync(join(dir, 'late.spec.ts'), `import { test, expect } from '@playwright/test';
const late = '<script>setTimeout(() => document.body.innerHTML = "<input><p>x</p>", 3500)</script>';
test('late', async ({ page }) => {
  await page.setContent(late);
  await Promise.all([page.fill('input', 'a'), page.locator('p').hover()]);
  await expect(page.locator('input')).toHaveValue('a');
});
test('late key', async ({ page }) => { await page.setContent(late); await page.locator('input').press('a'); });
test('never fill', async ({ page }) => {
  test.setTimeout(4000);
  await page.fill('i', 'x');
});
test('never drag', async ({ page }) => {
  test.setTimeout(4000);
  await page.setContent('<b>a</b>');
  await page.dragAndDrop('b', 'i');
});`);
    const result = spawnSync(process.execPath, ['client/project-cli.mjs', dir, '--json'], {
      encoding:'utf8', timeout:50000, env:{...process.env, BLOOD_LAST_FAILED_FILE:join(dir, 'last.json')},
    });
    assert.ifError(result.error);
    const specs = JSON.parse(result.stdout).specs;
    const outcome = title => specs.find(spec => spec.title === title);
    for (const title of ['late', 'late key']) assert.equal(outcome(title).outcome, 'expected', result.stdout);
    for (const [title, line] of [['never fill', 11], ['never drag', 16]]) {
      const text = JSON.stringify(outcome(title));
      assert.match(text, /Test timeout of 4000ms exceeded/);
      assert.match(text, new RegExp('late\\.spec\\.ts:' + line + ':'));
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

test('a slow failure snapshot preserves the timeout and waiting line', {
  skip:!process.env.CHROMIUM, timeout:20000,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), 'blood-timeout-snapshot-'));
  try {
    writeFileSync(join(dir, 'playwright.config.mjs'), 'export default {workers:1, timeout:5000};');
    writeFileSync(join(dir, 'snapshot.spec.mjs'), `import {test} from '@playwright/test';
test('drag', async ({page}) => {
  await page.setContent('<b>drag</b>');
  page._failureAriaSnapshot = async () => {
    await new Promise(resolve => setTimeout(resolve, 650));
    return 'slow snapshot';
  };
  test.setTimeout(1200);
  await page.dragAndDrop('b', 'i');
});`);
    const result = spawnSync(process.execPath, ['client/project-cli.mjs', dir, '--json'], {
      encoding:'utf8', timeout:15000, env:{...process.env, BLOOD_LAST_FAILED_FILE:join(dir,'last.json')},
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const [spec] = JSON.parse(result.stdout).specs;
    assert.equal(spec.attempts[0].status, 'timedOut');
    assert.match(JSON.stringify(spec), /Test timeout of 1200ms exceeded/);
    assert.match(JSON.stringify(spec), /snapshot\.spec\.mjs:9:/);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
