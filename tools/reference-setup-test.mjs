import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInlineTest } from './reference-inline.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'blood-setup-'));
  t.after(() => rmSync(dir, {recursive:true, force:true}));
  return {outputPath:() => dir};
}

test('global hooks share plugin state and unwind around the selected project', async t => {
  const result = await runInlineTest(fixture(t), {
    'dir/playwright.config.ts':`
      const plugins = ['first','second'].map(name => () => ({
        setup() { console.log('%%start ' + name); },
        teardown() { console.log('%%end ' + name); throw Error('failed ' + name); }
      }));
      export default {
        '@playwright/test': {plugins},
        globalSetup:'local-package', globalTeardown:['./one','./two'],
        projects:[{name:'a'}, {name:'b',use:{baseURL:'http://localhost'}}]
      }`,
    'dir/node_modules/local-package/index.js':`
      module.exports = config => {
        if (config.projects[1] !== config.filteredProjects[0]) throw Error('unexpected project');
        process.env.SEED = config.filteredProjects[0].use.baseURL;
        console.log('%%setup ' + process.env.PLAYWRIGHT_TEST);
        return () => { console.log('%%callback'); throw Error('callback failed'); };
      }`,
    'dir/one.ts':"export default () => console.log('%%one')",
    'dir/two.ts':"export default () => console.log('%%two')",
    'dir/a.spec.ts':`
      import {test, expect} from '@playwright/test';
      test('seed', () => {
        expect(process.env.SEED).toBe('http://localhost');
        console.log('%%worker ' + process.env.PLAYWRIGHT_TEST);
      });`,
  }, {config:'dir', project:'b', reporter:'line'});
  assert.equal(result.passed, 1, result.output);
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.outputLines, ['start first','start second','setup 1','worker 1',
    'callback','one','two','end second','end first']);
  assert.match(result.output, /callback failed/);
  assert.match(result.output, /failed second/);
  assert.match(result.output, /failed first/);
  assert.match(result.output, /throw Error\('failed '/);
});

test('setup timeout skips workers and leaves time for cleanup and declared teardown', async t => {
  const result = await runInlineTest(fixture(t), {
    'playwright.config.ts':`export default {
      globalTimeout:1000, globalSetup:['./init','./wait'], globalTeardown:'./end'
    }`,
    'init.ts':"export default () => () => console.log('%%cleanup')",
    'wait.ts':'export default () => new Promise(resolve => setTimeout(resolve, 30000))',
    'end.ts':"export default () => console.log('%%end')",
    'a.spec.ts':"import {test} from '@playwright/test'; test('unexpected', () => {});",
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.results.length, 0);
  assert.match(result.output, /Timed out waiting 1s for the global setup to run/);
  assert.deepEqual(result.outputLines, ['cleanup','end']);
});
