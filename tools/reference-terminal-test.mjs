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
