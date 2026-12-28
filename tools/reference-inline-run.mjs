// Adapt project metadata to the native scheduler. No callbacks are run here.
import { observeWorkers } from './reference-worker.mjs';
import { interruptRunner } from '../client/project-server.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testGroups } from './reference-inline-groups.mjs';
import { browserEnvironment, toolPath } from './reference-browsers.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const hash = text => createHash('sha1').update(text).digest('hex');

export function normalizedRetries(value) {
  const rules = Array.isArray(value) ? value : [{count:value}];
  return rules.map(({count, condition}) => {
    if (!Number.isInteger(count) || count < 0 || count > 10) throw Error('Invalid retry count');
    if (condition && typeof condition.source !== 'string') throw Error('Expected a retry condition RegExp');
    return condition ? {count, condition:{source:condition.source, flags:condition.flags}} : {count};
  });
}

export function retriesFor(rules, errors) {
  let limit = 0;
  for (const {count, condition} of rules) {
    if (!condition || errors.some(error => new RegExp(condition.source, condition.flags).test(error?.message ?? String(error))))
      limit = Math.max(limit, count);
  }
  return limit;
}

export function workerPoolKey(pool) {
  // Independent processes assign different IDs. Use declaration locations
  // and actual worker options to compare the catalog with the loaded module.
  const registrations = [...pool._registrations.values()].filter(r => r.scope === 'worker' && !r.external);
  return hash(JSON.stringify(registrations.map(r => [r.name, r.location, r.fn?.toString(), r.value])));
}

export function shuffleSeed(value) {
  if (value === undefined || value === false) return;
  if (value === true) return String(randomInt(1, 0x7fffffff));
  return String(value);
}

function shuffleKey(seed, {project, specs}) {
  const spec = specs[0];
  const suffix = project.repeatEachIndex ? ' (repeat:' + project.repeatEachIndex + ')' : '';
  const key = '[project=' + project.id + ']' + spec.file + '\x1e' + spec.parts.join('\x1e') + suffix;
  const id = hash(spec.file).slice(0, 20) + '-' + hash(key).slice(0, 20);
  return hash(seed + '\x1e' + id);
}

const MISSING_TEST_ERROR = 'Test not found in the worker process. Make sure test title does not change.';
const normalizeChangedError = text => typeof text === 'string' && text.includes('Test changed since discovery: ') ?
  'Error: ' + MISSING_TEST_ERROR : text;

function workerPids(child) {
  if (!child.pid || child.exitCode !== null) return [];
  try {
    const table = spawnSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid='], {encoding:'utf8', timeout:2000});
    if (table.status !== 0) return [];
    const pids = [];
    for (const row of table.stdout.trim().split('\n')) {
      const [pid, parent, group] = row.trim().split(/\s+/).map(Number);
      if (parent === child.pid && group === pid) pids.push(pid);
    }
    return pids;
  } catch { return []; }
}

const alive = pid => {
  try { process.kill(pid, 0); return true; }
  catch { return false; }
};

