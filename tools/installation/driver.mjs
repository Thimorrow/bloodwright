// Private package fixture for a driver hosted in another Node process.
// Only the child owns native browser handles. IPC carries no executable Node code.
import { fork } from 'node:child_process';
import { once } from 'node:events';

const engines = ['chromium', 'firefox', 'webkit'];

async function start() {
  const child = fork(new URL(import.meta.url), [], {execArgv:[], serialization:'advanced'});
  const exited = once(child, 'exit');
  let sequence = 0, stopping;
  const pending = new Map();
  function fail(error) {
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  }
  child.on('message', ({id, value, error}) => {
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    if (error) waiter.reject(Error(error));
    else waiter.resolve(value);
  });
  exited.then(() => fail(Error('Driver exited')), fail);
  function call(method, handle, arg) {
    if (!child.connected || stopping) return Promise.reject(Error('Driver closed'));
    const id = ++sequence;
    const waiter = Promise.withResolvers();
    pending.set(id, waiter);
    child.send({id, method, handle, arg}, error => {
      if (error && pending.delete(id)) waiter.reject(error);
    });
    return waiter.promise;
  }
  const closable = id => ({close:() => call('close', id)});
  const context = id => ({...closable(id), async newPage() {
    const page = await call('newPage', id);
    return {...closable(page),
      evaluate:fn => call('evaluate', page, typeof fn === 'function' ? '(' + fn.toString() + ')()' : fn),
      waitForTimeout:ms => call('waitForTimeout', page, ms)};
  }});
  const playwright = {driverProcess:child};
  for (const engine of engines) playwright[engine] = {
    async launch(options) {
      const id = await call('launch', engine, options);
      return {...closable(id), newContext:async params => context(await call('newContext', id, params))};
    },
  };
  async function stop() {
    if (stopping) return stopping;
    if (child.connected) child.disconnect();
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    return stopping = exited.then(([code, signal]) => {
      if (code !== 0) throw Error('Driver exited with ' + (signal || code));
    }).finally(() => clearTimeout(timer));
  }
  return {playwright, stop};
}
export const oop = {start};

if (import.meta.main && process.send) runDriver();

async function runDriver() {
  const library = await import('../index.js');
  const handles = new Map();
  const browsers = new Set();
  let sequence = 0;
  const remember = object => {
    const id = ++sequence;
    handles.set(id, object);
    object.once('close', () => handles.delete(id));
    return id;
  };
  async function dispatch({method, handle, arg}) {
    if (method === 'launch' && engines.includes(handle)) {
      const {handleSIGINT = true, ...options} = arg ?? {};
      const browser = await library[handle].launch(options);
      browsers.add(browser);
      if (!handleSIGINT) process.on('SIGINT', ignore);
      const id = ++sequence;
      handles.set(id, browser);
      browser.once('disconnected', () => {
        if (!handleSIGINT) process.off('SIGINT', ignore);
        browsers.delete(browser);
        handles.delete(id);
      });
      return id;
    }
    const target = handles.get(handle);
    if (!target && method === 'close') return;
    if (!target) throw Error('Unknown driver handle');
    if (method === 'newPage' || method === 'newContext') return remember(await target[method](arg));
    if (method === 'close') return target.close();
    if (method === 'evaluate') return target.evaluate(arg);
    if (method === 'waitForTimeout') return target.waitForTimeout(arg);
    throw Error('Unsupported driver method');
  }
  function ignore() {}
  let queue = Promise.resolve();
  process.on('message', request => {
    queue = queue.then(async () => {
      const reply = {id:request.id};
      try { reply.value = await dispatch(request); }
      catch (error) { reply.error = error.message; }
      if (process.connected) process.send(reply);
    });
  });
  process.once('disconnect', async () => {
    await queue;
    await Promise.allSettled([...browsers].map(browser => browser.close()));
  });
}
