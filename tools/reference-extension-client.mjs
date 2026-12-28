// Trusted extension fixtures only. The original extension owns consent, tab
// selection and permission checks. There is no profile or token discovery.
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { WebSocketServer } from './reference-ws.mjs';
import { fixtureBrowsers } from '../client/browser-types.js';

// The same pinned DOM library that the native driver injects.
const script = readFileSync(new URL('../injected.blood', import.meta.url), 'utf8').split('r###"')[1].split('"###')[0];
const domProbe = `(() => {const module = {}; ${script}
  return new (module.exports.InjectedScript())(globalThis, {isUnderTest:true, sdkLanguage:'javascript',
    browserName:'chromium', frameSeq:0, testIdAttributeName:'data-testid', stableRafCount:1, isUtilityWorld:false, customEngines:[]});
})()`;
const extension = 'chrome-extension://mmlmfjhmonkocbjadbfplnigmagldckm';
export function extensionClient(options, info, origin) {
  if (options.env?.PWTEST_EXTENSION_USER_DATA_DIR !== info.outputPath('extension-user-data-dir') ||
      options.env.PWTEST_CHROME_STUB_EXTENSION !== info.outputPath('extension'))
    throw Error('Expected the disposable extension fixture and the packaged test extension');
  const settings = new URLSearchParams();
  if (options.env.PLAYWRIGHT_MCP_RESUME_SESSION === '1') settings.set('resumeSession', 'true');
  const args = options.args.values();
  for (const arg of args) {
    if (arg === '--session-name' || arg === '--session-color') {
      const value = args.next().value;
      if (!value) throw Error('Expected value for ' + arg);
      settings.set(arg === '--session-name' ? 'tabGroupTitle' : 'tabGroupColor', value);
      continue;
    }
    if (arg === '--resume-session') settings.set('resumeSession', 'true');
    else if (arg === '--no-tab-group') settings.set('tabGroup', 'false');
    else if (arg === '--background') settings.set('background', 'true');
    else if (arg === '--close-tabs-on-disconnect') settings.set('closeTabsOnDisconnect', 'true');
    else if (arg !== '--extension') throw Error('Unsupported extension option ' + arg);
  }
  const contexts = [...fixtureBrowsers].flatMap(b => b.contexts()).filter(c =>
    c.serviceWorkers().some(w => w.url().startsWith(extension + '/')));
  if (contexts.length !== 1) throw Error('Expected one test extension');
  // Never reuse a tab grant across connections. A subsequent tool call must
  // open a new approval page and complete the extension handshake again.
  let connection;
  let disposed = false;
  return {
    async close() {
      disposed = true;
      await connection?.close();
    },
    async callTool(request) {
      if (disposed) throw Error('Client has been closed');
      if (!connection || connection.closed)
        connection = openConnection(contexts[0], settings, options, origin);
      return connection.callTool(request);
    },
  };
}

