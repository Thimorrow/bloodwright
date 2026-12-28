import { randomUUID } from 'node:crypto';

// Executed in the page. Only the call queue is shared with same-origin frames.
// Anonymous functions stay inside their argument graph, never on window.
function install(name) {
  let top = globalThis;
  try { if (globalThis.top.document) top = globalThis.top; } catch {}
  if (!top.__blood_bindings__) {
    const calls = new Map();
    const removed = new Set();
    const documentId = crypto.getRandomValues(new Uint32Array(4)).join('-');
    let next = 0;
    Object.defineProperty(top, '__blood_bindings__', {configurable:true, value:{
      add(call) {
        const id = documentId + ':' + ++next;
        calls.set(id, call);
        return id;
      },
      // Several clients can share a page. Each one takes only its own calls.
      take(names) {
        const fresh = [];
        for (const [id,call] of calls) {
          if (call.taken || (names && !names.includes(call.name))) continue;
          call.taken = true;
          fresh[fresh.length] = {id, name:call.name, args:call.args, path:call.path};
        }
        return fresh;
      },
      settle({id,failed,value}) {
        const call = calls.get(id);
        calls.delete(id);
        failed ? call?.reject(value) : call?.resolve(value);
      },
      callback(key) { return callback(key); },
      restore(name) { removed.delete(name); },
      check(name) {
        if (removed.has(name)) throw Error('Function binding "' + name + '" has been removed');
      },
      // The client which answered these calls has gone.
      remove(names) {
        for (const name of names) removed.add(name);
        for (const [id, call] of calls) {
          if (!removed.has(call.name)) continue;
          calls.delete(id);
          call.reject(Error('Function binding "' + call.name + '" has been removed'));
        }
        (function visit(view) {
          try { for (const name of names) delete view[name]; } catch { return; }
          for (let i = 0; i < view.frames.length; i++) visit(view.frames[i]);
        })(top);
      },
    }});
  }
  function callback(key) {
    return (...args) => new Promise((resolve,reject) => {
      top.__blood_bindings__.check?.(key);
      const crossOrigin = top !== globalThis.top;
      if (typeof args.toJSON === 'function' && !Array.isArray(args.toJSON()))
        throw Error('serializedArgs is not an array. This can happen when Array.prototype.toJSON is defined incorrectly');
      let copy;
      try { copy = structuredClone(args); } catch { copy = args; }
      const path = [];
      for (let view = globalThis; view !== top; view = view.parent) {
        const index = Array.prototype.indexOf.call(view.parent.frames,view);
        if (index < 0) throw Error('Frame was detached');
        path.unshift(index);
      }
      // Include plain JSON data in the notification. A second trip to
      // the page can put the callback behind an assertion or navigation.
      // Shared references and richer values still need the handle codec.
      const seen = new Set();
      function plain(value, depth) {
        if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
        if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
        if (typeof value !== 'object' || depth > 32 || seen.has(value) || typeof value.toJSON === 'function') return false;
        seen.add(value);
        if (Array.isArray(value)) {
          if (Object.keys(value).length !== value.length) return false;
          for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value,i) || !plain(value[i],depth+1)) return false;
          return true;
        }
        return Object.getPrototypeOf(value) === Object.prototype && Object.values(value).every(item => plain(item,depth+1));
      }
      const direct = copy !== args && plain(copy, 0);
      const id = top.__blood_bindings__.add({name:key,args:copy,path,resolve,reject,taken:direct});
      const meta = crossOrigin ? {id, name:key, args:copy, path, crossOrigin:true, url:location.href} : {id, name:key, args:copy, path};
      top.__blood_notify__(direct ? JSON.stringify(meta) : '');
    });
  }
  if (top !== globalThis && !globalThis.__blood_bindings__)
    Object.defineProperty(globalThis, '__blood_bindings__', {configurable:true, value:{callback}});
  if (name !== undefined) {
    top.__blood_bindings__.restore?.(name);
    globalThis[name] = callback(name);
  }
  else return callback;
}

export const documentReplaced = error => /Execution context was destroyed/.test(error?.message);

function disposable(remove) {
  let removed;
  const dispose = () => removed ??= remove();
  return {dispose, [Symbol.asyncDispose]:dispose};
}