// Keep the event loop free for loopback fixtures, and terminate only our
// own children if a generated project outlives the fixture command limit.
function runNative(runtime, plan, deadline, signal, workerPreload) {
  if (signal?.aborted && signal.reason?.message === 'SIGINT') return Promise.resolve({interrupted:true});
  signal?.throwIfAborted();
  const path = join(runtime, 'groups.json');
  writeFileSync(path, JSON.stringify(plan));
  return new Promise((resolve, reject) => {
    const env = {
      PATH: toolPath, HOME: runtime, TMPDIR: runtime, NODE_NO_WARNINGS: '1',
      BLOOD_SUITE_PLAN: path, BLOOD_DRIVER: join(root, 'form-test'),
    };
    if (process.platform === 'win32') Object.assign(env, {
      SystemRoot:process.env.SystemRoot, TEMP:runtime, TMP:runtime,
      BLOOD_WINDOWS_HOST:join(root, 'client/windows-host.mjs'),
    });
    if (workerPreload) env.NODE_OPTIONS = '--require ' + JSON.stringify(workerPreload);
    Object.assign(env, browserEnvironment());
    const child = spawn(join(root, 'runner/runner'), ['--json', '--reuse-browser'], {
      env, cwd:runtime, detached:process.platform !== 'win32', stdio:['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '', failure, interrupted = false, interruptPoll, interruptKillTimer;
    function stop(message) {
      if (failure) return;
      failure = Error(message);
      if (child.pid && child.exitCode === null) {
        try {
          if (process.platform !== 'win32') interruptRunner(child);
          else child.kill();
        } catch (error) { if (error.code !== 'ESRCH') failure = error; }
      }
    }
    const finishInterrupt = () => {
      clearInterval(interruptPoll);
      clearTimeout(interruptKillTimer);
      if (child.pid && child.exitCode === null) {
        try {
          if (process.platform !== 'win32') interruptRunner(child);
          else child.kill();
        } catch {}
      }
    };
    const abort = () => {
      if (signal.reason?.message === 'SIGINT') {
        if (interrupted) return;
        interrupted = true;
        if (process.platform !== 'win32') {
          // Freeze the native scheduler FIRST so no replacement worker can start
          // for skipped tests while active workers run their SIGINT teardown.
          try { child.kill('SIGSTOP'); } catch {}
          const pids = workerPids(child);
          for (const pid of pids) { try { process.kill(pid, 'SIGINT'); } catch {} }
          if (!pids.length) return finishInterrupt();
          interruptPoll = setInterval(() => {
            if (!pids.some(alive)) finishInterrupt();
          }, 25);
          interruptKillTimer = setTimeout(finishInterrupt, 1500);
        } else {
          child.kill('SIGINT');
          interruptKillTimer = setTimeout(finishInterrupt, 1500);
        }
        return;
      }
      stop('Interactive fixture disposed');
    };
    signal?.addEventListener('abort', abort, {once:true});
    const remaining = deadline - performance.now();
    const timer = setTimeout(() => stop('Inline test group deadline exceeded'), 20000);
    let expired = false;
    const globalTimer = Number.isFinite(remaining) && setTimeout(() => {
      if (failure || interrupted || child.exitCode !== null) return;
      expired = true;
      stop('Global timeout');
    }, Math.max(1, remaining));
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout += chunk;
      if (stdout.length > 8 << 20) stop('Inline report too large');
    });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (stderr.length < 65536) stderr += chunk; });
    child.on('error', error => { failure = error; });
    child.on('close', code => {
      clearTimeout(timer);
      clearTimeout(globalTimer);
      clearInterval(interruptPoll);
      clearTimeout(interruptKillTimer);
      signal?.removeEventListener('abort', abort);
      if (interrupted) return resolve({interrupted:true});
      if (expired) return resolve(null);
      if (failure) return reject(failure);
      if (code !== 0 && code !== 1) return reject(Error(stderr || 'Native runner terminated abnormally'));
      try {
        const report = JSON.parse(stdout);
        if (Boolean(code) !== Boolean(report.failed || report.worker_errors)) throw Error('Inconsistent native runner status');
        resolve(report);
      } catch (error) { reject(error); }
    });
  });
}

function collectEvents(events) {
  const byKey = new Map(), streams = [], environments = [];
  for (const line of readFileSync(events, 'utf8').split('\n')) {
    if (!line) continue;
    const event = JSON.parse(line);
    if (event.changes) environments.push({id:event.project, changes:event.changes});
    if (event.stream) streams.push(event);
    else byKey.set(event.key, event);
  }
  return {byKey, streams, environments};
}

