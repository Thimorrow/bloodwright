import { existsSync, watch } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { affected } from './reference-only-changed.mjs';

const SEPARATOR = '\n' + '─'.repeat(72);

/**
 * Parse a raw stdin chunk into normalized key events.
 * Treats CRLF (`\r\n`) as a single `return` event so piped test harnesses
 * that write `\r\n` do not trigger two consecutive runs.
 */
export function parseWatchKeys(chunk) {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  const keys = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      keys.push({ name: 'return', text: '\r' });
    } else if (ch === '\n') {
      keys.push({ name: 'return', text: '\n' });
    } else if (ch === '\x03') {
      keys.push({ name: 'interrupt', ctrl: true, text: ch });
    } else if (ch === '\x1B') {
      if (text[i + 1] === '[' && text[i + 2] === 'A') {
        i += 2;
        keys.push({ name: 'up', text: '\x1B[A' });
      } else if (text[i + 1] === '[' && text[i + 2] === 'B') {
        i += 2;
        keys.push({ name: 'down', text: '\x1B[B' });
      } else if (text[i + 1] === '[' && text[i + 2] === 'C') {
        i += 2;
        keys.push({ name: 'right', text: '\x1B[C' });
      } else if (text[i + 1] === '[' && text[i + 2] === 'D') {
        i += 2;
        keys.push({ name: 'left', text: '\x1B[D' });
      } else {
        keys.push({ name: 'escape', text: ch });
      }
    } else if (ch === '\x7f' || ch === '\b') {
      keys.push({ name: 'backspace', text: ch });
    } else if (ch === ' ') {
      keys.push({ name: 'space', text: ch });
    } else {
      keys.push({ name: ch.toLowerCase(), text: ch });
    }
  }
  return keys;
}

/**
 * Determine which test files are affected by a set of changed file paths,
 * following static relative imports (including ESM `.js` -> `.ts` resolution).
 */
export function findAffectedTestFiles(changedFiles, testFiles, rootDir) {
  if (!changedFiles.size) return [];
  const resolvedRoot = resolve(rootDir);
  const changed = new Set([...changedFiles].map(file => resolve(file)));
  const hits = [];
  for (const testFile of testFiles) {
    const abs = resolve(testFile);
    try {
      if (affected(abs, changed, resolvedRoot)) hits.push(abs);
    } catch {
      if (changed.has(abs)) hits.push(abs);
    }
  }
  return hits;
}

/**
 * Extract failed test metadata from an inline/runner result object.
 */
export function collectFailedTests(result) {
  const files = new Set();
  const testIds = new Set();
  const report = result?.report;
  if (!report?.suites) return { files: [], testIds: [] };
  function visit(suite) {
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        const failed = test.status === 'unexpected' ||
          (test.results?.length > 0 && !['expected', 'skipped'].includes(test.status));
        if (!failed) continue;
        if (spec.file) files.add(spec.file);
        if (test.id) testIds.add(test.id);
      }
    }
    for (const child of suite.suites ?? []) visit(child);
  }
  for (const suite of report.suites) visit(suite);
  return { files: [...files], testIds: [...testIds] };
}

/**
 * Parse initial CLI/watch filter options from params and additionalArgs.
 */
export function initialWatchOptions(params = {}, additionalArgs = []) {
  const projects = params.project ? [params.project].flat() : [];
  const files = [];
  let grep = params.grep;
  for (let i = 0; i < additionalArgs.length; i++) {
    const arg = additionalArgs[i];
    if (arg === '--') break;
    if (arg.startsWith('--project=')) projects.push(arg.slice('--project='.length));
    else if (arg === '--project' && i + 1 < additionalArgs.length) projects.push(additionalArgs[++i]);
    else if (arg.startsWith('--grep=')) grep = arg.slice('--grep='.length);
    else if ((arg === '-g' || arg === '--grep') && i + 1 < additionalArgs.length) grep = additionalArgs[++i];
    else if (!arg.startsWith('-')) files.push(arg);
  }
  return {
    projects: projects.length ? [...new Set(projects)] : undefined,
    files: files.length ? files : undefined,
    grep: grep || undefined,
  };
}

export function formatConfiguration(options, seq, title) {
  const tokens = ['npx playwright test'];
  if (options.projects?.length)
    tokens.push(...options.projects.map(p => `--project ${p}`));
  if (options.grep)
    tokens.push(`--grep ${options.grep}`);
  if (options.files?.length)
    tokens.push(...options.files);
  if (title)
    tokens.push(`(${title})`);
  tokens.push(`#${seq}`);
  return '\x1Bc' + SEPARATOR + '\n' + tokens.join(' ') + '\n';
}

