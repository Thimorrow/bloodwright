// Verify real browser artifacts using an independent reader. Local fixture only.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'blood project traces '));
try {
  writeFileSync(join(dir,'playwright.config.ts'), `
    import {defineConfig} from '@playwright/test';
    export default defineConfig({retries:1, timeout:7000,
      use:{testIdAttribute:'data-qa', trace:'retain-on-failure', screenshot:'only-on-failure'},
      reporter:[['json',{outputFile:'results.json'}],['html',{outputFolder:'report',open:'never'}]]
    });
  `);
  writeFileSync(join(dir,'checkout.spec.ts'), `
    import {test, expect} from '@playwright/test';
    test.beforeEach(async ({page}) => {
      await page.route('**/*', route => route.fulfill({ contentType:'text/html',
        body:'<button data-qa="order">Order</button><script>document.title="loaded"</script>' }));
      await page.goto('http://127.0.0.1:43861/checkout');
    });
    test.describe('Offline', () => {
      test.use({javaScriptEnabled:false});
      test('retry without script', async ({page},info) => {
        await expect(page).toHaveTitle('');
        await page.getByTestId('order').click();
        expect(info.retry).toBe(1);
      });
    });
    test('successful', async ({page}) => expect(page).toHaveTitle('loaded'));
    test.fail('known failure', async ({page}) => {expect(await page.title()).toBe('missing');});
  `);
  function run(args) {
    const result = spawnSync(process.execPath, ['client/project-cli.mjs',dir,'--json',...args], {
      encoding:'utf8',timeout:45000,env:{...process.env,BLOOD_LAST_FAILED_FILE:join(dir,'last.json')},
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr + result.stdout);
    return JSON.parse(result.stdout);
  }
  const first = run([]);
  assert.deepEqual(first.stats,{expected:2, unexpected:0, flaky:1});
  const [failed, passed] = first.specs[0].attempts;
  assert.deepEqual(failed.attachments.map(a => a.name), ['trace','screenshot']);
  for (const attempt of [passed,...first.specs.slice(1).flatMap(s => s.attempts)]) assert.deepEqual(attempt.attachments, []);
  const [trace, image] = failed.attachments;
  assert.deepEqual(readFileSync(image.path).subarray(0,8),Buffer.from('89504e470d0a1a0a','hex'));
  execFileSync('python3',['-c', [
    'import json,sys,zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    ' assert archive.testzip() is None',
    ' events=[json.loads(line) for line in archive.read("trace.trace").splitlines()]',
    ' assert any(event.get("method")=="click" for event in events)',
    ' assert any(event["type"]=="screencast-frame" for event in events)',
  ].join('\n'),trace.path]);
  const json = JSON.parse(readFileSync(join(dir,'results.json'),'utf8'));
  assert.equal(json.suites[0].suites[0].specs[0].tests[0].results[0].attachments[0].path,trace.path);
  assert.match(readFileSync(join(dir,'report/index.html'),'utf8'), /download="trace.zip"/);
  const retry = run(['--reuse-browser','--trace=on-first-retry','--output=retry','-g','retry without']);
  assert.deepEqual(retry.specs[0].attempts.map(a=>a.attachments.map(f=>f.name)), [['screenshot'],['trace']]);
  assert.equal(readdirSync(join(dir,'retry')).length,2);
  console.log('Chromium project trace, screenshot, nested use, expected failure and retry retention passed');
} finally { rmSync(dir,{recursive:true,force:true}); }
