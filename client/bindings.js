// Runs in every frame. Calls wait in the top window, so the arguments and the
// result use the same serializer as page.evaluate().
function install(name) {
  let top = globalThis;
  try { if (globalThis.top.document) top = globalThis.top; } catch {}
  if (!top.__blood_bindings__) {
    const calls = new Map();
    // A reply may be queued while a navigation replaces this document.
    const documentId = crypto.getRandomValues(new Uint32Array(4)).join('-');
    let next = 0;
    Object.defineProperty(top,'__blood_bindings__',{configurable:true,value:{
      add(call) { calls.set(documentId + ':' + ++next,call); },
      take() {
        const fresh = [...calls].filter(([,call]) => !call.taken);
        for (const [,call] of fresh) call.taken = true;
        return fresh.map(([id,{name,args,path}]) => ({id,name,args,path}));
      },
      settle({id,failed,value}) {
        const call = calls.get(id);
        calls.delete(id);
        failed ? call?.reject(value) : call?.resolve(value);
      },
    }});
  }
  const notify = globalThis.__blood_notify__;
  globalThis[name] = (...args) => new Promise((resolve,reject) => {
    if (top !== globalThis.top) throw Error('Exposed functions are not supported in cross-origin frames');
    // The caller may change its objects before they are read.
    const copy = args.map(arg => { try { return structuredClone(arg); } catch { return arg; } });
    const path = [];
    for (let view = globalThis; view !== top; view = view.parent) {
      const index = Array.prototype.indexOf.call(view.parent.frames,view);
      if (index < 0) throw Error('Frame was detached');
      path.unshift(index);
    }
    top.__blood_bindings__.add({name,args:copy,path,resolve,reject});
    notify('');
  });
}

export function installBindings(page) {
  const bindings = new Map();
  let ready;
  page._hasBindings = () => bindings.size > 0;
  page.exposeBinding = async (name, callback) => {
    if (typeof callback !== 'function') throw TypeError('Expected a callback for "' + name + '"');
    if (bindings.has(name)) throw Error('Function "' + name + '" has been already registered');
    bindings.set(name,callback);
    try {
      await (ready ??= page._enableBindings());
      const source = '(' + install + ')(' + JSON.stringify(name) + ')';
      await page.addInitScript(source);
      await page.evaluate(source => {
        (function visit(view) {
          try { view.eval(source); } catch { return; }
          for (let i = 0; i < view.frames.length; i++) visit(view.frames[i]);
        })(window);
      },source);
    } catch (err) { bindings.delete(name); throw err; }
    page._listen();
  };
  page.exposeFunction = (name, callback) => {
    if (typeof callback !== 'function') return Promise.reject(TypeError('Expected a callback for "' + name + '"'));
    return page.exposeBinding(name,(source,...args) => callback(...args));
  };
  async function answer({id,name,args,path}, generation) {
    let reply;
    try {
      const findFrame = () => path.reduce((frame,i) => frame?.childFrames()[i], page.mainFrame());
      if (!findFrame()) await page._refreshDocument();
      const frame = findFrame();
      if (!frame) throw Error('Frame was detached');
      const value = await bindings.get(name)({page,context:page.context(),frame},...args);
      reply = {id,value};
    } catch (value) { reply = {id,failed:true,value}; }
    if (generation !== page._generation || page.isClosed()) return;
    await page.evaluate(reply => globalThis.__blood_bindings__?.settle(reply),reply);
  }
  page._takeBindingCalls = async () => {
    // The document can disappear at any step. Its callers are gone as well.
    const ignore = () => {};
    const calls = await page.evaluate(() => globalThis.__blood_bindings__?.take() || []).catch(() => []);
    if (Array.isArray(calls))
      for (const call of calls) answer(call,page._generation).catch(ignore);
  };
}
