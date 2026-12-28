import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { expect, withSoftAssertions } from '../expect.js';
import { applyRebaselines, createPatch } from '../snapshot-source.js';
import { runWithTestContext } from '../test.js';

function fixture(t, mode, project = {}) {
  const root = mkdtempSync(join(tmpdir(), 'blood-aria-test-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  t.mock.method(console, 'log', () => {});
  const file = join(root, 'sample.spec.js');
  const info = {titlePath:['example'], file, config:{updateSnapshots:mode}, _rebaselines:join(root, 'journal'),
    project:{name:'chromium', testDir:root, configDir:root, snapshotDir:root, ...project}};
  const templates = [];
  // Stand in for the driver, whose comparison only passes for this template.
  const locator = (raw, regex = raw, found = true) => ({async _assert({template, isNot}) {
    templates.push(template);
    if ((template === raw) !== isNot) return;
    throw Error('expect: __blood_expect_failed__:' + JSON.stringify({found, hasReceived:found, received:found ? {raw, regex} : undefined}));
  }});
  return {root, info, templates, locator, snapshots:file + '-snapshots',
    run:callback => runWithTestContext({info}, () => withSoftAssertions(callback)),
    write(name, text) {
      const path = join(root, name);
      mkdirSync(dirname(path), {recursive:true});
      writeFileSync(path, text);
    }};
}

test('ARIA files are numbered, written and reported by update mode', async t => {
  for (const mode of ['default', 'missing', 'all', 'none']) {
    const f = fixture(t, mode);
    const run = f.run(async () => {
      await expect(f.locator('- button "1"', '- button /\\d+/')).toMatchAriaSnapshot();
      await expect(f.locator('- link')).toMatchAriaSnapshot({name:'a_b.aria.yml'});
    });
    if (mode === 'default') await assert.rejects(run, error => error.errors.length === 2 && /writing actual/.test(error.errors[0].message));
    else if (mode === 'none') await assert.rejects(run, /doesn't exist/);
    else await run;
    assert.equal(!!f.info._hasNonRetriableError, mode === 'default');
    if (mode === 'none') { assert.equal(existsSync(f.snapshots), false); continue; }
    assert.equal(readFileSync(join(f.snapshots, 'example-1.aria.yml'), 'utf8'), '- button /\\d+/');
    assert.equal(readFileSync(join(f.snapshots, 'a-b.aria.yml'), 'utf8'), '- link');
  }
});

test('changed keeps matching files, updates legacy names and never accepts a missing element', async t => {
  const f = fixture(t, 'changed');
  f.write('sample.spec.js-snapshots/example-1.yml', '\n  - old\n');
  f.write('sample.spec.js-snapshots/same.aria.yml', '\n  - same\n');
  await f.run(async () => {
    await expect(f.locator('- new')).toMatchAriaSnapshot();
    await expect(f.locator('- same')).toMatchAriaSnapshot({name:'same.aria.yml'});
  });
  assert.equal(readFileSync(join(f.snapshots, 'example-1.yml'), 'utf8'), '- new');
  assert.equal(readFileSync(join(f.snapshots, 'same.aria.yml'), 'utf8'), '\n  - same\n');
  await assert.rejects(f.run(() => expect(f.locator('', '', false)).toMatchAriaSnapshot('- old')), /not found/);
  await assert.rejects(f.run(() => expect(f.locator('- same')).not.toMatchAriaSnapshot({name:'same.aria.yml'})), /failed/);
  assert.equal(existsSync(f.info._rebaselines), false);
});

test('ARIA config selects its path and child mode', async t => {
  const f = fixture(t, 'none', {snapshotPathTemplate:'other/{arg}{ext}',
    expect:{toMatchAriaSnapshot:{pathTemplate:'aria/{arg}{ext}', children:'equal'}}});
  f.write('aria/x.aria.yml', '- list');
  await f.run(() => expect(f.locator('- /children: equal\n- list')).toMatchAriaSnapshot({name:'x.aria.yml'}));
  await assert.rejects(f.run(() => expect(f.locator('- list')).toMatchAriaSnapshot('- /children: contain\n- list')), /failed/);
  assert.equal(f.templates.at(-1), '- /children: contain\n- list');
  f.info.project.ignoreSnapshots = true;
  await f.run(() => expect(f.locator('- list')).toMatchAriaSnapshot('- other'));
});

test('ARIA updates do not write through links', {skip:process.platform === 'win32'}, async t => {
  const f = fixture(t, 'all');
  f.write('outside', 'private');
  mkdirSync(f.snapshots);
  symlinkSync(join(f.root, 'outside'), join(f.snapshots, 'x.aria.yml'));
  await assert.rejects(f.run(() => expect(f.locator('- list')).toMatchAriaSnapshot({name:'x.aria.yml'})), /regular snapshot file/);
  assert.equal(readFileSync(join(f.root, 'outside'), 'utf8'), 'private');
});

test('inline templates record the matcher location and need a collecting runner', async t => {
  const f = fixture(t, 'missing');
  await f.run(() => expect(f.locator('- list')).toMatchAriaSnapshot(''));
  const site = JSON.parse(readFileSync(f.info._rebaselines, 'utf8'));
  assert.equal(site.file, import.meta.filename);
  assert.equal(site.snapshot, '- list');
  const line = readFileSync(site.file, 'utf8').split('\n')[site.line - 1];
  assert.ok(line.slice(site.column - 1).startsWith('toMatchAriaSnapshot'));
  await assert.rejects(f.run(() => expect(f.locator('- list')).not.toMatchAriaSnapshot('')), /can't generate new baselines/);
  f.info._rebaselines = undefined;
  await assert.rejects(f.run(() => expect(f.locator('- list')).toMatchAriaSnapshot('')), /failed/);
});

const source = `
  const a = 1;
  await expect(page).toMatchAriaSnapshot(\`\`);
  await expect(page).toMatchAriaSnapshot( /* old */ 'it\\'s', { timeout: 1 });
  await expect(page).toMatchAriaSnapshot(value);
  `;
const site = (file, line, snapshot = '- a: `${1}\\d') => ({file, line, column:22, snapshot});

test('source updates change only literals inside the project', t => {
  for (const method of ['patch', 'overwrite', '3way']) {
    const f = fixture(t, 'all');
    const file = join(f.root, 'a.spec.ts');
    writeFileSync(file, source);
    mkdirSync(join(f.root, '.git'));
    const sites = [site(file, 3), site(file, 3), site(file, 4, '- b'), site(file, 5)];
    writeFileSync(f.info._rebaselines, sites.map(item => JSON.stringify(item) + '\n').join(''));
    const safe = path => {
      if (!resolve(path).startsWith(f.root)) throw Error('outside');
      return path;
    };
    const {output, errors} = applyRebaselines(f.info._rebaselines, {method, outputDir:join(f.root, 'test-results'), cwd:f.root, safe});
    assert.match(output, /New baselines created for:\n\n  a\.spec\.ts\n/);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /a\.spec\.ts:5:22: expected a string literal/);
    const patch = join(f.root, 'test-results/rebaselines.patch');
    assert.equal(existsSync(patch), method === 'patch');
    if (method === 'patch') {
      assert.equal(readFileSync(file, 'utf8'), source);
      execFileSync('git', ['apply', patch], {cwd:f.root});
    }
    const result = readFileSync(file, 'utf8');
    if (method === '3way') assert.match(result, /<<<<<<< HEAD\n[^]*``[^]*=======\n[^]*>>>>>>> SNAPSHOT\n/);
    else assert.equal(result, source.replace('``', '`\n    - a: \\`\\${1}\\\\d\n  `').replace("'it\\'s'", '`\n    - b\n  `'));
    writeFileSync(f.info._rebaselines, JSON.stringify(site('/elsewhere/a.ts', 1)) + '\n');
    assert.throws(() => applyRebaselines(f.info._rebaselines, {method, outputDir:f.root, cwd:f.root, safe}), /outside/);
  }
});

test('patches separate distant hunks and mark a missing final newline', () => {
  const lines = Array.from({length:20}, (_, i) => 'line ' + i);
  const after = lines.with(1, 'first').with(18, 'last');
  const patch = createPatch('a.ts', lines.join('\n'), after.join('\n'));
  assert.match(patch, /@@ -1,5 \+1,5 @@/);
  assert.match(patch, /@@ -16,5 \+16,5 @@/);
  assert.ok(patch.endsWith(' line 19\n\\ No newline at end of file\n'));
});