export function installBindings(page) {
  const bindings = new Map();
  if (process.env.BLOOD_UPSTREAM_REFERENCE === '1') page._debugBindings = bindings;
  const notifications = new Map();
  const documentCallbacks = new Map();
  let ready;
  const enable = () => ready ??= page._enableBindings();
  const shared = () => page._context._browser?._shared;
  const forgetOnLeave = () => shared()?.onLeave(page, 'bindings ' + page._id, bindings.size ?
    'globalThis.__blood_bindings__?.remove?.(' + JSON.stringify([...bindings.keys()]) + ')' : undefined);
  page._hasBinding = name => bindings.has(name);
  page._hasBindings = () => bindings.size + documentCallbacks.size + notifications.size > 0;
  page._addBindingNotification = async (name, callback) => {
    await enable();
    notifications.set(name, callback);
    page._listen();
  };
  page._clearDocumentCallbacks = () => documentCallbacks.clear();
  function register(group, fn) {
    const id = randomUUID();
    group.set(id, (_, ...args) => fn(...args));
    return id;
  }
  page._evaluationCallbacks = async (encode, frame) => {
    const added = new Map();
    const arg = encode(fn => register(added, fn));
    if (added.size) {
      await enable();
      await (frame || page).evaluate(install);
      for (const [key, fn] of added) documentCallbacks.set(key, fn);
      page._listen();
    }
    return arg;
  };
  page._callbackScript = async (fn, arg, initial) => {
    if (typeof fn !== 'function') throw Error('Passing functions requires the init script to be a function');
    const added = new Map();
    const json = JSON.stringify(arg, (_, v) => typeof v === 'function' ? register(added, v) : v);
    if (!added.size) return page.addInitScript(fn, arg, undefined, initial);
    await enable();
    const source = '(' + function run(setup, fn, json, ids) {
      const makeCallback = setup();
      const callbacks = new Set(ids);
      const arg = JSON.parse(json, (_, v) => callbacks.has(v) ? makeCallback(v) : v);
      fn(arg);
    } + ')(' + [install, fn, JSON.stringify(json), JSON.stringify([...added.keys()])].join(',') + ')';
    for (const [key, cb] of added) bindings.set(key, cb);
    const forget = () => { for (const key of added.keys()) bindings.delete(key); };
    try {
      const script = await page.addInitScript(source, undefined, undefined, initial);
      page._listen();
      return disposable(async () => { await script.dispose(); forget(); });
    } catch (error) { forget(); throw error; }
  };
  page.exposeBinding = async (name, callback, fromContext = false) => {
    if (!fromContext && page.context()._bindingNames.has(name))
      throw Error('Function "' + name + '" has been already registered in the browser context');
    if (typeof name !== 'string' || typeof callback !== 'function') throw TypeError('Expected a binding name and callback');
    if (bindings.has(name)) throw Error('Function "' + name + '" has been already registered');
    bindings.set(name, callback);
    let script;
    try {
      await enable();
      const source = '(' + install + ')(' + JSON.stringify(name) + ')';
      script = await page.addInitScript(source, undefined, undefined, false, fromContext || '');
      const visitFrames = async () => {
        await page._bindingEvaluate(source => {
          (function visit(view) {
            try { view.eval(source); } catch { return; }
            for (let i = 0; i < view.frames.length; i++) visit(view.frames[i]);
          })(window);
        }, source);
        for (const frame of page.frames()) {
          if (frame === page.mainFrame() || frame.isDetached()) continue;
          await frame.evaluate(s => { if (globalThis.top !== globalThis) (0, eval)(s); }, source).catch(() => {});
        }
      };
      // A popup can replace its first document meanwhile. Installing twice is harmless.
      for (let attempt = 0;; attempt++) {
        try { await visitFrames(); break; }
        catch (error) { if (attempt === 3 || !documentReplaced(error)) throw error; }
      }
    } catch (err) {
      bindings.delete(name);
      await script?.dispose().catch(() => {});
      if (page.isClosed() || page._closing) throw Error('Target page, context or browser has been closed', {cause:err});
      throw err;
    }
    page._listen();
    await forgetOnLeave();
    return disposable(async () => {
      await script.dispose();
      bindings.delete(name);
      await forgetOnLeave();
      if (!page.isClosed()) await page._bindingEvaluate(name => {
        (function visit(view) {
          try { delete view[name]; } catch { return; }
          for (let i = 0; i < view.frames.length; i++) visit(view.frames[i]);
        })(window);
      }, name);
    });
  };
  page.exposeFunction = (name, callback) => {
    if (typeof callback !== 'function') return Promise.reject(TypeError('Expected a callback for "' + name + '"'));
    return page.exposeBinding(name, (source,...args) => callback(...args));
  };
  async function answer({id,name,args,path,crossOrigin,url}, generation) {
    let reply, targetFrame;
    try {
      const findFrame = () => {
        if (crossOrigin) {
          const children = page.frames().filter(f => f !== page.mainFrame() && !f.isDetached());
          const byUrl = url ? children.find(f => f.url() === url) : undefined;
          return byUrl ?? children[0];
        }
        return path.reduce((frame,i) => frame?.childFrames()[i], page.mainFrame());
      };
      if (!findFrame()) await page._refreshDocument();
      const frame = findFrame();
      if (!frame) throw Error('Frame was detached');
      targetFrame = frame;
      const callback = documentCallbacks.get(name) ?? bindings.get(name);
      if (!callback) throw Error('Binding has been disposed');
      const value = await callback({page,context:page.context(),frame},...args);
      reply = {id,value};
    } catch (value) { reply = {id,failed:true,value}; }
    if (generation !== page._generation || page.isClosed()) return;
    if (crossOrigin && targetFrame && !targetFrame.isDetached()) {
      await targetFrame.evaluate(reply => globalThis.__blood_bindings__?.settle(reply), reply).catch(() => {});
      return;
    }
    await page._bindingEvaluate(reply => globalThis.__blood_bindings__?.settle(reply),reply);
  }
  const known = name => documentCallbacks.has(name) || bindings.has(name);
  page._takeBindingCalls = async data => {
    if (data.name !== '__blood_notify__') return;
    const payload = data.payload ?? data.argument; // WebKit names this field argument.
    if (typeof payload === 'string' && payload) {
      let call;
      try { call = JSON.parse(payload); } catch { return; }
      if (!call || typeof call.name !== 'string' || typeof call.id !== 'string' ||
          !Array.isArray(call.args) || !Array.isArray(call.path) || !call.path.every(Number.isSafeInteger)) return;
      const notify = notifications.get(call.name);
      if (notify) return notify(call);
      // The browser reports every call to all clients of the page.
      if (shared() && !known(call.name)) return;
      answer(call, page._generation).catch(() => {});
      return;
    }
    // The document can disappear at any step. Its callers are gone as well.
    const names = shared() ? [...documentCallbacks.keys(), ...bindings.keys()] : null;
    const calls = await page._bindingEvaluate(names => globalThis.__blood_bindings__?.take(names) || [], names).catch(() => []);
    if (Array.isArray(calls))
      for (const call of calls) answer(call,page._generation).catch(() => {});
  };
}

