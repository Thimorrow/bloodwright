// Coordinates the clients of launchServer({_sharedBrowser:true}).
//
// Every client keeps its own CDP connection, so Chromium itself separates or
// chains init scripts, bindings, request interception and emulation by
// session. This relay adds only what the browser cannot know: which contexts
// exist, who holds an exclusive feature, and what to undo when a client goes.
// Clients talk to it with "Blood." methods on their browser session.

const CLEANUP_TIMEOUT = 1000;
const CACHED_FRAME = -1;
const FIRST_ID = 2 ** 30;

export class SharedBrowser {
  #open;
  #info;
  #clients = new Set();
  #contexts = new Map();
  #viewports = new Map();
  #frames = new Map();
  #locks = new Map();
  // Paused requests which several clients intercept, by target and network ID.
  #chains = new Map();
  #nextId = FIRST_ID;

  constructor(open, info = {}) {
    this.#open = open;
    this.#info = info;
  }

  // The default context of a persistent browser exists before any client.
  addContext(id, settings) { this.#contexts.set(id, {...settings, persistent:true}); }

  open = (deliver, closed) => {
    const client = {deliver, control:undefined, sessions:new Map(), cleanups:new Map(), disposals:new Map(),
      evaluations:new Map(), offers:new Map(), acknowledged:new Map(), left:false};
    this.#clients.add(client);
    const upstream = client.upstream = this.#open(text => this.#fromBrowser(client, text), () => {
      if (client.finishLeave) void this.#forget(client).finally(client.finishLeave);
      else {
        void this.#forget(client);
        closed();
      }
    });
    return {
      send:text => this.#fromClient(client, text),
      close:() => { void this.#leave(client); },
    };
  };

