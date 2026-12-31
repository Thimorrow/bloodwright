// Terminal reporters for live runs and merged reports. Adapted from Playwright 1.66.1,
// packages/playwright/src/reporters/{base,list,line,dot,github,failures,listModeReporter}.ts.
// Copyright (c) Microsoft Corporation. Apache-2.0. See LICENSE and NOTICE.
import { relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters as strip } from 'node:util';

const paint = (open, close) => text => '\x1b[' + open + 'm' + text + '\x1b[' + close + 'm';
const styles = {bold:[1,22], dim:[2,22], red:[31,39], green:[32,39], yellow:[33,39], cyan:[36,39], gray:[90,39]};
const realColors = {enabled:true, ...Object.fromEntries(Object.entries(styles).map(([name, codes]) => [name, paint(...codes)]))};
export const noColors = {enabled:false, ...Object.fromEntries(Object.keys(styles).map(name => [name, text => String(text)]))};

export function envFlag(name, fallback) {
  const value = process.env[name];
  return value === 'false' || value === '0' ? false : value ? true : Boolean(fallback);
}

export function terminalScreen() {
  const {FORCE_COLOR, DEBUG_COLORS, NO_COLOR, PLAYWRIGHT_FORCE_TTY:force} = process.env;
  const {stdout, stderr} = process;
  let isTTY = Boolean(stdout.isTTY), ttyWidth = stdout.columns || 0, ttyHeight = stdout.rows || 0;
  if (force === 'false' || force === '0') [isTTY, ttyWidth, ttyHeight] = [false, 0, 0];
  else if (force) {
    isTTY = true;
    const size = /^(\d+)x(\d+)$/.exec(force);
    if (force === 'true' || force === '1') {
      ttyWidth ||= 100;
      ttyHeight ||= 40;
    } else [ttyWidth, ttyHeight] = size ? [Number(size[1]), Number(size[2])] : [Number(force) || 100, 40];
  }
  const off = value => value === '0' || value === 'false';
  const color = !off(DEBUG_COLORS) && !off(FORCE_COLOR) && !NO_COLOR && Boolean(isTTY || DEBUG_COLORS || FORCE_COLOR);
  const target = stream => ({write:chunk => stream.write(color ? chunk : strip(chunk.toString()))});
  return {isTTY, ttyWidth, ttyHeight, colors:color ? realColors : noColors, stdout:target(stdout), stderr:target(stderr)};
}

export function duration(ms) {
  if (ms < 0 || !Number.isFinite(ms)) return '-';
  if (ms < 1000) return ms.toFixed(0) + 'ms';
  for (const [unit, size, limit] of [['s',1000,60], ['m',60000,60], ['h',3600000,24]])
    if (ms / size < limit) return (ms / size).toFixed(1) + unit;
  return (ms / 86400000).toFixed(1) + 'd';
}

const graphemes = new Intl.Segmenter(undefined, {granularity:'grapheme'});
const segments = text => [...graphemes.segment(text)];
const wide = /^(?:\p{Emoji_Presentation}|\p{Script=Han}|\p{Script=Hangul}|\p{Script=Hiragana}|\p{Script=Katakana}|[\u3000-\u303e\uff01-\uff60\uffe0-\uffe6])/u;
const cells = segment => wide.test(segment) ? 2 : 1;
const textWidth = text => segments(text).reduce((n, {segment}) => n + cells(segment), 0);

function suffix(text, width) {
  let begin = text.length;
  for (const {segment, index} of segments(text).reverse()) {
    if (cells(segment) > width) break;
    width -= cells(segment);
    begin = index;
  }
  return text.slice(begin);
}