// A global timeout or SIGINT stops the owned process group before it can
// flush a final native report. Keep only callbacks attested by its journal.
function interruptedPhase(groups, events, workers, next_worker, {interrupted = false} = {}) {
  const {byKey, streams, environments} = collectEvents(events);
  const entries = [];
  for (const {project, specs} of groups) {
    for (const item of specs) {
      const attempts = [];
      for (let retry = 0; retry <= 10; ++retry) {
        const record = byKey.get(JSON.stringify([project.index, item.path, item.title, retry]));
        if (!record) continue;
        const status = interrupted && record.status === 'interrupted' ? 'interrupted' :
          record.finished ? record.status : 'interrupted';
        const details = record.details?.length ? record.details :
          status === 'interrupted' ? [{message:'Test was interrupted.'}] : undefined;
        attempts.push({...record, retry, status, details,
          error:details?.[0]?.message ?? (status === 'interrupted' ? 'Test was interrupted.' : undefined)});
      }
      const last = attempts.at(-1);
      const outcome = !last ? 'didNotRun' : last.status === 'interrupted' ? 'interrupted' :
        last.status === 'skipped' ? 'skipped' : !last.ok ? 'unexpected' :
          attempts.some(a => !a.ok) ? 'flaky' : 'expected';
      entries.push({item, project, attempts, outcome});
    }
  }
  return {expired:!interrupted, interrupted, entries, workers, next_worker, streams, environments};
}

