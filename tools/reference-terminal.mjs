import { stripVTControlCharacters as strip } from 'node:util';
import { diagnosticText } from './reference-diagnostics.mjs';
import { relative } from 'node:path';
import { cases } from './reference-blob.mjs';
import { streamText } from './reference-junit.mjs';

function elapsed(ms) {
  return ms < 1000 ? Math.round(ms) + 'ms' : Math.round(ms / 100) / 10 + 's';
}

// Display completed attempts on a pipe. On terminals, update the initial
// row while it is still visible and allocate a new row after scrolling.
function listRows(lines, options, env, count) {
  const tty = env.FORCE_TTY && !['0','false'].includes(env.FORCE_TTY);
  const [columns, height = 24] = (env.FORCE_TTY ?? '').split('x').map(Number);
  const width = columns > 1 ? columns : 80;
  const printSteps = env.LIST_PRINT_STEPS !== undefined ? env.LIST_PRINT_STEPS !== '0' : options.printSteps;
  let row = 0;
  function draw(previous, prefix, text, pending = '') {
    const replace = previous !== undefined && row - previous <= height;
    const target = replace ? previous : row++;
    if (tty && text.length + prefix.length > width)
      text = '…' + text.slice(prefix.length + 1 - width);
    const status = prefix + text;
    if (env.debug) lines.push(pending + '#' + target + ' : ' + status);
    else if (!replace) lines.push(pending + status);
    else {
      // Keep navigation separate from text so disabling color cannot erase it.
      lines.push({ pending, offset: row - target, status });
    }
    return target;
  }
  return (index, title, name, result, mark) => {
    const numberLabel = String(index).padStart(String(count).length);
    const prefix = '     ' + numberLabel + ' ';
    let initial = tty ? draw(undefined, prefix, title) : undefined;
    let number = 0, pending = '';
    const position = {stdout:0, stderr:0};
    function flush(until) {
      if (env.ordered || env.quiet) return;
      for (const type of ['stdout','stderr']) {
        const end = until?.[type] ?? result[type].length;
        if (end <= position[type]) continue;
        const text = streamText(result[type].slice(position[type], end));
        position[type] = end;
        const parts = (pending + text).split('\n');
        pending = parts.pop();
        for (const line of parts) {
          lines.push(line);
          row += 1 + Math.floor(strip(line).length / width);
        }
      }
    }
    function visit(steps, parent) {
      for (const step of steps ?? []) {
        if (step.category && step.category !== 'test.step') { visit(step.steps, parent); continue; }
        if (step.begin) flush(step.begin);
        const label = parent + ' › ' + step.title.split('\n')[0];
        let at, childPrefix;
        if (tty && printSteps) {
          childPrefix = prefix.trimEnd() + '.' + (++number) + ' ';
          at = draw(undefined, childPrefix, label);
        } else if (tty) initial = draw(initial, prefix, label);
        visit(step.steps, label);
        if (step.end) flush(step.end);
        if (printSteps) {
          childPrefix ??= prefix.trimEnd() + '.' + (++number) + ' ';
          draw(at, childPrefix, label + ' (' + elapsed(step.duration) + ')');
        } else if (tty) initial = draw(initial, prefix, parent);
      }
    }
    if (tty || printSteps) visit(result.steps, tty && printSteps ? name : title);
    flush();
    if (pending) row += Math.floor(strip(pending).length / width);
    draw(initial, '  ' + mark + '  ' + numberLabel + ' ', title + (mark === '-' ? '' : ' (' + elapsed(result.duration) + ')'), pending);
    if (tty && (pending || result.stderr.at(-1)?.text === '')) {
      lines.push('');
      ++row;
    }
  };
}

