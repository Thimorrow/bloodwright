import { TimeoutError } from './errors.js';

const FEATURE = '--enable-features=WebMCP';

function assertSupported(browser) {
  const engine = browser.browserType().name();
  if (engine === 'webkit') throw Error('WebMCP is not supported in WebKit.');
  if (engine === 'firefox')
    throw Error('WebMCP is not enabled. This client cannot set the Firefox preferences "dom.modelcontext.enabled" and "dom.modelcontext.testing.enabled".');
  // The launch options of a browser connected over CDP are unknown.
  if (!browser._connected && !browser._launchArgs?.includes(FEATURE))
    throw Error('WebMCP is not enabled. Launch the browser with the "' + FEATURE + '" argument.');
}

// Runs in the frame. The returned state is only reachable through its handle.
// Settling it early ends the pending evaluation, but cannot stop the tool.
function start({name, input}) {
  const context = document.modelContext ?? navigator.modelContext;
  const own = async () => {
    // Chromium also lists the tools of other frames with the same origin.
    // Older versions call the owner `window` instead of `source`.
    const tools = await context?.getTools?.() ?? [];
    return tools.filter(tool => 'source' in tool ? tool.source === window : !('window' in tool) || tool.window === window);
  };
  const work = async () => {
    const tools = await own();
    if (name === undefined) return {tools:tools.map(tool => ({
      name:tool.name, description:tool.description, inputSchema:tool.inputSchema,
      readOnly:tool.annotations?.readOnlyHint, untrustedContent:tool.annotations?.untrustedContentHint,
      consequential:tool.annotations?.consequentialHint,
    }))};
    const tool = tools.find(tool => tool.name === name);
    if (!tool) return {available:tools.map(tool => tool.name)};
    return {result:await context.executeTool(tool, input)};
  };
  const state = {};
  state.outcome = new Promise((resolve, reject) => {
    state.cancel = resolve;
    work().then(resolve, reject);
  });
  // The client reads the outcome in a second step.
  state.outcome.catch(() => {});
  return state;
}

// Chromium returns results, and in older versions schemas, as JSON text.
function parseJSON(value, fallback) {
  if (typeof value !== 'string') return value ?? undefined;
  if (value === 'undefined') return undefined;
  try { return JSON.parse(value); } catch { return fallback; }
}

function describe(tool) {
  const result = {name:tool.name, description:tool.description ?? ''};
  const inputSchema = parseJSON(tool.inputSchema);
  if (inputSchema !== undefined) result.inputSchema = inputSchema;
  const hints = ['readOnly', 'untrustedContent', 'consequential'].filter(name => tool[name]);
  if (hints.length) result.annotations = Object.fromEntries(hints.map(name => [name, true]));
  return result;
}

/** Tools a frame registers through the experimental WebMCP browser API. */
export class WebMCP {
  #frame;

  constructor(frame) { this.#frame = frame; }

  async #run(request, options) {
    const page = this.#frame.page();
    const context = page.context();
    const timeout = options?.timeout ?? page._timeout ?? context._timeout ?? 30000;
    if (!Number.isFinite(timeout) || timeout < 0) throw TypeError('Expected a non-negative timeout');
    assertSupported(context._browser);
    let timer, expired = false;
    const deadline = new Promise((_, reject) => {
      if (timeout) timer = setTimeout(() => {
        expired = true;
        reject(new TimeoutError('Timeout ' + timeout + 'ms exceeded.'));
      }, timeout);
    });
    const evaluation = (async () => {
      const state = await this.#frame.evaluateHandle(start, request);
      const cancel = () => { state.evaluate(state => state.cancel()).catch(() => {}); };
      if (expired) cancel();
      else deadline.catch(cancel);
      try { return await state.evaluate(state => state.outcome); }
      finally { await state.dispose().catch(() => {}); }
    })();
    try { return await Promise.race([evaluation, deadline]); }
    finally {
      clearTimeout(timer);
      evaluation.catch(() => {});
    }
  }

  async tools(options) {
    return (await this.#run({}, options)).tools.map(describe);
  }

  async callTool(name, input, options) {
    if (typeof name !== 'string') throw TypeError('name: expected string, got ' + typeof name);
    const {available, result} = await this.#run({name, input:input ?? {}}, options);
    if (available) throw Error('No WebMCP tool named "' + name + '".' + (available.length
      ? ' Available tools: ' + available.join(', ') + '.' : ' The frame does not register any WebMCP tools.'));
    return parseJSON(result, result);
  }
}