export function formatHelp() {
  return `${SEPARATOR}
Run tests
  enter    run tests
  a        run all tests
  f        run failed tests
  r        repeat last run
  q        quit

Change settings
  c        set project
  p        set file filter
  t / g    set title filter
  b        toggle buffer mode
`;
}

export function formatPrompt() {
  return `${SEPARATOR}\nWaiting for file changes. Press enter to run tests, q to quit or h for more options.\n`;
}

export function formatBufferPrompt(dirtyFiles, rootDir) {
  if (!dirtyFiles.size)
    return '\x1Bc' + SEPARATOR + '\nWaiting for file changes. Press q to quit or h for more options.\n\n';
  const count = dirtyFiles.size;
  const lines = [
    '\x1Bc' + SEPARATOR,
    `${count} test ${count === 1 ? 'file' : 'files'} changed:`,
    '',
    ...[...dirtyFiles].map(file => ` · ${relative(rootDir, file)}`),
    '',
    'Press enter to run, q to quit or h for more options.',
    '',
  ];
  return lines.join('\n') + '\n';
}

function stripHtmlReportHint(text) {
  if (!text) return '';
  return text.replace(/\n?To open last HTML report run:[\s\S]*$/m, '');
}

function shouldIgnorePath(relPath) {
  if (!relPath) return true;
  const parts = relPath.split(sep);
  return parts.some(part =>
    part === '.git' ||
    part === 'node_modules' ||
    part === 'test-results' ||
    part === 'playwright-report' ||
    part === 'blob-report' ||
    part.startsWith('.blob-')
  );
}

/**
 * Interactive watch mode loop.
 *
 * Accepts injectable callbacks so both `reference-inline.mjs` and standalone
 * unit tests can drive the loop without duplicating watcher or prompt logic.
 */
