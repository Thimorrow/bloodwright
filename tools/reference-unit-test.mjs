import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { monotonicTime, raceAgainstDeadline, SerializedFS } from './reference-unit.mjs';
import { getAPIRequestCodeGen } from './reference-unit-codegen.mjs';
import { codeFrame } from './reference-unit-frame.mjs';

test('deadline preserves callback values and errors', async () => {
  const deadline = monotonicTime() + 10000;
  assert.deepEqual(await raceAgainstDeadline(async () => 42, deadline), {result:42, timedOut:false});
  const failure = new Error('callback failed');
  await assert.rejects(raceAgainstDeadline(async () => { throw failure; }, deadline), failure);
});

test('a failed write does not poison later batches', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blood-unit-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const fs = new SerializedFS();
  fs.writeFile(join(dir, 'missing', 'file'), 'bad', true);
  const first = fs.sync();
  const file = join(dir, 'file');
  fs.writeFile(file, 'a');
  fs.writeFile(file, 'b');
  fs.writeFile(file, 'c', true);
  await assert.rejects(first, {code:'ENOENT'});
  await fs.sync();
  assert.equal(await readFile(file, 'utf8'), 'b');
});

test('request generation escapes decoded query values and keeps special keys as data', () => {
  const generator = getAPIRequestCodeGen('javascript');
  const code = generator.generatePlaywrightRequestCall({
    url:'https://example.org/?__proto__=a%27b%0Ac', method:'GET', headers:[],
  });
  assert.ok(code.includes(String.raw`['__proto__']: 'a\'b\nc'`));
});

test('frame keeps tab alignment across mixed line endings', () => {
  assert.equal(codeFrame('a\r\n\tx\u2029', {line:2, column:2}, {linesAbove:0, message:'here'}),
    '> 2 | \tx\n    | \t^ here\n  3 |');
});
