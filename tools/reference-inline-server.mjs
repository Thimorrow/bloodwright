// Loopback protocol adapter for one trusted inline project. The browser and test
// callbacks remain owned by the same Blood runner as runInlineTest.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, realpathSync, watch } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { testId } from '../client/project-results.mjs';
import { cases } from './reference-blob.mjs';
import { clearCache } from './reference-cache.mjs';
import { runInlineTest } from './reference-inline.mjs';
import { collectDependencies } from './reference-only-changed.mjs';
import { configSession } from './reference-setup.mjs';
import { beginWebServers } from './reference-web-server.mjs';
import { WebSocketServer } from './reference-ws.mjs';

function events(report, status) {
  const {config, suites, errors, stats} = report;
  const attempts = [];
  const messages = [{method:'onConfigure', params:{config}}];
  for (const project of config.projects) {
    function serialize(suite, parents) {
      const entries = [];
      for (const spec of suite.specs) {
        const location = {file:spec.file, line:spec.line, column:spec.column};
        for (const test of spec.tests.filter(t => t.projectId === project.id)) {
          const id = testId(project, resolve(config.rootDir, spec.file), [...parents, spec.title], test.repeatEachIndex);
          entries.push({title:spec.title, location, testId:id, annotations:test.annotations,
            tags:spec.tags.map(tag => '@' + tag), retries:project.retries, repeatEachIndex:test.repeatEachIndex});
          for (const result of test.results) attempts.push({test, result, project, id});
        }
      }
      for (const child of suite.suites) {
        const nested = serialize(child, [...parents, child.title]);
        if (nested.entries.length) entries.push(nested);
      }
      return {title:suite.title, location:{file:suite.file, line:suite.line, column:suite.column}, entries};
    }
    const files = suites.map(s => serialize(s, [])).filter(s => s.entries.length);
    if (files.length) messages.push({method:'onProject', params:{project:{...project, suites:files}}});
  }
  for (const error of errors) messages.push({method:'onError', params:{error}});
  messages.push({method:'onBegin'});
  for (const {test, result, project, id:testId} of attempts.sort((a, b) => a.result.order - b.result.order)) {
    const {retry, workerIndex, parallelIndex, duration, status, errors, annotations} = result;
    const id = randomUUID();
    messages.push({method:'onTestBegin', params:{testId,
      result:{id, workerIndex, parallelIndex, retry, startTime:Date.parse(result.startTime ?? stats.startTime)}}});
    for (const type of ['stdout','stderr']) {
      for (const chunk of result[type])
        messages.push({method:'onStdIO', params:{type, testId, resultId:id, data:chunk.text ?? chunk.buffer,
          isBase64:chunk.buffer !== undefined}});
    }
    messages.push({method:'onTestEnd', params:{
      test:{testId, expectedStatus:test.expectedStatus, annotations:test.annotations, timeout:project.timeout},
      result:{id, status, duration, errors, annotations}}});
  }
  messages.push({method:'onEnd', params:{result:{status, startTime:Date.parse(stats.startTime), duration:stats.duration}}});
  return messages;
}

function watchFiles(dir, tests, names, notify) {
  const selected = names.map(name => resolve(name));
  const affected = new Map();
  for (const file of tests) {
    if (!selected.some(name => file === name || file.startsWith(name + sep))) continue;
    for (const path of [file, ...collectDependencies(file, dir)]) {
      if (!affected.has(path)) affected.set(path, new Set());
      affected.get(path).add(file);
    }
  }
  const pending = new Set();
  let timer;
  const watcher = watch(dir, {recursive:true}, (_, name) => {
    if (!name) return;
    for (const file of affected.get(resolve(dir, name)) ?? []) pending.add(file);
    if (!pending.size) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      notify('testFilesChanged', {testFiles:[...pending]});
      pending.clear();
    }, 50);
  });
  return () => { clearTimeout(timer); watcher.close(); };
}