// Keep the end of a title, which names the test, and every control sequence.
function fit(line, width, prefix = '') {
  width -= textWidth(strip(prefix));
  if (textWidth(strip(line)) <= width) return line;
  const marker = width > 0 ? '…' : '';
  width = Math.max(0, width - 1);
  const parts = line.split(/(\x1b\[[\d;]*[A-Za-z])/);
  for (let i = parts.length - 1; i >= 0; i -= 2) {
    const text = suffix(parts[i], width);
    width = text.length < parts[i].length ? 0 : width - textWidth(text);
    parts[i] = text;
  }
  return marker + parts.join('');
}

export function errorStack(stack) {
  const lines = stack.split('\n');
  const first = lines.findIndex(line => line.startsWith('    at '));
  const stackLines = first < 0 ? [] : lines.slice(first).map(line => line.replace(/file:\/\/\/[^\s)]+?(?=:\d+:\d+)/, url => {
    try { return fileURLToPath(url); } catch { return url; }
  }));
  const location = stackLines.map(line => /(?:\(|at (?:async )?)([^()]+):(\d+):(\d+)\)?$/.exec(line))
    .filter(match => match && !match[1].startsWith('node:') && !match[1].includes(sep + 'node_modules' + sep))
    .map(([, file, line, column]) => ({file, line:Number(line), column:Number(column)}))[0];
  return {message:lines.slice(0, first < 0 ? undefined : first).join('\n'), stackLines, location};
}

export function formatError({colors}, error) {
  const message = error.message || error.value || '';
  if (!error.stack && !error.location) return {message};
  const stack = error.stack && errorStack(error.stack);
  const lines = [stack?.message || message];
  if (error.snippet) lines.push('', colors.enabled ? error.snippet : strip(error.snippet));
  if (stack?.stackLines.length) lines.push(colors.dim(stack.stackLines.join('\n')));
  if (error.cause) lines.push(colors.dim('[cause]: ') + formatError({colors}, error.cause).message);
  return {location:error.location ?? stack?.location, message:lines.join('\n')};
}

const indent = (text, tab) => text.replace(/^(?=.+$)/gm, tab);

function separator({colors, ttyWidth}, text) {
  text += ' ';
  return text + colors.dim('─'.repeat(Math.max(0, Math.min(100, ttyWidth || 100) - strip(text).length)));
}

export function resultErrors(screen, test, result) {
  const errors = [];
  const add = text => errors.push({message:indent(screen.colors.red(text), '    ')});
  if (result.status === 'passed' && test.expectedStatus === 'failed') add('Expected to fail, but passed.');
  if (result.status === 'interrupted') add('Test was interrupted.');
  return [...errors, ...result.errors.map(error => {
    const {message, location} = formatError(screen, error);
    return {message:indent(message, '    '), location};
  })];
}

// Show the images of one failed comparison together.
function groupAttachments(attachments) {
  const groups = new Map(), result = [];
  for (const attachment of attachments) {
    const [, name, kind] = attachment.path && /^(.*)-(expected|actual|diff|previous)(\.[^.]+)?$/.exec(attachment.name) || [];
    if (kind === undefined) { result.push(attachment); continue; }
    if (!groups.has(name)) {
      groups.set(name, {...attachment, name});
      result.push(groups.get(name));
    }
    groups.get(name)[kind] = attachment;
  }
  return result;
}

function packageCommand() {
  const agent = process.env.npm_config_user_agent ?? '';
  return agent.includes('yarn') ? 'yarn' : agent.includes('pnpm') ? 'pnpm exec' : 'npx';
}

function stepSuffix(step) {
  const titles = [];
  for (let item = step; item; item = item.parent) titles.unshift(item.subtitle ? item.title + ' ' + item.subtitle : item.title);
  return titles.map(title => ' › ' + title.split('\n')[0]).join('');
}

class TerminalReporter {
  constructor(name, options = {}) {
    this.options = {...options, omitTags:envFlag('PLAYWRIGHT_' + name + '_OMIT_TAGS', options.omitTags)};
    this.screen = terminalScreen();
    this.files = new Map();
    this.fatalErrors = [];
    this.failureIndex = new Map();
  }
  version() { return 'v2'; }
  onConfigure(config) { this.config = config; }
  onBegin(suite) {
    this.suite = suite;
    this.total = suite.allTests().length;
  }
  onTestEnd(test, result) {
    const project = test.titlePath()[1];
    const file = (project ? '[' + project + '] › ' : '') + relative(process.cwd(), test.location.file);
    const entry = this.files.get(file) ?? {duration:0, workers:new Set(), source:test.location.file};
    entry.duration += result.duration;
    entry.workers.add(result.workerIndex);
    this.files.set(file, entry);
  }
  onError(error) { this.fatalErrors.push(error); }
  onEnd(result) { this.result = result; }

