// Command handlers. Each receives (session, tab, params, response).
import { accessSync, constants, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { inspect } from 'node:util';
import vm from 'node:vm';
import { ZipArchive } from '../har-zip.js';
import { media, UsageError } from './commands.js';
import { quote } from './response.js';
import { resolveTarget } from './targets.js';

function checkFfmpeg() {
  const browsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!browsersPath) return;
  const binary = process.platform === 'darwin' ? 'ffmpeg-mac' : process.platform === 'win32' ? 'ffmpeg-win64.exe' : 'ffmpeg-linux';
  let found = false;
  try {
    for (const entry of readdirSync(browsersPath)) {
      if (!entry.startsWith('ffmpeg-')) continue;
      try { accessSync(join(browsersPath, entry, binary), constants.X_OK); found = true; break; } catch {}
    }
  } catch {}
  if (!found) {
    const expected = join(browsersPath, 'ffmpeg-1013', binary);
    throw Error(`FFmpeg is not installed (expected executable at ${expected}). Run:\n  playwright-cli install-browser ffmpeg`);
  }
}

// Playwright CLI leaves the trace unpacked, so put those files beside the zip.
export async function unpackTrace(file) {
  const zip = await ZipArchive.open(file), dir = dirname(file), stem = basename(file, '.zip');
  for (const name of zip.names()) {
    const part = name === 'trace.trace' || name === 'trace.network' ? stem + extname(name)
      : /^resources\/[\w.-]+$/.test(name) && !name.endsWith('..') ? name : undefined;
    if (!part) continue;
    const target = join(dir, part);
    await mkdir(dirname(target), {recursive:true});
    await writeFile(target, await zip.read(name, 256 * 1024 * 1024));
  }
  const resources = join(dir, 'resources');
  await mkdir(resources, {recursive:true});
  return [['Trace', join(dir, stem + '.trace')], ['Network log', join(dir, stem + '.network')], ['Resources', resources]];
}
const mimeTypes = {'.json':'application/json', '.html':'text/html', '.txt':'text/plain', '.js':'text/javascript', '.css':'text/css',
  '.svg':'image/svg+xml', '.png':'image/png', '.jpg':'image/jpeg', '.jpeg':'image/jpeg', '.webp':'image/webp', '.xml':'application/xml'};
const portable = modifier => ['Control', 'Meta'].includes(modifier) ? 'ControlOrMeta' : modifier;

function clickCode(locator, method, {button, modifiers}) {
  const options = [];
  if (button && button !== 'left') options.push(`  button: ${quote(button)}`);
  if (modifiers) options.push(`  modifiers: [${modifiers.map(item => quote(portable(item))).join(', ')}]`);
  return `await page.${locator}.${method}(${options.length ? `{\n${options.join(',\n')}\n}` : ''});`;
}
const click = method => async (session, tab, params, response) => {
  for (const modifier of params.modifiers ?? [])
    if (!['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'].includes(modifier)) throw Error('Unknown modifier: ' + modifier);
  const {locator, code} = await resolveTarget(tab.page, params.target);
  response.include();
  response.ran(clickCode(code, method, params));
  const options = {...session.actionOptions};
  if (params.button) options.button = params.button;
  if (params.modifiers) options.modifiers = params.modifiers;
  await tab.complete(async () => {
    // The client's dblclick has no options yet. A two-count click is the same input.
    if (method === 'dblclick' && (params.button || params.modifiers)) await locator.click({...options, clickCount:2});
    else await locator[method](options);
  });
};
// Actions on one target whose only code is the method call.
const act = (method, values = () => [], codeValues = () => '') => async (session, tab, params, response) => {
  const {locator, code} = await resolveTarget(tab.page, params.target);
  response.include();
  response.ran(`await page.${code}.${method}(${codeValues(params)});`);
  await tab.complete(() => locator[method](...values(params), session.actionOptions));
};
const keyboard = method => async (session, tab, {key}, response) => {
  response.ran(`await page.keyboard.${method}(${quote(key)});`);
  if (method === 'press' && key === 'Enter') response.include();
  await tab.complete(() => tab.page.keyboard[method](key));
};
const mouse = (method, values) => async (session, tab, params, response) => {
  const list = values(params);
  response.ran(`await page.mouse.${method}(${list.map(item => typeof item === 'object' ? `{ button: ${quote(item.button)} }` : item).join(', ')});`);
  await tab.race(() => tab.page.mouse[method](...list));
};
const buttonOption = ({button}) => button ? [{button}] : [];
const history = method => async (session, tab, params, response) => {
  await tab.race(() => tab.page[method]({waitUntil:method === 'reload' ? 'load' : 'commit', ...session.navigationOptions}));
  response.ran(`await page.${method}();`);
  response.include();
};
const dialog = accept => async (session, tab, params, response) => {
  const {pending, modal} = tab;
  tab.modal = undefined;
  response.include();
  await tab.complete(async () => {
    if (accept) await modal.dialog.accept(params.prompt);
    else await modal.dialog.dismiss();
    // The command that opened the dialog can finish now.
    await Promise.race([pending, new Promise(done => setTimeout(done, session.config.timeouts.action))]);
  });
};

