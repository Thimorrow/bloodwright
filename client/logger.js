// The `logger` option of browsers and contexts. Entries name the API method
// only. Arguments, results and error messages can hold secrets.
const methods = {
  browser: ['newContext', 'newPage', 'close'],
  browserContext: ['newPage', 'close'],
  page: ['goto', 'goBack', 'goForward', 'reload', 'setContent', 'click', 'dblclick', 'tap', 'fill', 'type',
    'press', 'check', 'uncheck', 'setChecked', 'hover', 'focus', 'selectOption', 'setInputFiles',
    'dispatchEvent', 'dragAndDrop', 'evaluate', 'evaluateHandle', 'waitForSelector', 'waitForFunction',
    'waitForLoadState', 'waitForURL', 'screenshot', 'pdf', 'title', 'content', 'close'],
};

// A method which delegates to another one, such as dblclick, reports only itself.
let delegating = false;

export function logCalls(target, type, logger) {
  if (!logger) return;
  // A failing sink must not change the outcome of the call.
  const write = event => {
    try {
      if (logger.isEnabled('api', 'info')) logger.log('api', 'info', event, [], {});
    } catch {}
  };
  for (const name of methods[type]) {
    const method = target[name];
    if (typeof method !== 'function') continue;
    const label = `${type}.${name}`;
    Object.defineProperty(target, name, {configurable:true, writable:true, value:function(...args) {
      if (delegating) return method.apply(this, args);
      write(`=> ${label} started`);
      const succeeded = result => { write(`<= ${label} succeeded`); return result; };
      const failed = error => { write(`<= ${label} failed`); throw error; };
      let result;
      delegating = true;
      try { result = method.apply(this, args); }
      catch (error) { delegating = false; failed(error); }
      delegating = false;
      return typeof result?.then === 'function' ? result.then(succeeded, failed) : succeeded(result);
    }});
  }
}