  write(text) { this.screen.stdout.write(text); }
  writeLine(line = '') { this.write(line + '\n'); }
  fit(line, prefix) { return this.screen.ttyWidth ? fit(line, this.screen.ttyWidth, prefix) : line; }
  startingMessage() {
    const {dim} = this.screen.colors, {shard, metadata, workers} = this.config;
    const jobs = metadata?.actualWorkers ?? workers;
    const details = (shard ? ', shard ' + shard.current + ' of ' + shard.total : '') +
      (metadata?.shuffleSeed ? ', shuffle seed ' + metadata.shuffleSeed : '');
    return this.total && '\n' + dim('Running ') + this.total + dim(' test' + (this.total === 1 ? '' : 's') + ' using ') +
      jobs + dim(' worker' + (jobs === 1 ? '' : 's') + details);
  }
  title(test, step) {
    const [, project, , ...titles] = test.titlePath();
    const {file, line, column} = test.location;
    const title = (project ? '[' + project + '] › ' : '') + relative(process.cwd(), file) + ':' + line + ':' + column + ' › ' + titles.join(' › ');
    const tags = this.options.omitTags ? [] : test.tags.filter(tag => !title.includes(tag) && !this.config.tags?.includes(tag));
    return title + stepSuffix(step) + tags.map(tag => ' ' + tag).join('');
  }
  header(test, {indent = '  ', index, failure} = {}) {
    let title = indent + (index ? index + ') ' : '') + this.title(test);
    if (failure) {
      // Name the innermost step which failed in every attempt.
      const paths = new Set(test.results.filter(result => result.errors.length).map(result => {
        let path = '';
        for (let steps = result.steps; ;) {
          const failed = steps.filter(step => step.error);
          if (failed.length !== 1 || failed[0].category !== 'test.step') return path;
          path += ' › ' + failed[0].title;
          steps = failed[0].steps;
        }
      }));
      if (paths.size === 1) title += [...paths][0];
    }
    return separator(this.screen, title);
  }
  failure(test, index) {
    const {screen} = this, {colors} = screen;
    const lines = [];
    const path = file => relative(process.cwd(), file);
    for (const result of this.options.lastResult ? test.results.slice(-1) : test.results) {
      const errors = resultErrors(screen, test, result);
      if (!errors.length) continue;
      if (!lines.length) lines.push(colors.red(this.header(test, {index, failure:true})));
      if (result.retry) lines.push('', colors.gray(separator(screen, '    Retry #' + result.retry)));
      lines.push(...errors.map(error => '\n' + error.message));
      for (const [i, item] of groupAttachments(result.attachments).entries()) {
        if (item.name === 'error-context' && item.path) {
          lines.push('', colors.dim('    Error Context: ' + path(item.path)));
          continue;
        }
        if (item.name.startsWith('_') || !item.path && !item.contentType.startsWith('text/')) continue;
        lines.push('', colors.dim(separator(screen, '    attachment #' + (i + 1) + ': ' + colors.bold(item.name) + ' (' + item.contentType + ')')));
        if (item.actual?.path) {
          for (const [label, kind] of [['Expected: ','expected'], ['Received: ','actual'], ['Previous: ','previous'], ['Diff:     ','diff']])
            if (item[kind]?.path) lines.push(colors.dim('    ' + label + path(item[kind].path)));
        } else if (item.path) {
          const file = path(item.path);
          lines.push(colors.dim('    ' + file));
          if (item.name === 'trace') lines.push(colors.dim('    Usage:'), '',
            colors.dim('        ' + packageCommand() + ' playwright show-trace ' + (/\s/.test(file) ? '"' + file + '"' : file)), '');
        } else if (item.body) {
          const text = item.body.toString();
          for (const line of (text.length > 300 ? text.slice(0, 300) + '...' : text).split('\n')) lines.push(colors.dim('    ' + line));
        }
        lines.push(colors.dim(separator(screen, '   ')));
      }
    }
    return [...lines, ''].join('\n');
  }
  // Retries of a test share its number.
  number(test) {
    if (!this.failureIndex.has(test)) this.failureIndex.set(test, this.failureIndex.size + 1);
    return this.failureIndex.get(test);
  }
  // Failures which waited for a retry that never came.
  neverRetried() { return this.suite?.allTests().filter(test => this.willRetry(test)) ?? []; }
  willRetry(test) { return test.outcome() === 'unexpected' && test.results.length <= test.retries; }
  slowTests() {
    const limit = this.config.reportSlowTests;
    if (!limit) return [];
    // A file served by several workers already runs in parallel.
    return [...this.files].filter(([, entry]) => entry.workers.size === 1 && entry.duration > limit.threshold)
      .map(([file, entry]) => [file, entry.duration, entry.source]).sort((a, b) => b[1] - a[1]).slice(0, limit.max || undefined);
  }
  summary() {
    const {colors} = this.screen;
    const groups = {unexpected:[], interrupted:[], flaky:[]}, counts = {skipped:0, didNotRun:0, expected:0}, print = [];
    for (const test of this.suite.allTests()) {
      const outcome = test.outcome();
      if (outcome === 'expected') ++counts.expected;
      else if (outcome !== 'skipped') groups[outcome].push(test);
      else if (test.results.some(result => result.status === 'interrupted')) {
        groups.interrupted.push(test);
        if (test.results.some(result => result.error)) print.push(test);
      } else ++counts[!test.results.length || test.expectedStatus !== 'skipped' ? 'didNotRun' : 'skipped'];
    }
    const lines = [];
    for (const [name, label, color] of [['unexpected','failed','red'], ['interrupted','interrupted','yellow'], ['flaky','flaky','yellow']]) {
      if (!groups[name].length) continue;
      lines.push(colors[color]('  ' + groups[name].length + ' ' + label));
      for (const test of groups[name]) lines.push(colors[color](this.header(test, {indent:'    '})));
    }
    if (counts.skipped) lines.push(colors.yellow('  ' + counts.skipped + ' skipped'));
    if (counts.didNotRun) lines.push(colors.yellow('  ' + counts.didNotRun + ' did not run'));
    if (counts.expected) lines.push(colors.green('  ' + counts.expected + ' passed') + colors.dim(' (' + duration(this.result.duration) + ')'));
    const errors = this.fatalErrors.length;
    if (errors && counts.expected + groups.unexpected.length + groups.interrupted.length + groups.flaky.length)
      lines.push(colors.red('  ' + (errors === 1 ? '1 error was' : errors + ' errors were') + ' not a part of any test, see above for details'));
    return {text:lines.join('\n'), failures:[...groups.unexpected, ...groups.flaky, ...print]};
  }
  epilogue(full) {
    const {yellow} = this.screen.colors;
    const {text, failures} = this.summary();
    if (full && failures.length) {
      this.writeLine();
      for (const [i, test] of failures.entries()) this.writeLine(this.failure(test, i + 1));
    }
    const slow = this.slowTests();
    for (const [file, ms] of slow) this.writeLine(yellow('  Slow test file: ') + file + yellow(' (' + duration(ms) + ')'));
    if (slow.length) this.writeLine(yellow('  Consider running tests from slow files in parallel. See: https://playwright.dev/docs/test-parallel'));
    if (text) this.writeLine(text);
  }
}