async function evaluate(session, tab, {func, target, filename, format}, response) {
  // The newline ends a trailing line comment in the user's expression.
  const run = argument => `(async () => { const value = (${func}\n); const isFunction = typeof value === 'function';
    return {isFunction, result:await (isFunction ? value(${argument}) : value)}; })()`;
  const found = target && await resolveTarget(tab.page, target);
  let value;
  await tab.complete(async () => {
    value = found ? await found.locator.evaluate(new Function('element', 'return ' + run('element')), undefined, session.actionOptions)
      : await tab.page.evaluate(run(''));
  });
  if (!value) return; // The page opened a dialog.
  response.ran(`await page.${found ? found.code + '.' : ''}evaluate(${quote(value.isFunction ? func : `() => (${func})`)});`);
  const {result} = value;
  let text = format === 'string' ? String(result) : JSON.stringify(result, null, 2);
  if (format !== 'string' && (format === 'json' ? text === undefined : !isJSON(result))) {
    if (format === 'json') throw Error('Evaluation result cannot be represented as JSON.');
    text = inspect(result, {depth:null, maxArrayLength:null, maxStringLength:null, customInspect:false});
  }
  await response.result(text, {title:'Evaluation result', filename});
}
function isJSON(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object' || seen.has(value)) return false;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return false;
  seen.add(value);
  return Object.values(value).every(item => isJSON(item, seen));
}

async function find(session, tab, params, response) {
  const {text, regex, filename, 'max-results':limit} = params;
  if (!text === !regex) throw Error(text ? 'Provide only one of "text" or "regex", not both.' : 'Provide either "text" or "regex" to search for.');
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0)) throw Error('"maxResults" must be a positive integer.');
  let matches, query;
  if (regex) {
    const literal = /^\/(.*)\/([a-z]*)$/s.exec(regex);
    const pattern = literal ? new RegExp(literal[1], literal[2].replace(/[gy]/g, '')) : new RegExp(regex);
    matches = line => pattern.test(line);
    query = String(pattern);
  } else {
    matches = line => line.toLowerCase().includes(text.toLowerCase());
    query = `"${text}"`;
  }
  const lines = (await tab.page.ariaSnapshot({mode:'ai'})).split('\n');
  const indent = line => line.length - line.trimStart().length;
  const all = lines.flatMap((line, index) => matches(line) ? [index] : []);
  const shown = all.slice(0, limit);
  const ancestors = index => {
    const found = [];
    for (let i = index - 1, level = indent(lines[index]); i >= 0 && level > 0; i--)
      if (indent(lines[i]) < level) { found.unshift(i); level = indent(lines[i]); }
    return found;
  };
  // Show two lines around each match and join windows that touch.
  const windows = [];
  for (const index of shown) {
    const start = Math.max(0, index - 2), end = Math.min(lines.length - 1, index + 2);
    if (windows.length && start <= windows.at(-1).end + 1) windows.at(-1).end = end;
    else windows.push({start, end});
  }
  const snippets = windows.map(({start, end}) => [...ancestors(start), ...Array.from({length:end - start + 1}, (_, i) => start + i)]
    .map(index => lines[index]).join('\n'));
  const total = `${all.length} ${all.length === 1 ? 'match' : 'matches'} for ${query}`;
  await response.result(all.length
    ? `Found ${total}${shown.length < all.length ? ` (showing first ${shown.length})` : ''}:\n\n${snippets.join('\n\n----\n\n')}`
    : `No matches found for ${query}.`, {title:'Find results', filename});
}

async function runCode(session, tab, {code, filename}, response) {
  if (!code === !filename) throw Error('Provide either code or --filename.');
  const source = filename ? await readFile(resolve(response.cwd, filename), 'utf8') : code;
  const sandbox = {page:tab.page};
  for (const name of ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'URL', 'URLSearchParams',
    'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal', 'Buffer', 'structuredClone', 'atob', 'btoa', 'fetch'])
    sandbox[name] = globalThis[name];
  // This is the user's trusted code, not a security boundary.
  const run = vm.runInNewContext('(' + source + '\n)', sandbox, {filename:filename ?? 'run-code'});
  if (typeof run !== 'function') throw Error('Expected a function that receives page.');
  let result;
  await tab.complete(async () => { result = JSON.stringify(await Promise.race([run(tab.page), session.failure()])); });
  response.ran(filename ? `// Run code from ${filename}` : `await (${code})(page);`);
  if (result !== undefined) response.text(result);
}

