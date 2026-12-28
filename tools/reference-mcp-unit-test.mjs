import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Response } from '../client/cli/response.js';
import { createRequire } from 'node:module';
import test from 'node:test';
import { tools } from './reference-unit-mcp-config.mjs';
import { annotationArchive, reportAnnotations } from './reference-annotations.mjs';

const fixture = createRequire(new URL('./reference-deps/package.json', import.meta.url));

test('real fixture dependencies parse flags and provide namespaced logging', async () => {
  const {Command} = fixture('commander');
  const command = tools.decorateMCPCommand(new Command());
  command.parse(['--browser=webkit', '--timeout-action=0'], {from:'user'});
  const config = await tools.resolveCLIConfigForMCP(command.opts(), {PLAYWRIGHT_MCP_TIMEOUT_ACTION:'9000'});
  assert.equal(config.timeouts.action, 0);
  assert.equal(config.browser.browserName, 'webkit');
  assert.equal(fixture('debug')('itest').namespace, 'itest');
});

test('mobile overrides do not mutate shared descriptors', async () => {
  const mobile = () => tools.resolveCLIConfigForMCP({mobile:true}, {});
  const first = await mobile();
  const {viewport} = first.browser.contextOptions;
  const width = viewport.width;
  viewport.width = 1;
  assert.equal((await mobile()).browser.contextOptions.viewport.width, width);
});

const frame = {
  title:'Tab', sessionTitle:'Demo', url:'about:blank', viewportWidth:800, viewportHeight:600,
  annotations:[{x:12, y:20, width:30, height:40, text:'Label'}],
  data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

test('cancelled and empty submissions produce no attachments', async () => {
  const text = [];
  for (const value of [{type:'cancelled'}, {type:'submitted', frames:[]}])
    await reportAnnotations(value, {text:line => text.push(line)});
  assert.deepEqual(text, Array(2).fill('No annotations were submitted.'));
});

test('single and multiple screenshots use Blood output paths and preserve image bytes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'blood-annotations-'));
  t.after(() => rm(cwd, {recursive:true, force:true}));
  const session = {outputDir:join(cwd, '.playwright-cli')};
  const response = new Response(session, {cwd});
  await reportAnnotations({type:'submitted', frames:[frame]}, response);
  assert.equal(response.results[0], 'Demo / Tab @ about:blank (800x600)');
  assert.equal(response.results[1], '  { x: 12, y: 20, width: 30, height: 40 }: Label');
  assert.match(response.results[2], /^- \[Annotation image\]\(\.playwright-cli[\\/]annotations-.*\.png\)$/);
  const multi = new Response(session, {cwd});
  await reportAnnotations({type:'submitted', frames:[frame, {...frame, ariaSnapshot:'- button'}]}, multi);
  assert.equal(multi.results[0], '## Screenshot 1\n' + response.results[0]);
  assert.equal(multi.results[3], '## Screenshot 2\n' + response.results[0]);
  const image = multi.results[5].match(/^- \[Annotation image 2\]\((.*annotations-2-.*\.png)\)$/);
  assert.deepEqual(await readFile(join(cwd, image[1])), Buffer.from(frame.data, 'base64'));
  const snapshot = multi.results[6].match(/^- \[Annotation snapshot 2\]\((.*\.yaml)\)$/);
  assert.equal(await readFile(join(cwd, snapshot[1]), 'utf8'), '- button');
});

test('zip.js reads the actual feedback archive after retry', async () => {
  const zip = fixture('@zip.js/zip.js');
  const submission = {frames:[frame], feedback:'My feedback'};
  const bytes = await annotationArchive(submission);
  assert.deepEqual(await annotationArchive(submission), bytes);
  const reader = new zip.ZipReader(new zip.Uint8ArrayReader(bytes), {useWebWorkers:false});
  try {
    const files = Object.fromEntries((await reader.getEntries()).map(entry => [entry.filename, entry]));
    const md = await files['feedback.md'].getData(new zip.TextWriter());
    assert.match(md, /My feedback/);
    assert.match(md, /800x600/);
    assert.ok(md.includes('[Screenshot 1](annotations-1.png)'));
    const png = await files['annotations-1.png'].getData(new zip.Uint8ArrayWriter());
    assert.deepEqual(Buffer.from(png), Buffer.from(frame.data, 'base64'));
  } finally {
    await reader.close();
  }
});

for (const [name, count] of [['config-resolve', 85], ['annotate', 15]]) {
  const spec = '.reference/playwright/tests/mcp/' + name + '.spec.ts';
  test('pinned ' + name + ' runtime imports', {skip:process.env.BLOOD_TEST_PINNED_MCP !== '1'}, () => {
    const host = (args, input) => execFileSync(process.execPath, ['client/spec-host.mjs', spec, ...args], {
      input, timeout:15000, encoding:'utf8',
      env:{PATH:process.env.PATH, BLOOD_UPSTREAM_URL:'http://127.0.0.1:1', BLOOD_UPSTREAM_REFERENCE:'1'},
    });
    const titles = JSON.parse(host(['list']));
    assert.equal(titles.length, count);
    if (name !== 'config-resolve') return;
    const input = titles.map(title => JSON.stringify({title, retry:0})).join('\n') + '\n';
    const results = host(['serve', '_', 'chromium'], input).trim().split('\n').map(line => JSON.parse(line));
    for (const row of results) assert.ok(row.ok, row.title + '\n' + row.stderr);
    assert.deepEqual(results.map(row => row.title), titles);
    assert.equal(results.filter(row => row.status === 'skipped').length, process.platform === 'win32' ? 9 : 1);
  });
}

test('installation debug import resolves only for npmTest without loading that fixture',
  {skip:process.env.BLOOD_TEST_PINNED_MCP !== '1'}, () => {
    // Install the real host hooks with the browser-free config spec. Only use
    // the installation filename as the resolution parent, never as an entry.
    execFileSync(process.execPath, ['--input-type=module', '--experimental-import-meta-resolve', '-e', `
      import assert from 'node:assert/strict';
      import { createRequire } from 'node:module';
      import { pathToFileURL } from 'node:url';
      process.argv = [process.execPath, 'client/spec-host.mjs', '.reference/playwright/tests/mcp/config-resolve.spec.ts', 'list'];
      const parent = pathToFileURL('.reference/playwright/tests/installation/npmTest.ts');
      const other = new URL('./unrelated.ts', parent);
      const unrelated = () => {
        try { return import.meta.resolve('debug', other.href); }
        catch (error) { return error.code; }
      };
      const before = unrelated();
      await import('./client/spec-host.mjs');
      const expected = pathToFileURL(createRequire(pathToFileURL('tools/reference-deps/package.json')).resolve('debug')).href;
      assert.equal(import.meta.resolve('debug', parent.href), expected);
      assert.equal(createRequire(parent)('debug')('itest').namespace, 'itest');
      assert.equal(unrelated(), before);
    `], {timeout:10000, env:{PATH:process.env.PATH, BLOOD_UPSTREAM_URL:'http://127.0.0.1:1', BLOOD_UPSTREAM_REFERENCE:'1'}});
  });