export async function runWatchLoop({
  cwd = process.cwd(),
  rootDir = cwd,
  initialOptions = {},
  projectNames = [],
  listTestFiles,
  runTests,
  runGlobalSetup,
  runGlobalTeardown,
  stdin = process.stdin,
  stdout = process.stdout,
  watchDirs,
  debounceMs = 60,
  watcherFactory = watch,
}) {
  const options = {
    projects: initialOptions.projects?.length ? [...initialOptions.projects] : undefined,
    files: initialOptions.files?.length ? [...initialOptions.files] : undefined,
    grep: initialOptions.grep || undefined,
  };
  const resolvedRoot = resolve(rootDir);
  const dirsToWatch = (watchDirs?.length ? watchDirs : [resolvedRoot]).map(d => resolve(d));
  const write = text => {
    if (text) stdout.write(text);
  };

  let bufferMode = false;
  let seq = 1;
  let exitStatus = 'passed';
  let activeRunAbort = null;
  let activeMode = 'idle'; // 'idle' | 'running' | 'prompt-text' | 'prompt-projects'
  let textPrompt = null;
  let projectPrompt = null;
  let lastRun = { type: 'regular', files: undefined, testIds: undefined };
  let lastFailed = { files: [], testIds: [] };
  let closed = false;
  let running = false;
  let pendingChangeFlush = null;
  let debounceTimer = null;

  const dirtyTestFiles = new Set();
  const pendingChangedFiles = new Set();
  const keyQueue = [];
  const waiters = [];
  const watchers = [];

  function notify() {
    while (waiters.length) waiters.shift()();
  }

  function waitEvent() {
    return new Promise(done => waiters.push(done));
  }

  function enqueueChangedFile(fullPath) {
    if (closed) return;
    const abs = resolve(fullPath);
    const rel = relative(resolvedRoot, abs);
    if (shouldIgnorePath(rel)) return;
    pendingChangedFiles.add(abs);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (running || activeMode !== 'idle') {
        pendingChangeFlush = true;
        return;
      }
      notify();
    }, debounceMs);
  }

  function onData(chunk) {
    const keys = parseWatchKeys(chunk);
    for (const key of keys) {
      if (activeMode === 'running') {
        if (key.name === 'escape' || key.name === 'interrupt')
          activeRunAbort?.abort(Error('SIGINT'));
        continue;
      }
      if (activeMode === 'prompt-text' && textPrompt) {
        handleTextPromptKey(key);
        continue;
      }
      if (activeMode === 'prompt-projects' && projectPrompt) {
        handleProjectPromptKey(key);
        continue;
      }
      keyQueue.push(key);
      notify();
    }
  }

  function handleTextPromptKey(key) {
    if (key.name === 'escape' || key.name === 'interrupt') {
      const done = textPrompt.resolve;
      textPrompt = null;
      activeMode = 'idle';
      done(null);
      return;
    }
    if (key.name === 'return') {
      const value = textPrompt.value;
      const done = textPrompt.resolve;
      textPrompt = null;
      activeMode = 'idle';
      write('\n');
      done(value);
      return;
    }
    if (key.name === 'backspace') {
      textPrompt.value = textPrompt.value.slice(0, -1);
      return;
    }
    if (key.text && key.text.length === 1 && key.text >= ' ') {
      textPrompt.value += key.text;
    }
  }

  function handleProjectPromptKey(key) {
    const { choices, selected } = projectPrompt;
    if (key.name === 'escape' || key.name === 'interrupt') {
      const done = projectPrompt.resolve;
      projectPrompt = null;
      activeMode = 'idle';
      done(null);
      return;
    }
    if (key.name === 'up' || key.name === 'k') {
      if (choices.length) projectPrompt.cursor = (projectPrompt.cursor - 1 + choices.length) % choices.length;
      return;
    }
    if (key.name === 'down' || key.name === 'j') {
      if (choices.length) projectPrompt.cursor = (projectPrompt.cursor + 1) % choices.length;
      return;
    }
    if (key.name === 'space') {
      const item = choices[projectPrompt.cursor];
      if (item !== undefined) {
        if (selected.has(item)) selected.delete(item);
        else selected.add(item);
      }
      return;
    }
    if (key.name === 'return') {
      const picked = choices.filter(name => selected.has(name));
      const done = projectPrompt.resolve;
      projectPrompt = null;
      activeMode = 'idle';
      write('\n');
      done(picked);
    }
  }

  function promptText(message) {
    write(`? ${message} `);
    activeMode = 'prompt-text';
    return new Promise(done => {
      textPrompt = { value: '', resolve: done };
    });
  }

  function promptProjects(choices) {
    const lines = ['? Select projects'];
    for (const name of choices) lines.push(`  ◯ ${name}`);
    write(lines.join('\n') + '\n');
    activeMode = 'prompt-projects';
    return new Promise(done => {
      projectPrompt = { choices: [...choices], cursor: 0, selected: new Set(), resolve: done };
    });
  }

  async function resolveDirtyFromPending() {
    if (!pendingChangedFiles.size) return [];
    const batch = new Set(pendingChangedFiles);
    pendingChangedFiles.clear();
    const candidates = await listTestFiles({ ...options });
    const affectedFiles = findAffectedTestFiles(batch, candidates, resolvedRoot);
    for (const file of affectedFiles) dirtyTestFiles.add(file);
    return affectedFiles;
  }

  async function executeRun(runOptions, { title, targetFiles, testIds, recordFailed = true } = {}) {
    write(formatConfiguration(runOptions, seq++, title));
    running = true;
    activeMode = 'running';
    activeRunAbort = new AbortController();
    let result;
    try {
      result = await runTests({
        projects: runOptions.projects,
        files: runOptions.files,
        grep: runOptions.grep,
        targetFiles,
        testIds,
        signal: activeRunAbort.signal,
        cwd,
      });
    } catch (error) {
      if (activeRunAbort.signal.aborted) {
        write('\n1 interrupted\n');
        result = { exitCode: 130, interrupted: 1 };
      } else {
        write('\n' + String(error?.message ?? error) + '\n');
        result = { exitCode: 1 };
      }
    } finally {
      activeRunAbort = null;
      running = false;
      activeMode = 'idle';
    }
    if (result?.rawOutput && !result.streamed)
      write(stripHtmlReportHint(result.rawOutput));
    if (result?.interrupted && !result.streamed && !/interrupted/.test(result.rawOutput ?? ''))
      write('\n1 interrupted\n');
    if (recordFailed && !result?.interrupted) {
      const failed = collectFailedTests(result);
      if (failed.files.length || failed.testIds.length || result?.exitCode === 0)
        lastFailed = failed;
    }
    return result;
  }

  function printIdlePrompt() {
    write(bufferMode ? formatBufferPrompt(dirtyTestFiles, resolvedRoot) : formatPrompt());
  }

  function startWatchers() {
    for (const dir of dirsToWatch) {
      if (!existsSync(dir)) continue;
      try {
        const watcher = watcherFactory(dir, { recursive: true }, (_eventType, filename) => {
          if (!filename) return;
          enqueueChangedFile(resolve(dir, filename.toString()));
        });
        watcher?.on?.('error', () => {});
        watchers.push(watcher);
      } catch {
        // Ignore directories that cannot be watched on this platform.
      }
    }
  }

  function stopWatchers() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    for (const watcher of watchers) {
      try { watcher.close?.(); } catch {}
    }
    watchers.length = 0;
  }

  const wasRaw = Boolean(stdin?.isTTY && stdin?.isRaw);
  stdin?.on?.('data', onData);
  stdin?.resume?.();
  if (stdin?.isTTY && typeof stdin.setRawMode === 'function') {
    try { stdin.setRawMode(true); } catch {}
  }

  try {
    if (runGlobalSetup) await runGlobalSetup();
    startWatchers();

    let needPrompt = true;
    while (!closed) {
      if (needPrompt) {
        printIdlePrompt();
        needPrompt = false;
      }

      if (!keyQueue.length && !pendingChangedFiles.size && !pendingChangeFlush)
        await waitEvent();

      if (keyQueue.length) {
        const key = keyQueue.shift();
        if (key.name === 'q') {
          break;
        }
        if (key.name === 'escape' || key.name === 'interrupt') {
          exitStatus = 'interrupted';
          break;
        }
        if (key.name === 'h') {
          write(formatHelp());
          continue;
        }
        if (key.name === 'b') {
          bufferMode = !bufferMode;
          needPrompt = true;
          continue;
        }
        if (key.name === 'return' || key.name === 'a') {
          if (bufferMode && key.name === 'return' && dirtyTestFiles.size) {
            const targetFiles = [...dirtyTestFiles];
            dirtyTestFiles.clear();
            await executeRun(options, { targetFiles, title: 'files changed' });
            lastRun = { type: 'changed', files: targetFiles, testIds: undefined };
            needPrompt = true;
            continue;
          }
          await executeRun(options);
          lastRun = { type: 'regular', files: undefined, testIds: undefined };
          needPrompt = true;
          continue;
        }
        if (key.name === 'r') {
          if (lastRun.type === 'changed') {
            await executeRun(options, { title: 're-running tests', targetFiles: lastRun.files, testIds: lastRun.testIds });
          } else if (lastRun.type === 'failed') {
            await executeRun({}, { title: 're-running tests', targetFiles: lastRun.files, testIds: lastRun.testIds });
          } else {
            await executeRun(options, { title: 're-running tests' });
          }
          needPrompt = true;
          continue;
        }
        if (key.name === 'f') {
          await executeRun({}, {
            title: 'running failed tests',
            targetFiles: lastFailed.files,
            testIds: lastFailed.testIds,
            recordFailed: true,
          });
          lastRun = { type: 'failed', files: lastFailed.files, testIds: lastFailed.testIds };
          needPrompt = true;
          continue;
        }
        if (key.name === 'p') {
          const pattern = await promptText('Input filename pattern (regex)');
          if (pattern === null) {
            needPrompt = true;
            continue;
          }
          options.files = pattern.trim() ? pattern.trim().split(/\s+/) : undefined;
          await executeRun(options);
          lastRun = { type: 'regular', files: undefined, testIds: undefined };
          needPrompt = true;
          continue;
        }
        if (key.name === 't' || key.name === 'g') {
          const pattern = await promptText('Input test name pattern (regex)');
          if (pattern === null) {
            needPrompt = true;
            continue;
          }
          options.grep = pattern.trim() ? pattern.trim() : undefined;
          await executeRun(options);
          lastRun = { type: 'regular', files: undefined, testIds: undefined };
          needPrompt = true;
          continue;
        }
        if (key.name === 'c') {
          const picked = await promptProjects(projectNames);
          if (picked === null) {
            needPrompt = true;
            continue;
          }
          options.projects = picked.length ? picked : undefined;
          await executeRun(options);
          lastRun = { type: 'regular', files: undefined, testIds: undefined };
          needPrompt = true;
          continue;
        }
        continue;
      }

      if (pendingChangedFiles.size || pendingChangeFlush) {
        pendingChangeFlush = false;
        const affectedFiles = await resolveDirtyFromPending();
        if (!affectedFiles.length) continue;
        if (bufferMode) {
          needPrompt = true;
          continue;
        }
        const targetFiles = [...dirtyTestFiles];
        dirtyTestFiles.clear();
        await executeRun(options, { targetFiles, title: 'files changed' });
        lastRun = { type: 'changed', files: targetFiles, testIds: undefined };
        needPrompt = true;
      }
    }
  } finally {
    closed = true;
    stopWatchers();
    stdin?.off?.('data', onData);
    if (stdin?.isTTY && typeof stdin.setRawMode === 'function') {
      try { stdin.setRawMode(wasRaw); } catch {}
    }
    if (runGlobalTeardown) await runGlobalTeardown();
  }

  return { exitCode: exitStatus === 'interrupted' ? 130 : 0, status: exitStatus };
}
