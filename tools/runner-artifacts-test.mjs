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
  assert.deepEqual(failed.attachments.map(a => a.name), ['screenshot','error-context','trace']);
  for (const attempt of [passed,...first.specs.slice(1).flatMap(s => s.attempts)]) assert.deepEqual(attempt.attachments, []);
  const [image, , trace] = failed.attachments;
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
  assert.equal(json.suites[0].suites[0].specs[0].tests[0].results[0].attachments[2].path,trace.path);
  assert.match(readFileSync(join(dir,'report/index.html'),'utf8'), /download="trace.zip"/);
  const retry = run(['--reuse-browser','--trace=on-first-retry','--output=retry','-g','retry without']);
  assert.deepEqual(retry.specs[0].attempts.map(a=>a.attachments.map(f=>f.name)), [['screenshot','error-context'],['trace']]);
  assert.equal(readdirSync(join(dir,'retry')).length,2);
  // Both changes of worker options must take effect, including the
  // transition back to a normal context in the same spec file.
  writeFileSync(join(dir,'checkout.spec.ts'), `
    import {test, expect} from '@playwright/test';
    test.beforeEach(async ({page}) => {
      await page.route('**/*', route => route.fulfill({ contentType:'text/html', body:'test' }));
      await page.goto('http://127.0.0.1:43861/checkout');
    });
    const detect = page => page.evaluate(() => typeof document.modelContext?.getTools);
    test('default',async ({page}) => expect(await detect(page)).toBe('undefined'));
    test.describe('with flag', () => {
      test.use({launchOptions:{args:['--enable-features=WebMCP']}});
      test('enabled',async ({page}) => expect(await detect(page)).toBe('function'));
    });
    test('isolated',async ({page}) => expect(await detect(page)).toBe('undefined'));
  `);
  assert.deepEqual(run(['--retries=0']).stats,{expected:3,unexpected:0,flaky:0});
  // The host can receive a structured binding call while a locator
  // assertion is polling. Only the user's evaluation belongs in the trace.
  writeFileSync(join(dir,'checkout.spec.ts'), `
    import {test, expect} from '@playwright/test';
    test('binding reply during assertion', async ({page}) => {
      await page.exposeFunction('lookup', ({record}) => ({label:record.toUpperCase()}));
      await page.evaluate(() => {
        void window.lookup({record:'order'}).then(reply => document.title = reply.label);
      });
      await expect(page).toHaveTitle('ORDER');
    });
  `);
  const binding = run(['--trace=on','--retries=0']);
  const archive = binding.specs[0].attempts[0].attachments.find(a => a.name === 'trace');
  execFileSync('python3',['-c', [
    'import json,sys,zipfile',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    ' events=[json.loads(line) for line in archive.read("trace.trace").splitlines()]',
    ' evaluations=[event for event in events if event.get("method") in ("handle.evaluate", "evaluateExpression")]',
    ' assert len(evaluations) == 1',
    ' assert evaluations[0]["method"] == "evaluateExpression" and evaluations[0]["type"] == "before"',
  ].join('\n'),archive.path]);
  writeFileSync(join(dir,'checkout.spec.ts'), `
    import {test, expect} from '@playwright/test';
    test('evaluation resolves just before navigation', async ({page}) => {
      await page.route('**/*', route => route.fulfill({ contentType:'text/html', body:'test' }));
      await page.goto('http://127.0.0.1:43861/start');
      const result = await page.evaluate(async () => {
        await new Promise(resolve => setTimeout(resolve,16));
        setTimeout(() => location.href = '/next', 2);
        return 42;
      });
      expect(result).toBe(42);
      await page.waitForURL('**/next');
    });
  `);
  for (const trace of ['off','on'])
    assert.equal(run(['--trace=' + trace,'--retries=0']).stats.expected,1);
  // Manual contexts inherit the current project's options just like the
  // page fixture. A later test in the same worker must see its own scope.
  writeFileSync(join(dir,'playwright.config.ts'), `
    export default {workers:1, use:{locale:'de-DE', reducedMotion:'reduce', trace:'on'}};
  `);
  writeFileSync(join(dir,'checkout.spec.ts'), `
    import {test, expect} from '@playwright/test';
    const settings = p => p.evaluate(() => [navigator.language, matchMedia('(prefers-reduced-motion: reduce)').matches]);
    test('manual', async ({browser, page}) => {
      expect(await settings(page)).toEqual(['de-DE', true]);
      const other = await browser.newContext();
      expect(await settings(await other.newPage())).toEqual(['de-DE', true]);
      await Promise.all([other.close(), other.close()]);
      expect(await settings(await browser.newPage({locale:'fr-FR'}))).toEqual(['fr-FR',true]);
    });
    test.describe('local override', () => {
      test.use({locale:'it-IT', reducedMotion:'no-preference'});
      test('independent context', async ({browser}) => {
        const c = await browser.newContext();
        expect(await settings(await c.newPage())).toEqual(['it-IT',false]);
        await c.close();
      });
    });
    test('restored', async ({browser}) => {
      expect(await settings(await browser.newPage())).toEqual(['de-DE', true]);
    });
  `);
  const manual = run([]);
  const archives = manual.specs[0].attempts[0].attachments.filter(a => a.name === 'trace');
  // The fixture, browser.newContext() and browser.newPage() each own a context.
  // Like Playwright, one archive carries the recordings of all of them.
  assert.equal(archives.length,1);
  execFileSync('python3',['-c', [
    'import json,sys,zipfile',
    'pages=set()',
    'with zipfile.ZipFile(sys.argv[1]) as archive:',
    ' assert archive.testzip() is None',
    ' read=lambda name: [json.loads(line) for line in archive.read(name).splitlines()]',
    ' for n in range(3):',
    '  actions=[e for e in read(f"{n}-trace.trace") if e.get("method") == "evaluateExpression"]',
    '  assert len(actions) == 1',
    '  pages.add(actions[0]["pageId"])',
    ' steps={e["callId"]: e for e in read("test.trace") if e["type"] == "before"}',
    ' hooks=[e["callId"] for e in steps.values() if e.get("title") == "Before Hooks"]',
    ' assert len(hooks) == 1 and any(e.get("parentId") == hooks[0] for e in steps.values())',
    'assert len(pages) == 3',
  ].join('\n'), archives[0].path]);
  // The trace commands list an action of both recordings once.
  const cli = (...args) => execFileSync(process.execPath, [join(process.cwd(),'client/cli/main.js'),'trace',...args], {cwd:dir, encoding:'utf8'});
  cli('open', archives[0].path);
  const listed = JSON.parse(cli('actions','--json')).filter(action => action.title.startsWith('Evaluate'));
  assert.equal(listed.length,3,JSON.stringify(listed));
  // Videos and proxies reach the context fixture in every installed browser.
  const engines = ['chromium','firefox','webkit'].filter(name => process.env[name.toUpperCase()]);
  writeFileSync(join(dir,'playwright.config.ts'), `
    export default {retries:1, use:{video:{mode:'retain-on-failure', size:{width:320, height:240}}, proxy:{server:'127.0.0.1:9', bypass:'127.0.0.1'}},
      projects:${JSON.stringify(engines)}.map(name => ({name, use:{browserName:name}}))};
  `);
  writeFileSync(join(dir,'checkout.spec.ts'), `
    import {createServer} from 'node:http';
    import {test, expect} from '@playwright/test';
    test('two pages', async ({page, context, browser}, info) => {
      const other = await context.newPage();
      await other.setContent('<h1>second</h1>');
      const manual = await browser.newContext();
      expect((await manual.newPage()).video()).toBe(null);
      await manual.close();
      expect(info.retry).toBe(1);
    });
    test.describe('own proxy', () => {
      test.use({proxy: async ({}, use) => {
        const server = createServer((request, response) => response.setHeader('content-type','text/html').end('<title>' + request.url + '</title>'));
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        await use({server:'127.0.0.1:' + server.address().port});
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }});
      test('page', async ({page}) => {
        await page.goto('http://shop.test/cart');
        await expect(page).toHaveTitle('http://shop.test/cart');
      });
    });
  `);
  const recorded = run(['--output=videos']);
  assert.deepEqual(recorded.stats, {expected:engines.length, unexpected:0, flaky:engines.length});
  for (const {title, attempts} of recorded.specs) {
    const [failed, passed] = attempts.map(a => a.attachments);
    assert.deepEqual(failed.map(a => a.name), title === 'two pages' ? ['video','video','error-context'] : []);
    assert.deepEqual(passed ?? [], []);
    for (const {path, contentType} of failed.slice(0, 2)) {
      assert.equal(contentType, 'video/webm');
      assert.equal(readFileSync(path).subarray(0,4).toString('hex'), '1a45dfa3');
    }
  }
  assert.match(run(['--output=again','--project=chromium','-g','two pages']).specs[0].attempts[0].attachments[1].path, /video-1\.webm$/);
  console.log('Project videos and proxies passed in ' + engines.join(', '));
  console.log('Chromium project trace, screenshot, nested use, expected failure and retry retention passed');
} finally { rmSync(dir,{recursive:true,force:true}); }