export async function executePhase(runtime, phase, settings) {
  const {workers, firstWorker, limit, strategy, seed, events} = settings;
  const projects = [], groups = [], outputs = [];
  for (const {project, runs} of phase) {
    for (const [repeatEachIndex, specs] of runs.entries()) {
      if (!specs.length) continue;
      const index = projects.length;
      const selected = Object.groupBy(specs, spec => spec.path);
      for (const path of Object.keys(selected)) selected[path] = selected[path].map(spec => spec.title);
      const planned = Object.fromEntries(Object.entries(Object.groupBy(specs, spec => spec.path)).map(([file, entries]) =>
        [file, Object.fromEntries(entries.filter(s => s.planned).map(s => [s.title, s.planned]))]));
      const entry = {...project, index, repeatEachIndex, selected, planned, events, workers};
      const manifest = join(runtime, 'worker-' + index + '.json');
      writeFileSync(manifest, JSON.stringify(entry));
      outputs.push(project.outputDir);
      projects.push({manifest, limit:project.workers ?? workers});
      for (const batch of testGroups(specs, workers)) groups.push({project:entry, specs:batch});
    }
  }
  if (seed !== undefined) {
    for (const group of groups) group.key = shuffleKey(seed, group);
    groups.sort((a, b) => a.key.localeCompare(b.key));
  }
  const plan = {
    lifecycle:true, stop_ms:settings.stopMs, workers, first_worker:firstWorker, max_failures:limit, strategy, projects,
    groups: groups.map(({project, specs}) => ({
      project:project.index, path:specs[0].path, pool:specs[0].workerPool,
      locks:[...new Set(specs.flatMap(spec => spec.locks))],
      tests:specs.map(spec => ({
        title:spec.title, serial:spec.serial ?? 0, scopes:spec.scopes, skip:spec.expectedStatus === 'skipped',
        timeout:spec.timeout, retries:retriesFor(spec.retries, []),
        crash_retries:retriesFor(spec.retries, ['worker process exited unexpectedly']),
      })),
    })),
  };
  if (!groups.length) return {workers:0, next_worker:firstWorker, entries:[], streams:[]};
  const finish = observeWorkers(runtime, outputs, firstWorker, settings.operate, settings.stopMs);
  const report = await runNative(runtime, plan, settings.deadline, settings.signal, settings.workerPreload).finally(finish);
  if (!report || report.interrupted)
    return interruptedPhase(groups, events, workers, firstWorker, {interrupted:Boolean(report?.interrupted)});
  if (report.groups.length !== groups.length) throw Error('Native runner dropped a group');
  const {byKey, streams, environments} = collectEvents(events);
  const entries = [], workerErrors = [];
  const fileLoadCrashes = new Set();
  const order = new Map([...byKey.keys()].map((key,i) => [key,i]));
  for (const [g, results] of report.groups.entries()) {
    const {project, specs} = groups[g];
    if (results.length !== specs.length) throw Error('Native runner dropped a case');
    for (const [i, result] of results.entries()) {
      const item = specs[i];
      if (result.title !== item.title) throw Error('Native runner returned a different test');
      const fileKey = project.index + '\0' + item.path;
      let skippedAfterLoadCrash = false;
      let didNotRunAfterLoadCrash = false;
      const attempts = result.attempts.flatMap(({attempt, group, at, worker, slot, blocked, interrupted, worker_error, stop_timeout}) => {
        if (at !== i || group !== g) throw Error('Native attempt belongs to a different test');
        const key = JSON.stringify([project.index, item.path, item.title, attempt.retry]);
        const record = byKey.get(key);
        const status = interrupted ? 'interrupted' : attempt.status;
        if (['passed','expectedFailure'].includes(status) && !record)
          throw Error('Missing callback metadata for ' + item.title);
        if (status === 'timedOut' && record?.pending) attempt.error = record.pending;
        if (attempt.error) attempt.error = normalizeChangedError(attempt.error);
        if (attempt.stderr) attempt.stderr = normalizeChangedError(attempt.stderr);
        // As upstream, a test stopped by the failure limit shows no error of its
        // own, even if it was about to fail. Its host only saves the artifacts.
        if (interrupted && record) {
          Object.assign(record, {details:[], tail:undefined});
          attempt.error = attempt.stderr = '';
        }
        const details = record?.details?.map(detail => detail.message ? {...detail, message:normalizeChangedError(detail.message)} : detail);
        if (worker_error) {
          const errors = record?.tail?.workerErrors;
          const failures = [...(errors ?? [])];
          if (stop_timeout) failures.push('Error: worker process did not exit within ' + settings.stopMs + 'ms after stop, force-killed it');
          workerErrors.push({worker, errors:failures.length ? failures : ['Error: worker process exited unexpectedly']});
        }
        if (attempt.error?.includes('worker process exited unexpectedly') && !record) {
          if (fileLoadCrashes.has(fileKey)) {
            if (settings.workerPreload) {
              didNotRunAfterLoadCrash = true;
              return [];
            }
            skippedAfterLoadCrash = true;
            return [{retry:attempt.retry, status:'skipped', duration:0, workerIndex:-1, parallelIndex:-1}];
          }
          fileLoadCrashes.add(fileKey);
        }
        return [{...attempt, status, order:order.get(key), workerIndex:record?.beforeTestError ? -1 : worker,
          parallelIndex:record?.beforeTestError ? -1 : slot, blocked,
          duration:record?.duration ?? attempt.duration, attachments:record?.attachments ?? [], stdio:record?.stdio,
          startTime:record?.startTime, steps:record?.steps, details,
          annotations:record?.annotations, expectedStatus:record?.expectedStatus,
          stdout:(attempt.stdout ?? '') + (record?.tail?.stdout ?? ''),
          stderr:(attempt.stderr ?? '') + (record?.tail?.stderr ?? '')}];
      });
      if (!attempts.length && result.outcome === 'skipped' && item.expectedStatus === 'skipped')
        attempts.push({retry:0, status:'skipped', duration:0, workerIndex:-1, parallelIndex:-1});
      if (!attempts.length && !didNotRunAfterLoadCrash && (result.outcome !== 'didNotRun' || (!report.failed && !report.flaky)))
        throw Error('Missing native attempts');
      // A failure in a serial group prevents its remaining callbacks from
      // running on that attempt. Keep the scheduler's attempts untouched.
      // Report the blocked interval separately when the group restarts.
      const blockedRetries = [];
      if (item.serial && attempts[0]?.retry > 0) {
        for (let retry = 0; retry < attempts[0].retry; ++retry) {
          const failed = results.slice(0, i).find((earlier, j) => specs[j].serial === item.serial &&
            earlier.attempts.some(r => r.attempt.retry === retry &&
              ['failed','timedOut','unexpectedPass'].includes(r.attempt.status)));
          if (failed) {
            const previous = order.get(JSON.stringify([project.index, item.path, failed.title, retry]));
            blockedRetries.push({retry, order:previous === undefined ? undefined : previous + 0.5});
          }
        }
      }
      entries.push({project, item, outcome:didNotRunAfterLoadCrash ? 'didNotRun' : skippedAfterLoadCrash ? 'skipped' : result.outcome, attempts, blockedRetries});
    }
  }
  if (workerErrors.length !== report.worker_errors) throw Error('Inconsistent worker teardown report');
  return {workers:report.workers, next_worker:report.next_worker, entries, streams, environments, workerErrors};
}