const failed = (test, result) => result.status !== 'skipped' && (result.unexpected || result.status !== test.expectedStatus);
const debug = () => process.env.PW_TEST_DEBUG_REPORTERS;

export class ListReporter extends TerminalReporter {
  constructor(options = {}) {
    super('LIST', options);
    this.printSteps = envFlag('PLAYWRIGHT_LIST_PRINT_STEPS', options.printSteps);
    this.inline = this.options.lastResult = envFlag('PLAYWRIGHT_LIST_PRINT_FAILURES_INLINE', options.printFailuresInline);
    this.row = this.column = 0;
    this.rows = new Map();
    this.indices = new Map();
    this.stepIndices = new Map();
    this.ordinals = new Map();
  }
  onBegin(suite) {
    super.onBegin(suite);
    const message = this.startingMessage();
    if (message) this.write(message + '\n\n');
  }
  index(result) {
    if (!this.indices.has(result)) this.indices.set(result, String(this.indices.size + 1));
    return this.indices.get(result);
  }
  stepIndex(result, step) {
    if (!this.stepIndices.has(step)) {
      const ordinal = (this.ordinals.get(result) ?? 0) + 1;
      this.ordinals.set(result, ordinal);
      this.stepIndices.set(step, this.index(result) + '.' + ordinal);
    }
    return this.stepIndices.get(step);
  }
  prefix(index, mark = '') {
    return '  ' + mark + ' '.repeat(3 - strip(mark).length) +
      this.screen.colors.dim(index.padStart(Math.ceil(Math.log10(this.total + 1))) + ' ');
  }
  retry(result) { return result.retry ? this.screen.colors.yellow(' (retry #' + result.retry + ')') : ''; }
  newline() {
    if (!this.partial) return;
    this.partial = false;
    this.write('\n');
    ++this.row;
    this.column = 0;
  }
  // Follow the cursor across output of the tests to know which row to update.
  track(text) {
    const visible = strip(text);
    if (!visible) return;
    this.partial = !visible.endsWith('\n');
    const width = this.screen.ttyWidth;
    if (!width) return;
    for (const {segment} of graphemes.segment(visible)) {
      if (segment === '\n' || segment === '\r\n') {
        this.column = 0;
        ++this.row;
      } else if (segment === '\r') this.column = 0;
      else if (segment === '\b') this.column = Math.max(0, this.column - 1);
      else if (segment === '\t') this.column = Math.min(width, this.column + 8 - this.column % 8);
      else if (!/[\x00-\x1f\x7f-\x9f]/.test(segment)) {
        const size = cells(segment);
        if (this.column + size > width) {
          this.column = 0;
          ++this.row;
        }
        this.column += size;
      }
    }
  }
  put(entity, text, prefix) {
    const line = prefix + this.fit(text, prefix), row = this.rows.get(entity);
    if (row !== undefined && this.screen.isTTY && this.row - row < this.screen.ttyHeight) {
      const up = this.row - row;
      if (debug()) this.writeLine('#' + row + ' : ' + line);
      else this.write((up ? '\x1b[' + up + 'A' : '') + '\x1b[2K\x1b[0G' + line + (up ? '\x1b[' + up + 'E' : ''));
      return;
    }
    this.newline();
    this.rows.set(entity, this.row);
    this.writeLine((debug() ? '#' + this.row + ' : ' : '') + line);
    ++this.row;
    this.column = 0;
  }
  onTestBegin(test, result) {
    const index = this.index(result);
    if (!this.screen.isTTY) return;
    this.rows.delete(test);
    this.put(test, this.screen.colors.dim(this.title(test)) + this.retry(result), this.prefix(index));
  }
  output(chunk, stream) {
    if (this.config.quiet) return;
    this.track(chunk.toString());
    stream.write(chunk);
  }
  onStdOut(chunk) { this.output(chunk, this.screen.stdout); }
  onStdErr(chunk) { this.output(chunk, this.screen.stderr); }
  current(test, result, step) {
    this.put(test, this.screen.colors.dim(this.title(test, step)) + this.retry(result), this.prefix(this.index(result)));
  }
  onStepBegin(test, result, step) {
    if (step.category !== 'test.step' || !this.screen.isTTY) return;
    if (this.printSteps) this.put(step, test.title + this.screen.colors.dim(stepSuffix(step)), this.prefix(this.stepIndex(result, step)));
    else this.current(test, result, step);
  }
  onStepEnd(test, result, step) {
    if (step.category !== 'test.step') return;
    const {colors, isTTY} = this.screen;
    if (!this.printSteps) {
      if (isTTY) this.current(test, result, step.parent);
      return;
    }
    const title = isTTY ? test.title + colors.dim(stepSuffix(step)) : this.title(test, step);
    this.put(step, (step.error ? colors.red(title) : title) + colors.dim(' (' + duration(step.duration) + ')'),
      this.prefix(this.stepIndex(result, step)));
  }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    const {colors} = this.screen, title = this.title(test), index = this.index(result);
    // Older Windows consoles cannot show the marks.
    const plain = process.platform === 'win32' && process.env.TERM_PROGRAM !== 'vscode' && !process.env.WT_SESSION;
    if (result.status === 'skipped')
      this.put(test, colors.cyan(title) + this.retry(result), this.prefix(index, colors.green('-')));
    else {
      const color = failed(test, result) ? colors.red : colors.green;
      const mark = result.status === 'passed' ? plain ? 'ok' : '✓' : plain ? 'x' : '✘';
      this.put(test, (failed(test, result) ? colors.red(title) : title) + this.retry(result) +
        colors.dim(' (' + duration(result.duration) + ')'), this.prefix(index, color(mark)));
    }
    if (!this.inline || !failed(test, result)) return;
    this.newline();
    const message = '\n' + this.failure(test, this.number(test)) + '\n';
    this.track(message);
    this.write(message);
  }
  onError(error) {
    super.onError(error);
    this.newline();
    const message = formatError(this.screen, error).message + '\n';
    this.track(message);
    this.write(message);
  }
  onEnd(result) {
    super.onEnd(result);
    this.write('\n');
    this.epilogue(!this.inline);
  }
}