async function route(session, tab, params, response) {
  const {pattern, status, body, upstream, abort} = params;
  const bodyFile = params['body-file'] && resolve(response.cwd, params['body-file']);
  const contentType = params['content-type'], allowOrigin = params['allow-origin'], resourceType = params['resource-type'];
  if ([abort, body, bodyFile, upstream].filter(item => item !== undefined).length > 1)
    throw Error('Options abort, body, body-file and upstream are mutually exclusive');
  if (upstream !== undefined && !/^https?:$/.test(URL.parse(upstream)?.protocol ?? '')) throw Error(`Invalid upstream "${upstream}": expected an absolute http(s) URL`);
  const headers = params.header && Object.fromEntries(params.header.map(line => {
    const colon = line.indexOf(':');
    if (colon <= 0) throw Error(`Invalid header "${line}": expected "Name: Value"`);
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  }));
  const removed = params['remove-header']?.split(',').map(name => name.trim().toLowerCase());
  const cors = allowOrigin === undefined ? {} : {'access-control-allow-origin':allowOrigin};
  const errorCode = abort === undefined || abort === false ? undefined : abort === true ? 'failed' : abort;
  const respond = async intercepted => {
    if (errorCode) return intercepted.abort(errorCode);
    if (upstream === undefined && (status !== undefined || body !== undefined || bodyFile)) {
      const type = contentType ?? (bodyFile && mimeTypes[extname(bodyFile).toLowerCase()]);
      return intercepted.fulfill({status:status ?? 200, headers:{...headers, ...cors, ...(type && {'content-type':type})},
        body:bodyFile ? await readFile(bodyFile) : body ?? ''});
    }
    const sent = {...intercepted.request().headers()};
    for (const [name, value] of Object.entries(headers ?? {})) sent[name.toLowerCase()] = value;
    for (const name of removed ?? []) delete sent[name];
    if (upstream === undefined && allowOrigin === undefined) return intercepted.fallback({headers:sent});
    const fetched = await intercepted.fetch({url:upstream, headers:sent});
    return intercepted.fulfill({response:fetched, status, headers:{...fetched.headers(), ...cors, ...(contentType && {'content-type':contentType})}});
  };
  const entry = {pattern, hits:0, details:{resourceType, abort:errorCode, status, body:body?.length > 50 ? body.slice(0, 50) + '...' : body, bodyFile,
    contentType, addHeaders:headers && JSON.stringify(headers), removeHeaders:removed?.join(','), allowOrigin, upstream},
  handler:async intercepted => {
    if (resourceType && intercepted.request().resourceType() !== resourceType) return intercepted.fallback();
    entry.hits++;
    try { await respond(intercepted); }
    catch (error) {
      entry.lastError = error.message.split('\n')[0];
      await intercepted.abort().catch(() => {});
    }
  }};
  await session.addRoute(entry);
  response.text(`Route added for pattern: ${pattern}`);
  response.ran(`await page.context().route(${quote(pattern)}, async route => { /* route handler */ });`);
}