export function terminalOutput(report, format, options, env) {
  const tests = [...cases(report)];
  const order = new Map(report.config.projects.map((p, index) => [p.id, index]));
  tests.sort((a,b) => order.get(a.test.projectId) - order.get(b.test.projectId));
  const count = tests.length;
  const lines = [];
  if (count) lines.push('Running ' + count + (count === 1 ? ' test' : ' tests') + ' using ' +
    env.width + (env.width === 1 ? ' worker' : ' workers'), '');
  let index = 0, dots = '', failure = 0;
  if (env.ordered?.length && !env.quiet)
    lines.push({stream:env.ordered.map(chunk => chunk.text).join('').replace(/\n$/, '')});
  const show = (value, color) => env.color ? '\x1b[' + color + 'm' + value + '\x1b[39m' : value;
  const globalTags = new Set([env.globalTags ?? []].flat());
  const tagless = env.LIST_OMIT_TAGS !== undefined ? env.LIST_OMIT_TAGS !== '0' : options.omitTags;
  const list = listRows(lines, options, env, count);
  const inline = options.printFailuresInline ?? env.LIST_PRINT_FAILURES_INLINE === '1';
  const diagnostics = inline ? lines : [];
  const timings = new Map();
  for (const {parents, spec, test} of tests) {
    const title = (test.projectName ? '[' + test.projectName + '] › ' : '') +
      spec.file + ':' + spec.line + ':' + spec.column + ' › ' + [...parents, spec.title].join(' › ') +
      (tagless ? '' : spec.tags.filter(tag => !globalTags.has('@' + tag) && !spec.title.split(/\s+/).includes('@' + tag)).map(tag => ' @' + tag).join(''));
    for (const [i, result] of test.results.entries()) {
      ++index;
      if (!spec.parallel) {
        const file = (test.projectName ? '[' + test.projectName + '] › ' : '') + spec.file;
        timings.set(file, (timings.get(file) ?? 0) + result.duration);
      }
      const retry = result.retry ? ' (retry #' + result.retry + ')' : '';
      const ok = result.status === test.expectedStatus;
      const skipped = result.status === 'skipped';
      const last = i === test.results.length - 1;
      if (format === 'dot') {
        dots += skipped ? show('°', 33) : !last ? show('×', 33) :
          test.status === 'flaky' ? show('±', 33) : ok ? show('·', 32) : show(result.status === 'timedOut' ? 'T' : 'F', 31);
        if (index % 80 === 0) dots += '\n';
      } else if (format === 'line') {
        const heading = '[' + index + '/' + count + '] ' + (retry ? '(retries) ' : '') + title + retry;
        lines.push(heading);
        if (env.FORCE_TTY && env.FORCE_TTY !== '0') {
          const visit = (steps, parent) => {
            for (const step of steps ?? []) {
              const name = parent + ' › ' + step.title.split('\n')[0];
              lines.push(name);
              visit(step.steps, name);
            }
          };
          visit(result.steps, heading);
        }
      } else {
        const mark = skipped ? '-' : ok ? '✓' : '✘';
        list(index, title + retry, spec.title, result, mark);
      }
      if (!env.quiet && format !== 'list') {
        for (const chunks of [result.stdout, result.stderr]) {
          if (!chunks.length) continue;
          if (format === 'line') lines.push(chunks.map(c => streamText([c])).join('\n\n').trimEnd());
          else lines.push(streamText(chunks).trimEnd());
        }
      }
      if (ok || skipped) continue;
      if (!i || inline) {
        let path = '', steps = result.steps;
        while (steps) {
          const failing = steps.filter(s => s.error);
          if (failing.length !== 1) break;
          path += ' › ' + failing[0].title;
          steps = failing[0].steps;
        }
        if (result.errors.some(e => e.stepPath)) {
          // Grouping errors carry no step of their own. Intersect the
          // paths of the underlying independent failures.
          const causes = result.errors.filter(error => !error.aggregate);
          const common = [...(causes[0]?.stepPath ?? [])];
          for (const error of causes)
            while (common.length && !common.every((t, n) => t === error.stepPath?.[n])) common.pop();
          path = common.map(t => ' › ' + t).join('');
        }
        if (!i) ++failure;
        diagnostics.push((failure + ') ' + title + path + ' ').padEnd(100, '─'));
      }
      if (i) diagnostics.push(('Retry #' + result.retry + ' ').padEnd(100, '─'));
      for (const error of result.errors) {
        // With a separate diagnostic stream keep the compact stack, otherwise
        // source lines can look like another copy of a write to stderr.
        const text = diagnosticText(error, !!result.stderr.length);
        diagnostics.push(text.split('\n').map(line =>
          !line || line.startsWith('    ') ? line : '    ' + line
        ).join('\n'));
      }
      if (result.status === 'passed') diagnostics.push('Expected to fail, but passed.');
      const attachments = result.attachments.filter(a => a.name !== 'error-context');
      if (attachments.length) diagnostics.push(env.formatAttachments(env.dir, attachments));
      for (const a of result.attachments)
        if (a.name === 'error-context' && a.path) diagnostics.push('Error Context: ' + relative(env.dir, a.path));
    }
  }
  if (dots) lines.push(dots.trimEnd());
  if (!inline) lines.push(...diagnostics);
  if (env.limit && env.didNotRun && report.stats.unexpected >= env.limit)
    lines.push('Testing stopped early after ' + env.limit + ' maximum allowed failures.');
  if (env.slow) {
    const slow = [...timings].filter(([,ms]) => ms > env.slow.threshold).sort((a,b) => b[1] - a[1]);
    for (const [file, ms] of slow.slice(0, env.slow.max || slow.length))
      lines.push('Slow test file: ' + file + ' (' + elapsed(ms) + ')');
    if (slow.length) lines.push('Consider running tests from slow files in parallel.');
  }
  for (const error of report.errors) lines.push(error.snippet ? diagnosticText(error) : error.message);
  if (count && report.errors.length) lines.push((report.errors.length === 1 ? '1 error was' : report.errors.length + ' errors were') +
    ' not a part of any test, see above for details');
  const {expected, unexpected, skipped, flaky} = report.stats;
  for (const [n, status] of [[unexpected,'failed'],[flaky,'flaky'],[skipped,'skipped'],[env.didNotRun,'did not run'],[expected,'passed']])
    if (n) lines.push(n + ' ' + status + (status === 'passed' ? ' (' + elapsed(report.stats.duration) + ')' : ''));
  const display = text => env.color ? text : strip(text);
  return lines.map(line => {
    if (typeof line === 'string') return display(line);
    if (line.stream !== undefined) return display(line.stream);
    const { pending, offset, status } = line;
    return display(pending) + '\x1b[' + offset + 'A\x1b[2K\x1b[0G' + display(status) + '\x1b[0G\x1b[' + offset + 'E';
  }).join('\n') + '\n';
}