export class LineReporter extends TerminalReporter {
  constructor(options) {
    super('LINE', options);
    this.count = this.failures = 0;
  }
  erase(stream = this.screen.stdout) { if (!debug()) stream.write('\x1b[1A\x1b[2K'); }
  onBegin(suite) {
    super.onBegin(suite);
    const message = this.startingMessage();
    if (message) this.write(message + '\n\n');
    this.begun = true;
  }
  output(chunk, stream, test) {
    if (this.config.quiet) return;
    this.erase(stream);
    if (test && this.last !== test) {
      stream.write(this.fit(this.screen.colors.dim(this.title(test))) + '\n');
      this.last = test;
    }
    stream.write(chunk);
    if (!chunk.toString().endsWith('\n')) this.writeLine();
    this.writeLine();
  }
  onStdOut(chunk, test) { this.output(chunk, this.screen.stdout, test); }
  onStdErr(chunk, test) { this.output(chunk, this.screen.stderr, test); }
  update(test, result, step) {
    const prefix = '[' + this.count + '/' + this.total + ']' + (result.retry ? ' (retries)' : '') + ' ';
    const title = this.title(test, step) + (result.retry ? this.screen.colors.yellow(' (retry #' + result.retry + ')') : '');
    this.erase();
    this.writeLine(prefix + (debug() ? title : this.fit(title, prefix)));
  }
  onTestBegin(test, result) {
    ++this.count;
    this.update(test, result);
  }
  onStepBegin(test, result, step) { if (this.screen.isTTY && step.category === 'test.step') this.update(test, result, step); }
  onStepEnd(test, result, step) { if (this.screen.isTTY && step.category === 'test.step') this.update(test, result, step.parent); }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    if (this.willRetry(test) || !['flaky','unexpected'].includes(test.outcome()) && result.status !== 'interrupted') return;
    this.erase();
    this.write(this.failure(test, ++this.failures) + '\n\n');
  }
  onError(error) {
    super.onError(error);
    if (this.begun) this.erase();
    this.write(formatError(this.screen, error).message + '\n\n');
  }
  onEnd(result) {
    if (this.begun) this.erase();
    super.onEnd(result);
    for (const test of this.neverRetried()) this.write(this.failure(test, ++this.failures) + '\n\n');
    this.epilogue(false);
  }
}