export async function serveTests(directory, env, {signal, write}) {
  const dir = realpathSync(directory);
  const path = '/' + randomUUID();
  const server = new WebSocketServer({host:'127.0.0.1', port:0, path, maxPayload:1 << 20});
  const info = {outputPath:() => dir};
  let queue = Promise.resolve();
  let files = [], stopWatch, pause, intercept, session, setup, activeEnv = env;
  const hosts = [];
  const send = data => {
    for (const socket of server.clients) if (socket.readyState === 1) socket.send(JSON.stringify(data));
  };
  const notify = (method, params) => send({method, params});
  const stdio = (type, text) => { if (intercept) notify('stdio', {type, text}); };
  const local = name => {
    const file = realpathSync(resolve(dir, name));
    if (file !== dir && !file.startsWith(dir + sep)) throw Error('Path outside test server project');
    return file;
  };

  async function teardown() {
    const errors = [];
    try {
      if (setup) errors.push(...(await setup.finish()).errors);
    } finally {
      setup = undefined;
      activeEnv = env;
      await session?.[Symbol.asyncDispose]();
      session = undefined;
      const stopped = await Promise.allSettled(hosts.splice(0).reverse().map(host => host.finish()));
      for (const result of stopped) {
        if (result.status === 'rejected') errors.push({message:result.reason.message});
        else errors.push(...result.value.errors);
      }
    }
    return {status:errors.length ? 'failed' : 'passed', errors};
  }

  async function begin() {
    await teardown();
    const file = ['ts','js','mts','mjs','cts','cjs'].map(ext => join(dir, 'playwright.config.' + ext)).find(existsSync);
    activeEnv = {...env};
    if (!file) return {status:'passed', env:[]};
    session = configSession(local(file), '', dir, env);
    const {config, hasHooks} = await session.read();
    const projects = config.projects ?? [{}];
    const deadline = performance.now() + 20000;
    const errors = [];
    for (const entry of [config, ...projects]) {
      if (!entry.webServer) continue;
      const servers = [entry.webServer].flat().map(s => ({...s, cwd:local(s.cwd ?? '.')}));
      const host = await beginWebServers(dir, env, servers, deadline, {signal, onOutput:stdio,
        label:entry === config ? 'config.webServer' : 'projects[' + entry.name + '].webServer'});
      hosts.push(host);
      errors.push(...host.errors);
    }
    if (hasHooks && !errors.length) {
      setup = await session.begin({dir, config:{...config, projects, configFile:file, rootDir:dir},
        selected:projects.map(() => true), setup:[config.globalSetup ?? []].flat().map(local),
        teardown:[config.globalTeardown ?? []].flat().map(local),
        driver:resolve(import.meta.dirname, '../form-test'), chromium:process.env.CHROMIUM}, deadline);
      errors.push(...setup.errors);
      for (const [key, value] of Object.entries(setup.changes)) {
        if (value === null) delete activeEnv[key];
        else activeEnv[key] = value;
      }
    }
    return {status:errors.length ? 'failed' : 'passed', errors, env:Object.entries(setup?.changes ?? {})};
  }

  async function dispatch(method, params = {}) {
    switch (method) {
      case 'initialize': intercept = params.interceptStdio; return;
      case 'ping': return;
      case 'runGlobalSetup': return begin();
      case 'runGlobalTeardown': return teardown();
      case 'clearCache': clearCache(dir, 'clear-cache'); return;
      case 'watch':
        stopWatch?.();
        stopWatch = watchFiles(dir, files, params.fileNames, notify);
        return;
      case 'stopTests': pause?.resolve(); return;
      case 'listFiles': case 'listTests': case 'findRelatedTestFiles': case 'runTests': break;
      default: throw Error('Unsupported test server method: ' + method);
    }
    const list = method !== 'runTests';
    const options = {list, reporter:'dot', timeout:params.timeout, trace:params.trace,
      project:params.projects?.length ? params.projects : list || params.testIds ? '*' : undefined};
    const result = await runInlineTest(info, {}, options, activeEnv, {additionalArgs:params.locations ?? []}, false,
      {reuse:true, testServer:true, externalSetup:activeEnv !== env, testIds:params.testIds && new Set(params.testIds)});
    const {report, results} = result;
    files = [...new Set([...cases(report)].map(({spec}) => local(resolve(report.config.rootDir, spec.file))))];
    if (method === 'findRelatedTestFiles') {
      const errors = [...report.errors];
      if (!files.length) errors.push({message:'No tests found'});
      const changed = new Set(params.files.map(file => resolve(file)));
      const testFiles = files.filter(file => changed.has(file) || collectDependencies(file, dir).some(f => changed.has(f)));
      return errors.length ? {testFiles, errors} : {testFiles};
    }
    const status = result.exitCode ? 'failed' : 'passed';
    const reportEvents = events(report, status);
    if (list) return {status, report:reportEvents};
    for (const event of reportEvents.slice(0, -1)) {
      notify('report', event);
      if (event.method === 'onStdIO') {
        const {type, data, isBase64} = event.params;
        stdio(type, isBase64 ? Buffer.from(data, 'base64').toString() : data);
      }
    }
    const errors = results.flatMap(r => r.errors);
    if (!signal.aborted && (params.pauseAtEnd || params.pauseOnError && errors.length)) {
      pause = Promise.withResolvers();
      notify('testPaused', {errors});
      await pause.promise;
      pause = undefined;
      reportEvents.at(-1).params.result.status = 'interrupted';
      notify('report', reportEvents.at(-1));
      return {status:'interrupted'};
    }
    notify('report', reportEvents.at(-1));
    return {status};
  }

  server.on('connection', socket => {
    if (server.clients.size > 1) return socket.close(1008);
    socket.on('error', () => socket.terminate());
    socket.on('message', data => {
      let request;
      try { request = JSON.parse(data); } catch { socket.close(1007); return; }
      if (!request || typeof request.method !== 'string') return socket.close(1007);
      const {id, method, params} = request;
      const respond = async () => {
        if (signal.aborted) return;
        try { send({id, result:await dispatch(method, params)}); }
        catch (error) { send({id, error:error.message}); }
      };
      // stopTests must be able to release an outstanding paused run.
      if (method === 'stopTests' || method === 'ping') void respond();
      else queue = queue.then(respond);
    });
  });
  try {
    await once(server, 'listening');
    write('Listening on ws://127.0.0.1:' + server.address().port + path + '\n');
    if (!signal.aborted) await once(signal, 'abort');
  } finally {
    for (const socket of server.clients) socket.terminate();
    const closed = new Promise(done => server.close(done));
    pause?.resolve();
    await Promise.all([queue, closed]);
    stopWatch?.();
    await teardown();
  }
  return {rawOutput:'', exitCode:0};
}