  #emit(client, method, params) {
    if (client.control !== undefined && !client.left)
      client.deliver(JSON.stringify({method, params, sessionId:client.control}));
  }
  #broadcast(sender, method, params) {
    for (const client of this.#clients) if (client !== sender) this.#emit(client, method, params);
  }
  // The same target has another session ID for each client.
  #broadcastPage(sender, target, method, params) {
    for (const client of this.#clients) {
      if (client === sender) continue;
      const pages = [...client.sessions].filter(([, info]) => info.target === target).map(([id]) => id);
      if (pages.length) this.#emit(client, method, {...params, pages});
    }
  }

  #fromBrowser(client, text) {
    // Most messages pass through unread. Method names never contain escapes.
    const interesting = client.disposals.size || client.evaluations.size || text.includes('"Target.attachedToTarget"') ||
      text.includes('"Target.detachedFromTarget"') || text.includes('"Page.screencastFrame"') || text.includes('"Fetch.requestPaused"');
    if (!interesting) { if (!client.left) client.deliver(text); return; }
    const {id, method, params, error, sessionId} = JSON.parse(text);
    if (id !== undefined) {
      const done = client.evaluations.get(id);
      if (done) { client.evaluations.delete(id); return done(); }
      const context = client.disposals.get(id);
      if (context !== undefined) {
        client.disposals.delete(id);
        if (!error) this.#removeContext(client, context);
      }
    } else if (method === 'Target.attachedToTarget') {
      const {type, targetId, browserContextId} = params.targetInfo;
      client.sessions.set(params.sessionId, {type, target:targetId, context:browserContextId});
      if (!client.left) client.deliver(text);
      const size = type === 'page' && this.#viewports.get(targetId);
      if (size) this.#emit(client, 'Blood.viewportChanged', {pages:[params.sessionId], size});
      return;
    } else if (method === 'Target.detachedFromTarget') {
      const info = client.sessions.get(params.sessionId);
      client.sessions.delete(params.sessionId);
      this.#stopCast(client, params.sessionId, info?.target);
      this.#withdraw(client, params.sessionId);
      if (info?.type === 'page' && ![...this.#clients].some(other => [...other.sessions.values()].some(s => s.target === info.target)))
        this.#forgetTarget(info.target);
    } else if (method === 'Page.screencastFrame') {
      const target = client.sessions.get(sessionId)?.target;
      if (target && this.#frames.has(target)) this.#frames.get(target).last = params;
    } else if (method === 'Fetch.requestPaused' && this.#paused(client, sessionId, params)) return;
    if (!client.left) client.deliver(text);
  }

  #fromClient(client, text) {
    if (client.left) return;
    const message = JSON.parse(text);
    const {id, method, params = {}, sessionId} = message;
    const reply = (result = {}) => { if (!client.left || method === 'Blood.leave') client.deliver(JSON.stringify({id, sessionId, result})); };
    if (typeof method === 'string' && method.startsWith('Blood.')) {
      const refuse = error => { if (!client.left) client.deliver(JSON.stringify({id, sessionId, error:{code:-32000, message:error.message}})); };
      return void Promise.resolve().then(() => this.#command(client, method.slice(6), params, sessionId)).then(reply, refuse);
    }
    if (method === 'Emulation.setDeviceMetricsOverride' && client.sessions.get(sessionId)?.type === 'page')
      client.sessions.get(sessionId).metrics = params;
    if (method === 'Emulation.clearDeviceMetricsOverride' && client.sessions.has(sessionId))
      delete client.sessions.get(sessionId).metrics;
    if (method === 'Target.createBrowserContext' && params.disposeOnDetach) {
      // The context stays for the other clients, and for later ones.
      delete params.disposeOnDetach;
      return client.upstream.send(JSON.stringify(message));
    }
    if (method === 'Target.disposeBrowserContext') client.disposals.set(id, params.browserContextId);
    if (method === 'Fetch.enable' && client.sessions.has(sessionId)) client.sessions.get(sessionId).fetch = true;
    if (method === 'Fetch.disable' && client.sessions.has(sessionId)) {
      client.sessions.get(sessionId).fetch = false;
      this.#withdraw(client, sessionId);
    }
    const offer = client.offers.get(params.requestId);
    if (offer && typeof method === 'string' && method.startsWith('Fetch.')) return this.#decide(client, offer, method, params, reply, message);
    if (method === 'Page.startScreencast') this.#startCast(client, sessionId);
    if (method === 'Page.stopScreencast') this.#stopCast(client, sessionId, client.sessions.get(sessionId)?.target);
    if (method === 'Page.screencastFrameAck' && params.sessionId === CACHED_FRAME) return reply();
    client.upstream.send(text);
  }

  // The browser sends the next frame only after a repaint.
  #startCast(client, session) {
    const target = client.sessions.get(session)?.target;
    if (!target) return;
    const frames = this.#frames.get(target) ?? {active:new Set(), last:undefined};
    this.#frames.set(target, frames);
    frames.active.add(session);
    if (frames.last) client.deliver(JSON.stringify({method:'Page.screencastFrame',
      params:{...frames.last, sessionId:CACHED_FRAME}, sessionId:session}));
  }
  #stopCast(client, session, target) {
    const frames = target && this.#frames.get(target);
    if (frames?.active.delete(session) && !frames.active.size) this.#frames.delete(target);
  }

  // A command of the relay itself on a session of this client.
  #request(client, sessionId, method, params, timeout) {
    const id = this.#nextId++;
    return new Promise(resolve => {
      const timer = timeout && setTimeout(() => {
        client.evaluations.delete(id);
        resolve();
      }, timeout);
      client.evaluations.set(id, () => { clearTimeout(timer); resolve(); });
      client.upstream.send(JSON.stringify({id, sessionId, method, params}));
    });
  }

  // Chromium asks the newest session first. Playwright's routes run in the
  // order in which the clients joined. Take the first pause, offer it to one
  // client after the other, and let the browser continue once they are done.
  #paused(client, session, params) {
    const target = client.sessions.get(session)?.target;
    if (target === undefined || params.networkId === undefined || params.responseStatusCode !== undefined || params.responseErrorReason) return false;
    const key = target + ' ' + params.networkId;
    const known = this.#chains.get(key);
    if (known && known.session !== session) {
      // The request went on to the next session. Its client has already decided,
      // unless the one holding the request left in the meantime.
      if (!known.orphaned) {
        void this.#request(client, session, 'Fetch.continueRequest', {requestId:params.requestId});
        return true;
      }
      Object.assign(known, {client, session, requestId:params.requestId, orphaned:false});
      if (known.outcome) this.#finish(known, known.outcome);
      return true;
    }
    const order = [];
    for (const other of this.#clients) {
      if (other.left) continue;
      const entry = [...other.sessions].find(([, info]) => info.target === target && info.fetch);
      if (entry) order.push({client:other, session:entry[0]});
    }
    if (order.length < 2 || !order.some(entry => entry.session === session)) return false;
    const chain = {key, target, client, session, requestId:params.requestId, params, order, overrides:{}, offer:undefined, outcome:undefined, orphaned:false};
    this.#chains.set(key, chain);
    this.#offer(chain);
    return true;
  }
  #offer(chain) {
    const {order, params, overrides} = chain;
    for (;;) {
      const next = order.shift();
      if (!next) return this.#finish(chain, {method:'Fetch.continueRequest', params:overrides});
      if (next.client.left || !next.client.sessions.get(next.session)?.fetch) continue;
      const requestId = 'shared-' + this.#nextId++;
      const {headers, postData, ...changed} = overrides;
      const request = {...params.request, ...changed};
      if (headers) request.headers = Object.fromEntries(headers.map(({name, value}) => [name, value]));
      if (postData !== undefined) Object.assign(request, {postData:Buffer.from(postData, 'base64').toString(), hasPostData:true, postDataEntries:[{bytes:postData}]});
      chain.offer = {chain, requestId, ...next};
      next.client.offers.set(requestId, chain.offer);
      next.client.deliver(JSON.stringify({method:'Fetch.requestPaused', sessionId:next.session, params:{...params, request, requestId}}));
      return;
    }
  }
  #decide(client, offer, method, params, reply, message) {
    const {chain, requestId} = offer;
    if (method === 'Fetch.continueRequest') {
      client.offers.delete(requestId);
      const {requestId:_, ...overrides} = params;
      Object.assign(chain.overrides, overrides);
      reply();
      this.#offer(chain);
    } else if (method === 'Fetch.fulfillRequest' || method === 'Fetch.failRequest') {
      client.offers.delete(requestId);
      reply();
      this.#finish(chain, {method, params});
    } else client.upstream.send(JSON.stringify(message));
  }
  #finish(chain, outcome) {
    chain.offer = undefined;
    chain.outcome = outcome;
    if (chain.orphaned) return;
    void this.#request(chain.client, chain.session, outcome.method, {...outcome.params, requestId:chain.requestId});
    // A continued request still visits the other sessions.
    if (outcome.method !== 'Fetch.continueRequest') this.#chains.delete(chain.key);
    else if (this.#chains.size > 1000) this.#chains.delete(this.#chains.keys().next().value);
  }
  // This session no longer decides. Skip it, and note the requests it held.
  #withdraw(client, session) {
    for (const chain of [...this.#chains.values()]) {
      if (chain.session === session && !chain.orphaned) {
        // The browser passes the request on, or drops it with its page.
        if (chain.outcome) this.#chains.delete(chain.key); else chain.orphaned = true;
      }
      if (chain.offer?.session !== session) continue;
      client.offers.delete(chain.offer.requestId);
      this.#offer(chain);
    }
  }

  #command(client, method, params, sessionId) {
    if (method === 'hello') {
      client.control = sessionId;
      return {...this.#info, shared:true, viewports:Object.fromEntries(this.#viewports), contexts:[...this.#contexts].map(([id, settings]) => ({id, settings}))};
    }
    if (client.control === undefined || sessionId !== client.control) throw Error('Expected Blood.hello first');
    const target = () => {
      const info = client.sessions.get(params.page);
      if (!info) throw Error('Unknown or closed page');
      return info.target;
    };
    switch (method) {
      case 'leave': {
        // Keep the control channel open until Chromium has detached the page
        // sessions and acknowledged the survivors' viewport overrides.
        return new Promise(resolve => {
          if (client.left) return resolve();
          client.finishLeave = resolve;
          void this.#leave(client);
        });
      }
      case 'shareContext': return this.#shareContext(client, params);
      case 'contextReady': {
        client.acknowledged.get(params.id)?.();
        client.acknowledged.delete(params.id);
        return;
      }
      case 'setViewport': {
        const id = target();
        this.#viewports.set(id, params.size);
        return this.#broadcastPage(client, id, 'Blood.viewportChanged', {size:params.size});
      }
      // Features which only one client can use at a time.
      case 'acquire': {
        const key = JSON.stringify([params.name, params.page === undefined ? params.context : target()]);
        const owner = this.#locks.get(key);
        if (owner !== undefined && owner !== client) return {acquired:false};
        this.#locks.set(key, client);
        return {acquired:true, fresh:owner === undefined};
      }
      case 'release': {
        const key = JSON.stringify([params.name, params.page === undefined ? params.context : target()]);
        if (this.#locks.get(key) === client) this.#locks.delete(key);
        return;
      }
      // Runs in the main world of the page, or of all pages of the context,
      // once this client has gone. No expression removes an earlier one.
      case 'onLeave': {
        const {key, expression, page, context} = params;
        if (expression === undefined) client.cleanups.delete(key);
        else client.cleanups.set(key, {expression, context, target:page === undefined ? undefined : target()});
        return;
      }
    }
    throw Error('Unknown method Blood.' + method);
  }

  // Resolves once every other client knows the context. Otherwise its first
  // page could reach a client which cannot tell where the page belongs.
  async #shareContext(client, {id, settings}) {
    if (typeof id !== 'string' || !id || this.#contexts.has(id)) throw Error('Expected a new context');
    this.#contexts.set(id, settings);
    const others = [...this.#clients].filter(other => other !== client && other.control !== undefined && !other.left);
    const ready = others.map(other => new Promise(resolve => other.acknowledged.set(id, resolve)));
    for (const other of others) this.#emit(other, 'Blood.contextCreated', {id, settings});
    let timer;
    await Promise.race([Promise.all(ready), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    clearTimeout(timer);
  }

  #removeContext(sender, id) {
    if (!this.#contexts.delete(id)) return;
    for (const key of [...this.#locks.keys()]) if (JSON.parse(key)[1] === id) this.#locks.delete(key);
    this.#broadcast(sender, 'Blood.contextClosed', {id});
  }
  #forgetTarget(target) {
    this.#viewports.delete(target);
    this.#frames.delete(target);
    for (const [key, chain] of [...this.#chains]) if (chain.target === target) this.#chains.delete(key);
    for (const key of [...this.#locks.keys()]) if (JSON.parse(key)[1] === target) this.#locks.delete(key);
  }

  // Undo page state while the connection which made it is still open.
  async #leave(client) {
    if (client.left) return;
    client.left = true;
    for (const resolve of client.acknowledged.values()) resolve();
    const pending = [];
    for (const [session, {type, target, context}] of client.sessions) {
      if (type !== 'page' && type !== 'iframe') continue;
      for (const cleanup of client.cleanups.values()) {
        if (cleanup.target === undefined ? cleanup.context !== context : cleanup.target !== target) continue;
        pending.push(this.#request(client, session, 'Runtime.evaluate', {expression:cleanup.expression}));
      }
    }
    let timer;
    if (pending.length)
      await Promise.race([Promise.all(pending), new Promise(resolve => { timer = setTimeout(resolve, CLEANUP_TIMEOUT); })]);
    clearTimeout(timer);
    client.upstream.close();
  }

  // The browser connection has ended, and with it all session state.
  async #forget(client) {
    if (!this.#clients.delete(client)) return;
    client.left = true;
    for (const resolve of client.acknowledged.values()) resolve();
    for (const [session, info] of client.sessions) {
      info.fetch = false;
      this.#stopCast(client, session, info.target);
      this.#withdraw(client, session);
    }
    for (const [key, owner] of [...this.#locks]) if (owner === client) this.#locks.delete(key);
    const targets = new Set([...client.sessions.values()].filter(info => info.metrics).map(info => info.target));
    const pending = [];
    for (const other of this.#clients) {
      if (other.left) continue;
      for (const [session, info] of other.sessions) {
        if (!info.metrics || !targets.delete(info.target)) continue;
        // Chromium can drop the override on detach while the surviving session still caches it.
        pending.push(this.#request(other, session, 'Emulation.clearDeviceMetricsOverride', {}, CLEANUP_TIMEOUT));
        pending.push(this.#request(other, session, 'Emulation.setDeviceMetricsOverride', info.metrics, CLEANUP_TIMEOUT));
      }
    }
    this.#broadcast(client, 'Blood.clientLeft', {});
    await Promise.all(pending);
  }
}

// Other servers only describe themselves. All else goes to the browser.
export function describeServer(open, info) {
  return (deliver, closed, connection) => {
    const upstream = open(deliver, closed, connection);
    return {
      send(text) {
        if (text.includes('"Blood.hello"')) {
          const {id, method, sessionId} = JSON.parse(text);
          if (method === 'Blood.hello') return deliver(JSON.stringify({id, sessionId, result:info}));
        }
        upstream.send(text);
      },
      close:() => upstream.close(),
    };
  };
}