export class DotReporter extends TerminalReporter {
  constructor(options) {
    super('DOT', options);
    this.count = 0;
  }
  onBegin(suite) {
    super.onBegin(suite);
    this.writeLine(this.startingMessage() || '');
  }
  onStdOut(chunk) { if (!this.config.quiet) this.write(chunk); }
  onStdErr(chunk) { if (!this.config.quiet) this.screen.stderr.write(chunk); }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    const {colors} = this.screen;
    if (this.count === 80) {
      this.writeLine();
      this.count = 0;
    }
    ++this.count;
    this.write(result.status === 'skipped' ? colors.yellow('°') : this.willRetry(test) ? colors.gray('×') :
      {expected:colors.green('·'), flaky:colors.yellow('±')}[test.outcome()] ?? colors.red(result.status === 'timedOut' ? 'T' : 'F'));
  }
  onError(error) {
    super.onError(error);
    this.writeLine('\n' + formatError(this.screen, error).message);
    this.count = 0;
  }
  onEnd(result) {
    super.onEnd(result);
    this.writeLine();
    this.epilogue(true);
  }
}

export class FailuresReporter extends TerminalReporter {
  constructor(options) { super('FAILURES', {...options, lastResult:true}); }
  newline() {
    if (this.partial) this.writeLine();
    this.partial = false;
  }
  output(chunk, stream) {
    if (this.config.quiet) return;
    stream.write(chunk);
    if (chunk.length) this.partial = !chunk.toString().endsWith('\n');
  }
  onStdOut(chunk) { this.output(chunk, this.screen.stdout); }
  onStdErr(chunk) { this.output(chunk, this.screen.stderr); }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    if (failed(test, result)) {
      const message = this.failure(test, this.number(test));
      if (!message.trim()) return;
      this.newline();
      this.writeLine(message);
    } else if (result.retry && result.status === 'passed') {
      const {green} = this.screen.colors;
      this.newline();
      this.writeLine(green(this.header(test, {index:this.failureIndex.get(test)})));
      this.writeLine(green('    Passed on retry #' + result.retry + ' (' + duration(result.duration) + ').') + '\n');
    }
  }
  onError(error) {
    super.onError(error);
    this.newline();
    this.writeLine(formatError(this.screen, error).message);
  }
  onEnd(result) {
    super.onEnd(result);
    this.newline();
    this.epilogue(false);
  }
}

