// Merge browser and worker events in arrival order, including while a trace
// archive is still open. Keep the journal private to the inline run.
import { appendFileSync, readFileSync } from 'node:fs';
import { APIRequestContext } from '../client/api.js';
import { classifyResourceType, extractQueryParams } from './reference-ui-trace.mjs';

// Only installed in a UI project's dedicated test process. Attribute requests
// to the active attempt, including contexts created by worker fixtures.
export function installUIWorker(active, base) {
  // Retain the contents of boxed fixtures in UI traces for the action filter.
  const boxedFixtures = new WeakSet();
  const fixtureNames = new Map();
  const extend = base.extend;
  base.extend = (definitions = {}) => {
    const fixtures = {...definitions};
    for (const [name, tuple] of Object.entries(fixtures)) {
      if (!Array.isArray(tuple) || typeof tuple[0] !== 'function' || !tuple[1]?.boxed) continue;
      const {boxed, ...options} = tuple[1];
      boxedFixtures.add(tuple[0]);
      fixtureNames.set('Fixture "' + (options.title ?? name) + '"', name);
      fixtures[name] = [tuple[0], options];
    }
    return extend(fixtures);
  };
  // APIRequestContext creation is already reported by the runner hooks.
  // The method-specific entry points keep their own API name when
  // cancelled and invoke the private transport directly.
  for (const name of ['fetch','get','post','patch','put','delete','head']) {
    const invoke = APIRequestContext.prototype[name];
    APIRequestContext.prototype[name] = async function(input, options) {
      const current = active();
      const response = await invoke.call(this, input, options);
      const requestOptions = name === 'fetch' ? options : {...options, method:name.toUpperCase()};
      if (current?.uiLog) await current.uiLog.api(this, response, requestOptions);
      return response;
    };
  }
  return (pool, title) => boxedFixtures.has(pool.get(fixtureNames.get(title))?.fn);
}

export function uiCapture(path, key, info) {
  const captures = info._captures;
  const apis = new Map();
  let remaining = 2 ** 20;
  const pages = new Map();
  const write = data => {
    if (remaining <= 0) return;
    const line = JSON.stringify({key, ...data}) + '\n';
    remaining -= Buffer.byteLength(line);
    if (remaining >= 0) appendFileSync(path, line);
  };
  const pageName = page => {
    if (!pages.has(page)) pages.set(page, 'page#' + (pages.size + 1));
    return pages.get(page);
  };
  const start = captures.start.bind(captures);
  captures.start = async (context, ...args) => {
    if (!info._phase) {
      info._reportStep('pw:api', 'Create context').end();
      const create = context.newPage.bind(context);
      context.newPage = async (...options) => {
        const step = info._reportStep('pw:api', 'Create page');
        try { return await create(...options); }
        catch (error) { step.end(error); throw error; }
        finally { step.end(); }
      };
    }
    // Chromium headless shell omits the browser's default language header.
    if (!context._headers?.length && !info.project.use.locale)
      await context.setExtraHTTPHeaders({'Accept-Language':'en-US'});
    const stop = await start(context, ...args);
    const onConsole = message => {
      const values = message._remote.map(a => a.preview);
      let text = message.text();
      if (values.length > 1 && !values[0].includes('%c')) {
        const format = values.shift();
        text = format.replace(/%[osdifO]/g, token => values.length ? values.shift() : token);
        if (values.length) text += ' ' + values.join(' ');
      }
      write({console:{source:pageName(message.page()), text, location:message.location()}});
    };
    const response = async res => {
      const request = res.request();
      const url = request.url();
      const mimeType = res.headers()['content-type'] || '';
      const requestHeaders = await request.headersArray().catch(() => []);
      write({network:{url, method:request.method(), status:res.status(), mimeType,
        resourceType:classifyResourceType(url, mimeType), source:pageName(request._page),
        requestHeaders,
        responseHeaders:Object.entries(res.headers()).map(([name,value]) => ({name,value}))}});
    };
    context.on('console', onConsole);
    context.on('response', response);
    const script = await context.addInitScript(() => {
      window.builtins ??= {setTimeout:window.setTimeout.bind(window), clearTimeout:window.clearTimeout.bind(window)};
    });
    return async () => {
      context.off('console', onConsole);
      context.off('response', response);
      if (!context.isClosed()) await script.dispose();
      await stop?.();
    };
  };
  const log = text => write({console:{source:'test', text}});
  log.api = async (api, response, options) => {
    if (!apis.has(api)) apis.set(api, 'api#' + (apis.size + 1));
    const url = response.url();
    const mimeType = response.headers()['content-type'] || '';
    const body = await response.body();
    const responseBinary = !/text|json|xml|javascript/i.test(mimeType);
    write({network:{url, method:options?.method ?? 'GET', status:response.status(), mimeType,
      resourceType:classifyResourceType(url, mimeType), source:apis.get(api), queryString:extractQueryParams(url),
      responseBinary, responseSize:body.length, responseBody:responseBinary ? '' : body.toString(),
      responseHeaders:response.headersArray()}});
  };
  return log;
}

export function readLive(path, progress) {
  const traces = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n').slice(0,-1)) {
    const {key, console, network} = JSON.parse(line);
    const [project, file, title, retry] = JSON.parse(key);
    const id = JSON.stringify([project, file, title]);
    if (progress.get(id)?.retry !== retry) continue;
    if (!traces.has(id)) traces.set(id, {console:[],network:[]});
    const trace = traces.get(id);
    if (console) trace.console.push(console);
    if (network) trace.network.push(network);
  }
  for (const [id, trace] of traces) {
    const item = progress.get(id);
    if (item) {
      const previous = item.traceData;
      if (previous?.console?.length !== trace.console.length || previous?.network?.length !== trace.network.length)
        item.revision = (item.revision ?? 0) + 1;
      item.traceData = {...previous, ...trace};
    }
  }
}