async function requests(session, tab, params, response) {
  await tab.drain();
  if (params.clear) { tab.requests = []; tab.firstRequest = 0; return; }
  const filter = params.filter && new RegExp(params.filter);
  const lines = [];
  let hidden = 0;
  // Page and service worker events arrive over different CDP sessions.
  // Sort their shared monotonic timestamps without renumbering request IDs.
  const entries = [];
  tab.requests.forEach((request, index) => {
    if (request && (params.all || index >= tab.firstRequest)) entries.push({request, index});
  });
  if (entries.some(({request}) => request.isServiceWorker))
    entries.sort((a, b) => a.request._timestamp - b.request._timestamp || a.index - b.index);
  entries.forEach(({request, index}) => {
    const reply = request.existingResponse();
    if (!params.static && !['fetch', 'xhr'].includes(request.resourceType()) && reply && reply.status() < 400) { hidden++; return; }
    if (filter && !filter.test(request.url())) return;
    const suffix = request.isServiceWorker ? ' (service worker)' : '';
    lines.push(`${index + 1}. ${requestLine(request)} ${reply ? `=> [${reply.status()}] ${reply.statusText()}${suffix}`
      : request.failure() ? `=> [FAILED] ${request.failure().errorText}${suffix}` : suffix}`.trimEnd());
  });
  if (hidden) lines.push(`\nNote: ${hidden} static request${hidden === 1 ? '' : 's'} not shown, run with --static option to see ${hidden === 1 ? 'it' : 'them'}.`);
  response.text(lines.join('\n'));
}
const requestLine = request => `[${request.method()}] ${request.url().startsWith('data:') ? request.url().slice(0, 80) : request.url()}`;
const headerLines = headers => Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
const requestPart = part => async (session, tab, {index, filename}, response) => {
  if (!Number.isInteger(index) || index < 1) {
    const problem = index < 1 ? 'Too small: expected number to be >=1' : 'Invalid input: expected int, received number';
    throw new UsageError(`Invalid arguments for command "${part ?? 'request'}":\n'index' argument: ${problem}`);
  }
  const request = tab.requests[index - 1];
  if (!request) throw Error(`Request #${index} not found. Run requests to see available numbers.`);
  const reply = request.existingResponse();
  const print = (text, title) => response.result(text, {title, filename});
  if (part === 'request-headers') return print(headerLines(await request.allHeaders()).join('\n'), 'Request headers');
  if (part === 'request-body') return request.postData() === null ? undefined : print(request.postData(), 'Request body');
  if (part === 'response-headers') return reply && print(headerLines(await reply.allHeaders()).join('\n'), 'Response headers');
  if (part === 'response-body') {
    if (!reply) return undefined;
    const type = reply.headers()['content-type'] ?? '';
    if (/^text\/|json|xml|javascript|urlencoded/.test(type)) return print(await reply.text(), 'Response body');
    const ext = Object.entries(mimeTypes).find(([, mime]) => type.startsWith(mime))?.[0].slice(1) ?? 'bin';
    return response.result(await reply.body(), {title:'Response body', prefix:'response', ext, filename});
  }
  const section = (title, headers) => ['', '  ' + title, ...headerLines(headers).map(line => '    ' + line)];
  const lines = [`#${index} ${requestLine(request)}`, '', '  General'];
  if (reply) lines.push(`    status:    [${reply.status()}] ${reply.statusText()}`);
  else if (request.failure()) lines.push(`    status:    [FAILED] ${request.failure().errorText}`);
  lines.push(`    type:      ${request.resourceType()}`, ...section('Request headers', await request.allHeaders()));
  if (reply) lines.push(...section('Response headers', await reply.allHeaders()));
  lines.push('');
  if (request.postData() !== null) lines.push(`Run \`request-body ${index}\` to read the request body.`);
  if (reply && ![204, 304].includes(reply.status())) lines.push(`Run \`response-body ${index}\` to read the response body.`);
  return print(lines.join('\n').trimEnd(), 'Request');
};

async function drop(session, tab, params, response) {
  if (!params.path && !params.data) throw Error('At least one of --path or --data must be provided.');
  const data = (params.data ?? []).map(entry => {
    const split = entry.indexOf('=');
    if (split < 0) throw Error(`--data must be in "mime/type=value" format, got: ${entry}`);
    return [entry.slice(0, split), entry.slice(split + 1)];
  });
  const files = await Promise.all((params.path ?? []).map(async name => ({name:basename(name),
    type:mimeTypes[extname(name).toLowerCase()] ?? '', data:(await readFile(resolve(response.cwd, name))).toString('base64')})));
  const {locator, code} = await resolveTarget(tab.page, params.target);
  response.include();
  response.ran(`await page.${code}.drop(${JSON.stringify({files:params.path, data:params.data && Object.fromEntries(data)})});`);
  let accepted = true;
  await tab.complete(async () => {
    await locator.scrollIntoViewIfNeeded(session.actionOptions);
    accepted = await locator.evaluate((element, {files, data}) => {
      const dataTransfer = new DataTransfer();
      for (const [type, value] of data) dataTransfer.setData(type, value);
      for (const file of files)
        dataTransfer.items.add(new File([Uint8Array.from(atob(file.data), char => char.charCodeAt(0))], file.name, {type:file.type}));
      const box = element.getBoundingClientRect();
      const fire = type => element.dispatchEvent(new DragEvent(type, {bubbles:true, cancelable:true, composed:true, dataTransfer,
        clientX:box.x + box.width / 2, clientY:box.y + box.height / 2}));
      fire('dragenter');
      // An element accepts a drop by cancelling dragover, as in a real drag.
      if (fire('dragover')) { fire('dragleave'); return false; }
      fire('drop');
      return true;
    }, {files, data}, session.actionOptions);
  });
  if (!accepted) throw Error('The element does not accept the drop.');
}