const escapeData = text => String(text).replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
const escapeProperty = text => escapeData(text).replaceAll(':','%3A').replaceAll(',','%2C');
const workspacePath = file => relative(process.env.GITHUB_WORKSPACE ?? '', file);

export class GitHubReporter extends TerminalReporter {
  constructor(options) {
    super('GITHUB', options);
    this.screen.colors = noColors;
    this.count = 0;
  }
  printsToStdio() { return false; }
  log(type, message, options = {}) {
    process.stdout.write(strip('::' + type + ' ' + Object.entries(options).map(([key, value]) => key + '=' + escapeProperty(value)).join(',') +
      '::' + escapeData(message) + '\n'));
  }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    if (this.willRetry(test)) return;
    const interrupted = test.results.some(item => item.status === 'interrupted') && test.results.some(item => item.error);
    if (!['unexpected','flaky'].includes(test.outcome()) && !interrupted) return;
    this.annotate(test);
  }
  annotate(test) {
    ++this.count;
    process.stdout.write('\n');
    for (const item of test.results) for (const {message, location} of resultErrors(this.screen, test, item)) {
      const retry = item.retry ? ['', separator(this.screen, '    Retry #' + item.retry)] : [];
      this.log('error', [this.header(test, {index:this.count, failure:true}), ...retry, message].join('\n'),
        {file:workspacePath(location?.file ?? test.location.file), title:this.title(test),
          ...(location && {line:location.line, col:location.column})});
    }
  }
  onError(error) { this.log('error', formatError(this.screen, error).message); }
  onEnd(result) {
    super.onEnd(result);
    for (const test of this.neverRetried()) this.annotate(test);
    for (const [name, ms, source] of this.slowTests()) {
      this.log('warning', name + ' took ' + duration(ms), {title:'Slow Test', file:workspacePath(source)});
    }
    this.log('notice', this.summary().text, {title:'🎭 Playwright Run Summary'});
  }
}

export class ListingReporter {
  constructor() { this.screen = terminalScreen(); }
  version() { return 'v2'; }
  onConfigure(config) { this.config = config; }
  onBegin(suite) {
    const tests = suite.allTests();
    const lines = tests.map(test => {
      const [, project, , ...titles] = test.titlePath();
      const {file, line, column} = test.location;
      return '  ' + (project ? '[' + project + '] › ' : '') + relative(this.config.rootDir, file) + ':' + line + ':' + column + ' › ' + titles.join(' › ');
    });
    const files = new Set(tests.map(test => test.location.file)).size;
    this.screen.stdout.write(['Listing tests:', ...lines,
      'Total: ' + tests.length + (tests.length === 1 ? ' test' : ' tests') + ' in ' + files + (files === 1 ? ' file' : ' files'), ''].join('\n'));
  }
  onError(error) { this.screen.stderr.write('\n' + formatError(this.screen, error).message + '\n'); }
}
