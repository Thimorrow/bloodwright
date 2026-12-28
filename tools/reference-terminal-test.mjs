import assert from 'node:assert/strict';
import test from 'node:test';
import { terminalOutput } from './reference-terminal.mjs';

function render(text, color = false, FORCE_TTY = '80') {
  const result = { status: 'passed', duration: 1, stdout: [{ text }], stderr: [] };
  const attempt = { expectedStatus: 'passed', results: [result] };
  const spec = { file: 'a.ts', line: 1, column: 1, title: 'passes', tags: [], tests: [attempt] };
  const report = { config: { projects: [] }, suites: [{ specs: [spec] }], errors: [], stats: { expected: 1, duration: 1 } };
  return terminalOutput(report, 'list', {}, { FORCE_TTY, width: 1, color });
}

for (const [length, offset] of [[20, 2], [100, 3], [180, 4]]) {
  test(`redraws the original row after ${length} columns without color`, () => {
    const line = 'a'.repeat(length) + '\n';
    assert.ok(render(line).includes(line + `\x1b[${offset}A\x1b[2K\x1b[0G  ✓  1 a.ts:1:1 › passes (1ms)\x1b[0G\x1b[${offset}E`));
  });
}

test('ANSI styling consumes no columns and depends on color settings', () => {
  const plain = 'x'.repeat(78);
  const styled = '\x1b[31m' + plain + '\x1b[0m\n';
  assert.ok(render(styled, true).includes(styled + '\x1b[2A'));
  assert.ok(render(styled).includes(plain + '\n\x1b[2A'));
  assert.doesNotMatch(render(styled, false, '0'), /\x1b/);
});

test('an unfinished line counts only its wraps before redraw', () => {
  for (const [length, offset] of [[20, 1], [180, 3]]) {
    const text = 'x'.repeat(length);
    assert.ok(render(text).includes(text + `\x1b[${offset}A`));
  }
});

test('list replay expands user steps and suppresses internal hook and assertion rows', () => {
  const result = {status:'passed', duration:5, stdout:[], stderr:[], steps:[
    {category:'hook', title:'Before Hooks', duration:1},
    {category:'test.step', title:'verify', duration:3, steps:[{category:'expect', title:'assertion', duration:1}]},
  ]};
  const spec = {file:'a.ts', line:1, column:1, title:'passes', tags:[], tests:[{expectedStatus:'passed',results:[result]}]};
  const report = {config:{projects:[]}, suites:[{specs:[spec]}], errors:[], stats:{expected:1, duration:5}};
  const output = terminalOutput(report, 'list', {printSteps:true}, {width:1});
  assert.match(output, /verify/);
  assert.doesNotMatch(output, /Before Hooks|assertion/);
});

test('line output omits global tags while retaining local tags', () => {
  const result = {status:'passed', duration:1, stdout:[], stderr:[]};
  const spec = {file:'a.ts', line:1, column:1, title:'passes', tags:['global','fast'],
    tests:[{expectedStatus:'passed', results:[result]}]};
  const report = {config:{projects:[]}, suites:[{specs:[spec]}], errors:[], stats:{expected:1, duration:1}};
  const output = terminalOutput(report, 'line', {}, {width:1, globalTags:'@global'});
  assert.match(output, /passes @fast/);
  assert.doesNotMatch(output, /@global/);
});

test('rounding to the next attempt also clips nested Perfetto steps', async () => {
  const {perfettoReport} = await import('../client/report-perfetto.mjs');
  const spec = (title, startTime, steps) => ({title, file:'a.ts', line:1, column:1,
    tests:[{expectedStatus:'passed', results:[{status:'passed', parallelIndex:0, startTime, duration:10, steps}]}]});
  const steps = [{title:'outer', startTime:2, duration:8, steps:[{title:'inner', startTime:4, duration:6}]}];
  const report = {config:{projects:[], rootDir:process.cwd()}, stats:{startTime:0, duration:20},
    suites:[{specs:[spec('first', 0, steps), spec('second', 9, [])]}], errors:[]};
  const events = perfettoReport(report).traceEvents.filter(e => e.ph === 'X');
  assert.deepEqual(events.map(e => [e.name, e.ts + e.dur]), [
    ['first', 9000], ['outer', 9000], ['inner', 9000], ['second', 19000],
  ]);
});