// A registration is shared by the pages of one context. Each page has its
// own native script identifier, including pages which already existed.
export function installContextBindings(context) {
  const entries = new Set();
  const names = new Set();
  context._bindingNames = names;
  context._setupBindings = page => {
    if (!entries.size) return;
    return (async () => {
      for (const entry of [...entries]) await entry.attach(page, true);
    })();
  };
  context._forgetBindings = page => {
    for (const entry of entries) entry.applied.delete(page);
  };
  async function register(name, apply) {
    if (context.isClosed()) throw Error('Target page, context or browser has been closed');
    if (name !== undefined) {
      if (names.has(name)) throw Error('Function "' + name + '" has been already registered');
      if (context.pages().some(page => page._hasBinding(name)))
        throw Error('Function "' + name + '" has been already registered in one of the pages');
      names.add(name);
    }
    const key = (name === undefined ? 'script:' : 'binding:') + randomUUID();
    const applied = new Map();
    const entry = {
      applied,
      async attach(page, initial) {
        if (page.isClosed() || !entries.has(entry)) return;
        if (!applied.has(page)) applied.set(page, apply(page, initial, key));
        await applied.get(page);
      },
    };
    entries.add(entry);
    const removal = disposable(async () => {
      entries.delete(entry);
      names.delete(name);
      const results = await Promise.allSettled(applied.values());
      applied.clear();
      if (!context.isClosed()) await context._driver.run(() => {
        if (!context.isClosed()) return context._driver.send('removeContextScript', {context:context._id, value:key});
      });
      await Promise.all(results.filter(r => r.status === 'fulfilled').map(r => r.value.dispose()));
    });
    try {
      await Promise.all(context.pages().map(page => entry.attach(page, false)));
      return removal;
    } catch (error) {
      await removal.dispose();
      throw error;
    }
  }
  context.exposeBinding = async (name, callback) => {
    if (typeof name !== 'string' || typeof callback !== 'function') throw TypeError('Expected a binding name and callback');
    return register(name, (page, initial, key) => page.exposeBinding(name, callback, key));
  };
  context.exposeFunction = async (name, callback) => {
    if (typeof callback !== 'function') throw TypeError('Expected a callback');
    return context.exposeBinding(name, (source,...args) => callback(...args));
  };
  context.addInitScript = async (fn, arg, options) => {
    if (fn?.path) fn = await (await import('node:fs/promises')).readFile(fn.path, 'utf8');
    if (typeof fn !== 'function' && typeof fn !== 'string' && typeof fn?.content !== 'string')
      throw TypeError('Either path or content property must be present');
    if (typeof fn !== 'function' && options?.exposeFunctions)
      throw Error('Passing functions requires the init script to be a function');
    return register(undefined, (page, initial, key) => page.addInitScript(fn, arg, options, initial, key));
  };
}