const cookieFilter = ({domain, path}) => cookie => (!domain || cookie.domain.includes(domain)) && (!path || cookie.path.startsWith(path));

export const tools = {
  async goto(session, tab, {url}, response) {
    const target = await session.navigate(tab, url);
    response.ran(`await page.goto(${quote(target)});`);
    response.include();
  },
  'go-back':history('goBack'), 'go-forward':history('goForward'), reload:history('reload'),
  click:click('click'), dblclick:click('dblclick'),
  async highlight(session, tab, {target, hide, style}, response) {
    if (!target && hide) {
      await tab.page.hideHighlight();
      return response.text('Hid page highlight');
    }
    if (!target) throw new UsageError('Expected a target or --hide');
    const {locator} = await resolveTarget(tab.page, target);
    if (hide) await locator.hideHighlight();
    else await locator.highlight({style});
    return response.text((hide ? 'Hid highlight for ' : 'Highlighted ') + locator);
  },
  hover:act('hover'), check:act('check'), uncheck:act('uncheck'),
  select:act('selectOption', ({val}) => [[val]], ({val}) => `[${quote(val)}]`),
  async fill(session, tab, {target, text, submit}, response) {
    const {locator, code} = await resolveTarget(tab.page, target);
    response.ran(`await page.${code}.fill(${quote(text)});`);
    if (submit) { response.ran(`await page.${code}.press('Enter');`); response.include(); }
    await tab.complete(async () => {
      await locator.fill(text, session.actionOptions);
      if (submit) await locator.press('Enter', session.actionOptions);
    });
  },
  async type(session, tab, {text, submit}, response) {
    response.ran(`await page.keyboard.type(${quote(text)});`);
    if (submit) { response.ran("await page.keyboard.press('Enter');"); response.include(); }
    await tab.complete(async () => {
      await tab.page.keyboard.type(text);
      if (submit) await tab.page.keyboard.press('Enter');
    });
  },
  async drag(session, tab, {startTarget, endTarget}, response) {
    const start = await resolveTarget(tab.page, startTarget), end = await resolveTarget(tab.page, endTarget);
    response.include();
    response.ran(`await page.${start.code}.dragTo(page.${end.code});`);
    await tab.complete(() => start.locator.dragTo(end.locator, session.actionOptions));
  },
  drop,
  async upload(session, tab, {files}, response) {
    const paths = files.map(file => resolve(response.cwd, file));
    const {chooser} = tab.modal;
    tab.modal = undefined;
    response.include();
    response.ran(`await fileChooser.setFiles(${JSON.stringify(paths)})`);
    await tab.complete(() => chooser.setFiles(paths));
  },
  async snapshot(session, tab, {target, filename, depth, boxes}, response) {
    const root = target && (await resolveTarget(tab.page, target)).locator;
    response.include({root, depth, boxes, filename, inline:!filename});
  },
  find, eval:evaluate, 'run-code':runCode,
  'dialog-accept':dialog(true), 'dialog-dismiss':dialog(false),
  async resize(session, tab, {w, h}, response) {
    response.ran(`await page.setViewportSize({ width: ${w}, height: ${h} });`);
    await tab.complete(() => tab.page.setViewportSize({width:w, height:h}));
  },
  press:keyboard('press'), keydown:keyboard('down'), keyup:keyboard('up'),
  mousemove:mouse('move', ({x, y}) => [x, y]), mousedown:mouse('down', buttonOption), mouseup:mouse('up', buttonOption),
  mousewheel:mouse('wheel', ({dx, dy}) => [dx, dy]),

  async screenshot(session, tab, params, response) {
    const {target, filename} = params, fullPage = params['full-page'];
    if (target && fullPage) throw Error('--full-page cannot be used with element screenshots.');
    const inferred = {'.jpg':'jpeg', '.jpeg':'jpeg', '.webp':'webp'}[extname(filename ?? '').toLowerCase()];
    const type = params.type ?? inferred ?? 'png';
    const options = {type, scale:params.hires ? 'device' : 'css', ...session.actionOptions};
    if (type === 'jpeg') options.quality = 90;
    if (params['omit-background']) options.omitBackground = true;
    if (fullPage) options.fullPage = true;
    const found = target && await resolveTarget(tab.page, target);
    const data = await (found ? found.locator : tab.page).screenshot(options);
    const label = target ? 'element' : fullPage ? 'full page' : 'viewport';
    const {name} = await response.result(data, {title:'Screenshot of ' + label, prefix:target ? 'element' : 'page', ext:type, filename});
    response.ran(`await page.${found ? found.code + '.' : ''}screenshot({ path: ${quote(name)}, type: ${quote(type)}${fullPage ? ', fullPage: true' : ''} });`);
  },
  async pdf(session, tab, {filename}, response) {
    const {name} = await response.result(await tab.page.pdf(), {title:'Page as pdf', prefix:'page', ext:'pdf', filename});
    response.ran(`await page.pdf({ path: ${quote(name)} });`);
  },

  async 'tab-list'(session, tab, params, response) { response.text((await session.listTabs()).join('\n')); },
  async 'tab-new'(session, tab, params, response) {
    const opened = await session.newTab(params['isolated-context']);
    if (params.url) { await session.navigate(opened, params.url); response.include(); }
    response.text((await session.listTabs()).join('\n'));
  },
  async 'tab-close'(session, tab, {index}, response) {
    const closed = index === undefined ? tab : session.tabs[index];
    if (!closed) throw Error(`Tab ${index ?? ''} not found`);
    await session.stopVideoForTab(closed);
    await closed.page.close();
    session.forget(closed);
    session.takeEvents(response);
    response.text((await session.listTabs()).join('\n'));
  },
  async 'tab-select'(session, tab, {index}, response) {
    if (!session.tabs[index]) throw Error(`Tab ${index} not found`);
    session.tab = session.tabs[index];
    await session.tab.page.bringToFront();
    response.text((await session.listTabs()).join('\n'));
  },

  async 'state-save'(session, tab, {filename}, response) {
    const state = JSON.stringify(await tab.page.context().storageState(), null, 2);
    const saved = await response.save(state, {title:'Storage state', prefix:'storage-state', ext:'json', filename});
    response.text(saved.link);
    response.ran(`await page.context().storageState({ path: ${quote(saved.name)} });`);
  },
  async 'state-load'(session, tab, {filename}, response) {
    await tab.page.context().setStorageState(JSON.parse(await readFile(resolve(response.cwd, filename), 'utf8')));
    response.text(`Storage state restored from ${filename}`);
    response.ran(`await page.context().setStorageState(${quote(filename)});`);
  },
  async 'cookie-list'(session, tab, params, response) {
    const cookies = (await tab.page.context().cookies()).filter(cookieFilter(params));
    response.text(cookies.map(item => `${item.name}=${item.value} (domain: ${item.domain}, path: ${item.path})`).join('\n') || 'No cookies found');
  },
  async 'cookie-get'(session, tab, {name}, response) {
    const item = (await tab.page.context().cookies()).find(cookie => cookie.name === name);
    response.text(item ? `${name}=${item.value} (domain: ${item.domain}, path: ${item.path}, httpOnly: ${item.httpOnly}, secure: ${item.secure}, sameSite: ${item.sameSite})`
      : `Cookie '${name}' not found`);
  },
  async 'cookie-set'(session, tab, params, response) {
    const cookie = Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined));
    cookie.domain ??= new URL(tab.page.url()).hostname;
    cookie.path ??= '/';
    if (!cookie.domain) throw Error('Open a page or pass --domain to set a cookie.');
    await tab.page.context().addCookies([cookie]);
    response.ran(`await page.context().addCookies([${JSON.stringify(cookie)}]);`);
  },
  async 'cookie-delete'(session, tab, {name, domain, path}, response) {
    const filter = Object.fromEntries(Object.entries({name, domain, path}).filter(([, value]) => value !== undefined));
    await tab.page.context().clearCookies(filter);
    response.ran(`await page.context().clearCookies(${JSON.stringify(filter)});`);
  },
  async 'cookie-clear'(session, tab, params, response) {
    await tab.page.context().clearCookies();
    response.ran('await page.context().clearCookies();');
  },

  route, requests, request:requestPart(),
  async 'route-list'(session, tab, params, response) {
    response.text(session.routes.map((entry, index) => {
      const details = Object.entries({...entry.details, hits:entry.hits, lastError:entry.lastError})
        .filter(([, value]) => value !== undefined).map(([name, value]) => `${name}=${value}`);
      return `${index + 1}. ${entry.pattern} (${details.join(', ')})`;
    }).join('\n') || 'No active routes');
  },
  async unroute(session, tab, {pattern}, response) {
    const count = await session.removeRoutes(pattern);
    response.text(pattern === undefined ? `Removed all ${count} route(s)` : `Removed ${count} route(s) for pattern: ${pattern}`);
  },
  async 'network-state-set'(session, tab, {state}, response) {
    await tab.page.context().setOffline(state === 'offline');
    response.text(`Network is now ${state}`);
    response.ran(`await page.context().setOffline(${state === 'offline'});`);
  },
  async console(session, tab, params, response) {
    await tab.drain();
    if (params.clear) { tab.messages = []; tab.firstMessage = 0; return; }
    const levels = ['error', 'warning', 'info', 'debug'], level = params['min-level'] ?? 'info';
    const all = tab.messages.slice(params.all ? 0 : tab.firstMessage).filter(Boolean);
    const shown = all.filter(message => levels.indexOf(message.level) <= levels.indexOf(level));
    const lines = [`Total messages: ${all.length} (Errors: ${tab.count('error', params.all)}, Warnings: ${tab.count('warning', params.all)})`];
    if (shown.length !== all.length) lines.push(`Returning ${shown.length} messages for level "${level}"`);
    response.text([...lines, '', ...shown.map(message => message.text)].join('\n'));
  },
  async 'recording-start'(session, tab, params, response) {
    if (session.recording) throw Error('Recording is already in progress.');
    session.recording = true;
    session.recordedActions = [];
    response.text('Recording started. Run recording-stop to retrieve the recorded actions.');
  },
  async 'recording-stop'(session, tab, params, response) {
    if (!session.recording) return response.text('No recording in progress, use recording-start to start one.');
    const actions = session.recordedActions.splice(0);
    session.recording = false;
    response.text(`Recording stopped. Recorded actions:\n\n\`\`\`js\n${actions.join('\n')}\n\`\`\``);
  },
  async 'video-start'(session, tab, {filename, size, fps, cursor}, response) {
    if (session.video) throw Error('Video recording is already started.');
    checkFfmpeg();
    let parsedSize;
    if (size !== undefined) {
      const match = /^(\d+)x(\d+)$/i.exec(size.trim());
      if (!match) throw Error(`Invalid video size "${size}". Expected WxH, for example 800x600.`);
      parsedSize = {width:Number(match[1]), height:Number(match[2])};
    }
    const basePath = filename
      ? resolve(response.cwd, filename)
      : join(session.outputDir, `video-${Date.now()}.webm`);
    try {
      await session.startVideo({basePath, size:parsedSize, fps, cursor:!!cursor});
    } catch (error) {
      if (/ffmpeg|Executable doesn't exist at/i.test(error?.message ?? '')) {
        const expected = /Executable doesn't exist at ([^\s.]+)/.exec(error.message)?.[1] ?? 'ffmpeg';
        throw Error(`FFmpeg is not installed (expected executable at ${expected}). Run:\n  playwright-cli install-browser ffmpeg`);
      }
      throw error;
    }
    response.text('Video recording started.');
  },
  async 'video-stop'(session, tab, params, response) {
    if (!session.video) return response.text('No video recording in progress.');
    const files = await session.stopVideo();
    response.text(files.map(file => `- [Video](${response.link(file)})`).join('\n'));
  },
  async 'video-chapter'(session, tab, {title, description, duration}, response) {
    await tab.page.screencast.showChapter(title, {
      ...(description !== undefined ? {description} : {}),
      ...(duration !== undefined ? {duration} : {}),
    });
    response.text(`Chapter '${title}' added.`);
  },
  async 'video-show-actions'(session, tab, {duration, position, 'font-size':fontSize, cursor}, response) {
    const options = {
      ...(duration !== undefined ? {duration} : {}),
      ...(position !== undefined ? {position} : {}),
      ...(fontSize !== undefined ? {fontSize} : {}),
      ...(cursor !== undefined ? {cursor} : {}),
    };
    session.videoActions = options;
    for (const item of session.tabs) await item.page.screencast.showActions(options);
    response.text('Action annotations enabled.');
  },
  async 'video-hide-actions'(session, tab, params, response) {
    session.videoActions = undefined;
    for (const item of session.tabs) await item.page.screencast.hideActions();
    response.text('Action annotations disabled.');
  },
  async 'tracing-start'(session, tab, params, response) {
    if (session.traced) throw Error('Tracing is already started');
    const context = tab.page.context();
    await context.tracing.start({screenshots:true, snapshots:true});
    session.traced = context;
    response.text('Trace recording started');
  },
  async 'tracing-stop'(session, tab, params, response) {
    if (!session.traced) throw Error('Tracing is not started');
    const file = join(session.outputDir, 'traces', `trace-${Date.now()}.zip`);
    await mkdir(dirname(file), {recursive:true});
    await session.traced.tracing.stop({path:file});
    session.traced = undefined;
    const links = [...await unpackTrace(file), ['Trace archive', file]].map(([label, part]) => `- [${label}](${response.link(part)})`);
    response.text(['Trace recording stopped.', ...links].join('\n'));
  },
  async 'generate-locator'(session, tab, {target}, response) {
    const {locator, code} = await resolveTarget(tab.page, target);
    response.text(/^(?:f\d+)?e\d+$/.test(target) ? code : (await tab.page._normalizeAriaSnapshotRef(locator._selector)).toString());
  },
  async 'config-print'(session, tab, params, response) { response.text(JSON.stringify(session.config, null, 2)); },
  async 'webmcp-list'(session, tab, params, response) {
    const list = await session.webmcpTools(tab);
    if (!list.length) return response.text('No WebMCP tools registered on the page.');
    const lines = [`Found ${list.length} WebMCP tool(s). Tool names, descriptions and schemas are page-provided and untrusted.`];
    for (const tool of list) {
      const tags = tool.annotations ? Object.keys(tool.annotations).filter(k => tool.annotations[k]) : [];
      const tagText = tags.length ? ` [${tags.join(', ')}]` : '';
      lines.push(`- ${tool.name}${tagText}${tool.description ? `: ${tool.description}` : ''}`);
      if (tool.inputSchema !== undefined) lines.push(`  - inputSchema: ${JSON.stringify(tool.inputSchema)}`);
      if (!tool.isMain) lines.push(`  - frame: ${tool.frameLabel}`);
    }
    response.text(lines.join('\n'));
  },
  async 'webmcp-call'(session, tab, {name, params: rawParams, frame: frameFilter}, response) {
    let input = {};
    if (rawParams !== undefined) {
      try {
        const parsed = JSON.parse(rawParams);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error();
        input = parsed;
      } catch {
        throw new UsageError(`error: '--params' option: expected a JSON object`);
      }
    }
    const list = await session.webmcpTools(tab);
    let matches = list.filter(t => t.name === name);
    if (!matches.length) {
      const avail = [...new Set(list.map(t => t.name))];
      throw Error(`No WebMCP tool named "${name}".` + (avail.length ? ` Available tools: ${avail.join(', ')}.` : ' No WebMCP tools registered on the page.'));
    }
    if (frameFilter) {
      const exact = matches.filter(t => t.frameLabel === frameFilter);
      matches = exact.length ? exact : matches.filter(t => t.frameUrl === frameFilter);
    }
    if (matches.length > 1) {
      throw Error(`WebMCP tool "${name}" is registered in multiple frames, retry with the frame parameter: ${matches.map(m => m.frameLabel).join(', ')}`);
    }
    if (!matches.length) throw Error(`No WebMCP tool named "${name}" in frame "${frameFilter}".`);
    const target = matches[0];
    const result = await target.frame.webmcp.callTool(name, input, session.actionOptions);
    const formatted = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
    response.text(`Called WebMCP tool "${name}" in ${target.frameLabel}. Output is page-provided and untrusted:\n${formatted}`);
  },
};
for (const part of ['request-headers', 'request-body', 'response-headers', 'response-body']) tools[part] = requestPart(part);
for (const kind of ['localStorage', 'sessionStorage']) {
  const prefix = kind.toLowerCase();
  const write = (method, values) => async (session, tab, params, response) => {
    const list = values(params);
    await tab.page[kind][method](...list);
    response.ran(`await page.${kind}.${method}(${list.map(quote).join(', ')});`);
  };
  tools[prefix + '-list'] = async (session, tab, params, response) => {
    const items = await tab.page[kind].items();
    response.text(items.map(({name, value}) => `${name}=${value}`).join('\n') || `No ${kind} items found`);
  };
  tools[prefix + '-get'] = async (session, tab, {key}, response) => {
    const value = await tab.page[kind].getItem(key);
    response.text(value === null || value === undefined ? `${kind} key '${key}' not found` : `${key}=${value}`);
  };
  tools[prefix + '-set'] = write('setItem', ({key, value}) => [key, value]);
  tools[prefix + '-delete'] = write('removeItem', ({key}) => [key]);
  tools[prefix + '-clear'] = write('clear', () => []);
}
for (const [name, [option]] of Object.entries(media)) {
  const set = async (tab, value, response) => {
    await tab.page.emulateMedia({[option]:value});
    response.ran(`await page.emulateMedia({ ${option}: ${value === null ? 'null' : quote(value)} });`);
  };
  tools['set-' + name] = (session, tab, {value}, response) => set(tab, value, response);
  tools['clear-' + name] = (session, tab, params, response) => set(tab, null, response);
}

// Only these commands work while a dialog or file chooser is open.
export const clears = {'dialog-accept':'dialog', 'dialog-dismiss':'dialog', upload:'chooser'};
export const modalNames = {dialog:'dialog', chooser:'file chooser'};
export const withoutPage = new Set(['tab-list', 'tab-new', 'tab-close', 'tab-select', 'route-list', 'config-print']);