function openConnection(context, settings, options, origin) {
  const tabs = new Map(), pending = new Map();
  const notices = [];
  const detached = 'A possible cause is a frame that extensions are not allowed to debug.';
  let active, socket, listener, ready, next = 0, closed = false;
  const connected = Promise.withResolvers();
  connected.promise.catch(() => {});
  function disconnect() {
    if (closed) return;
    closed = true;
    const error = Error('Extension disconnected');
    connected.reject(error);
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    socket?.terminate();
    listener?.close();
  }
  async function connect() {
    const path = '/' + randomUUID();
    listener = new WebSocketServer({host:'127.0.0.1', port:0, path,
      verifyClient:({origin}) => origin === extension});
    listener.on('connection', peer => {
      if (closed || socket) return peer.terminate();
      socket = peer;
      peer.on('close', disconnect);
      peer.on('error', disconnect);
      peer.on('message', raw => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return disconnect(); }
        if (msg.id !== undefined) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) waiter?.reject(Error(msg.error)); else waiter?.resolve(msg.result);
        } else if (msg.method === 'chrome.tabs.onCreated') {
          const [tab] = msg.params;
          tabs.set(tab.id, tab);
          active ??= tab.id;
        } else if (msg.method === 'chrome.debugger.onEvent') {
          const [source, method, params] = msg.params;
          const tab = tabs.get(source.tabId);
          if (tab && !source.sessionId && method === 'Page.frameNavigated' && !params.frame.parentId)
            tab.url = params.frame.url;
        } else if (msg.method === 'chrome.debugger.onDetach') {
          const tab = tabs.get(msg.params[0].tabId);
          if (tab && active === tab.id && !tab.closing) {
            const url = tab.navigating ?? tab.url;
            notices.push('- Current tab was closed: ' + (url.startsWith(origin + '/') ? url : 'unavailable') + '\n- ' + detached);
          }
          tabs.delete(msg.params[0].tabId);
          if (!tabs.has(active)) active = tabs.keys().next().value;
        } else if (msg.method === 'extension.initialized') connected.resolve();
      });
    });
    await once(listener, 'listening');
    listener.on('error', disconnect);
    const url = new URL(extension + '/connect.html');
    url.search = settings.toString();
    url.searchParams.set('mcpRelayUrl', 'ws://127.0.0.1:' + listener.address().port + path);
    url.searchParams.set('protocolVersion', '2');
    url.searchParams.set('client', JSON.stringify({name:options.clientName}));
    const page = await context._driver.run(() => context._createPage(true));
    // The pinned harness can supply its disposable test extension's own
    // connection option. Never read credentials from the host environment.
    const token = options.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN;
    if (token) url.searchParams.set('token', token);
    try { await page.goto(url.href, {waitUntil:'commit'}); }
    catch { throw Error('Unable to load the test extension connect page'); }
    page._publish?.();
    const timer = setTimeout(disconnect, 15000);
    try { await connected.promise; }
    finally { clearTimeout(timer); }
  }
  function send(method, ...params) {
    if (closed || !socket) throw Error('Extension disconnected');
    const id = ++next;
    const waiter = Promise.withResolvers();
    pending.set(id, waiter);
    socket.send(JSON.stringify({id,method,params}));
    return waiter.promise;
  }
  // Commands can only target tabs granted by this extension connection.
  async function command(tab, method, params = {}) {
    if (!tab || tabs.get(tab.id) !== tab) throw Error('No selected extension tab');
    const target = {tabId:tab.id};
    tab.attached ??= send('chrome.debugger.attach', target, '1.3');
    await tab.attached;
    tab.watch ??= send('chrome.debugger.sendCommand', target, 'Page.enable', {});
    await tab.watch;
    return send('chrome.debugger.sendCommand', target, method, params);
  }
  async function details(tab, expected) {
    const until = Date.now() + 4000;
    for (;;) {
      const {result} = await command(tab, 'Runtime.evaluate', {
        expression:'({title:document.title,url:location.href,ready:document.readyState})', returnByValue:true,
      });
      if (result?.value?.ready === 'complete' && (!expected || result.value.url === expected)) {
        Object.assign(tab, result.value);
        return;
      }
      if (Date.now() > until) throw Error('Tab load timed out');
      await new Promise(done => setTimeout(done, 30));
    }
  }
  async function snapshot(tab) {
    await details(tab);
    if (new URL(tab.url).origin !== origin) throw Error('Expected fixture origin');
    const {result,exceptionDetails} = await command(tab, 'Runtime.evaluate', {expression:domProbe, returnByValue:false});
    if (exceptionDetails || !result.objectId) throw Error('Cannot initialize the extension snapshot');
    if (tab.probe) await command(tab,'Runtime.releaseObject',{objectId:tab.probe}).catch(() => {});
    tab.probe = result.objectId;
    const value = await command(tab, 'Runtime.callFunctionOn', {objectId:tab.probe,
      functionDeclaration:"function(){return this.ariaSnapshot(document.body,{mode:'ai'})}", returnByValue:true});
    if (value.exceptionDetails) throw Error('Cannot read the extension snapshot');
    return '### Snapshot\n' + value.result.value;
  }
  async function click(tab, args) {
    if (!tab?.probe || !/^e\d+$/.test(args.target)) throw Error('Expected an element from the last snapshot');
    const reply = await command(tab, 'Runtime.callFunctionOn', {objectId:tab.probe,
      functionDeclaration:'function(ref){const el=this._lastAriaSnapshotForQuery.info.get(ref)?.element;if(!el?.isConnected)return;el.scrollIntoView({block:"center"});const r=el.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}}',
      arguments:[{value:args.target}], returnByValue:true});
    if (!reply.result.value) throw Error('Element is no longer available');
    const modifiers = (args.modifiers ?? []).reduce((value,k) => value | ({Alt:1,Control:2,Meta:4,Shift:8,ControlOrMeta:process.platform === 'darwin' ? 4 : 2}[k] ?? 0), 0);
    for (const type of ['mousePressed','mouseReleased'])
      await command(tab, 'Input.dispatchMouseEvent', {...reply.result.value, type, button:'left', clickCount:1, modifiers});
    return '### Result\nClicked';
  }
  async function create(url = 'about:blank') {
    if (url !== 'about:blank' && new URL(url).origin !== origin) throw Error('Expected fixture origin');
    const tab = await send('chrome.tabs.create', {url});
    tabs.set(tab.id, tab);
    active = tab.id;
    await details(tab, url);
  }
  async function call(name, args) {
    await (ready ??= connect());
    if (closed) throw Error('Extension disconnected');
    if (name === 'browser_navigate') {
      if (new URL(args.url).origin !== origin) throw Error('Expected fixture URL');
      if (!tabs.size) await create();
      const selected = tabs.get(active);
      selected.navigating = args.url;
      try {
        await command(selected, 'Page.navigate', {url:args.url});
        await details(selected, args.url);
        return await snapshot(selected);
      } catch (error) {
        if (tabs.has(selected.id) && /detach|closed/i.test(error.message))
          await new Promise(done => setTimeout(done, 100));
        if (tabs.has(selected.id)) throw error;
        if (!tabs.size) throw Error('The selected tab was detached. ' + detached);
        return '### Page\n- Page URL: ' + tabs.get(active).url;
      } finally { delete selected.navigating; }
    }
    if (name === 'browser_snapshot') return snapshot(tabs.get(active));
    if (name === 'browser_take_screenshot') {
      const tab = tabs.get(active);
      await details(tab);
      if (new URL(tab.url).origin !== origin) throw Error('Expected fixture origin');
      const {data} = await command(tab, 'Page.captureScreenshot', {format:'png'});
      return {content:[{type:'text', text:'### Ran Playwright code\n```js\nawait page.screenshot();\n```'},
        {type:'image', mimeType:'image/png', data}]};
    }
    if (name === 'browser_click') return click(tabs.get(active), args);
    if (name !== 'browser_tabs') throw Error('Unsupported extension tool: ' + name);
    if (args.action === 'new') await create(args.url);
    else if (args.action === 'select' || args.action === 'close') {
      const tab = [...tabs.values()][args.index];
      if (!tab) throw Error('Invalid tab index');
      if (args.action === 'select') active = tab.id;
      else { tab.closing = true; await send('chrome.tabs.remove', tab.id); }
    } else if (args.action !== 'list') throw Error('Expected tab action');
    if (!tabs.size) await create();
    await Promise.all([...tabs.values()].map(tab => details(tab)));
    return '### Result\n' + [...tabs.values()].map(({id,title,url}, i) =>
      '- ' + i + ': ' + (active === id ? '(current) ' : '') + '[' + title + '](' + url + ')').join('\n');
  }
  return {get closed() { return closed; }, close:async () => disconnect(), async callTool({name, arguments:args = {}}) {
    try {
      const reply = await call(name,args);
      if (typeof reply !== 'string') return reply;
      const events = notices.length ? '\n### Events\n' + notices.splice(0).join('\n') : '';
      return {content:[{type:'text', text:reply + events}]};
    }
    catch (error) { return {isError:true,content:[{type:'text',text:'### Error\n' + error.message}]}; }
  }};
}
