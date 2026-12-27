import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installEvents } from '../events.js';
import { installServiceWorkers, ServiceWorker } from '../service-workers.js';

function createMockContext(env = {}) {
  const pages = [];
  const calls = [];
  let closed = false;
  const context = {
    _timeout: 2000,
    _driver: {
      engine: 'chromium',
      backgroundEvents: fn => fn(),
    },
    isClosed: () => closed,
    pages: () => pages,
    _close() {
      closed = true;
      sw._emit;
      this._emit('close', this);
    },
  };
  installEvents(context);
  const requests = new Map();
  let nextTicket = 1;
  const driverRequest = async (method, selector, value) => {
    calls.push({method, selector, value});
    if (method === 'sw.init') {
      return JSON.stringify({pending: true, id: nextTicket++});
    }
    if (method === 'sw.evaluate') {
      const payload = JSON.parse(value);
      const id = nextTicket++;
      requests.set(id, payload);
      return JSON.stringify({pending: true, id});
    }
    if (method === 'sw.poll') {
      const {id} = JSON.parse(value);
      const payload = requests.get(id);
      if (!payload) return JSON.stringify({ok: true});
      requests.delete(id);
      const inner = JSON.parse(payload.payload);
      if (inner.fn?.includes('throw')) {
        return JSON.stringify({ok: false, error: {e: {n: 'TypeError', m: 'boom', s: 'TypeError: boom'}}});
      }
      if (inner.fn === 'self.toString()') {
        return JSON.stringify({ok: true, value: '[object ServiceWorkerGlobalScope]'});
      }
      if (payload.op === 'handle.evaluateHandle') {
        return JSON.stringify({ok: true, handle: {id: 'h:1:', preview: '{value: 41}'}});
      }
      if (inner.arg !== undefined) {
        return JSON.stringify({ok: true, value: {echo: inner.arg}});
      }
      return JSON.stringify({ok: true, value: 42});
    }
    if (method === 'sw.body') {
      return 't' + Buffer.from('hello from sw').toString('utf8');
    }
    return '';
  };
  const sw = installServiceWorkers(context, driverRequest, installEvents, {env});
  return {context, sw, calls, pages, setClosed: v => { closed = v; }};
}

test('serviceWorkers tracks creation, deduplication, url, and close order before context close', async () => {
  const {context, sw, setClosed} = createMockContext();
  assert.deepEqual(context.serviceWorkers(), []);

  const events = [];
  context.on('serviceworker', worker => events.push(['serviceworker', worker.url()]));
  context.on('close', () => events.push(['context-close']));

  const worker1 = sw.created('sw-1', 'http://127.0.0.1:8080/sw.js');
  assert.ok(worker1 instanceof ServiceWorker);
  assert.equal(worker1.url(), 'http://127.0.0.1:8080/sw.js');
  assert.equal(worker1.context(), context);
  assert.equal(worker1.isClosed(), false);
  assert.equal(sw.get('sw-1'), worker1);
  // Duplicate creation must not re-emit or replace the instance.
  assert.equal(sw.created('sw-1', 'http://127.0.0.1:8080/sw.js'), worker1);
  assert.equal(context.serviceWorkers().length, 1);

  const worker2 = sw.created('sw-2', 'http://127.0.0.1:8081/sw.js');
  assert.deepEqual(context.serviceWorkers(), [worker1, worker2]);

  worker1.on('close', () => events.push(['worker1-close']));
  worker2.on('close', () => events.push(['worker2-close']));

  sw.removed('sw-1');
  assert.equal(worker1.isClosed(), true);
  assert.deepEqual(context.serviceWorkers(), [worker2]);
  await assert.rejects(worker1.evaluate('1'), /has been closed/);
  await assert.rejects(worker1.waitForEvent('console', {timeout: 0}), /has been closed/);

  // Simulate context._didClose(): close service workers before emitting context close.
  sw.close();
  setClosed(true);
  context._emit('close', context);

  assert.equal(worker2.isClosed(), true);
  assert.deepEqual(events, [
    ['serviceworker', 'http://127.0.0.1:8080/sw.js'],
    ['serviceworker', 'http://127.0.0.1:8081/sw.js'],
    ['worker1-close'],
    ['worker2-close'],
    ['context-close'],
  ]);
});

test('serviceWorker evaluates expressions, handles errors, and supports evaluateHandle', async () => {
  const {sw} = createMockContext();
  const worker = sw.created('sw-1', 'http://127.0.0.1:8080/sw.js');
  assert.equal(await worker.evaluate('self.toString()'), '[object ServiceWorkerGlobalScope]');
  assert.equal(await worker.evaluate(() => 42), 42);
  const handle = await worker.evaluateHandle(() => ({value: 41}));
  assert.equal(handle.toString(), '{value: 41}');
  await assert.rejects(worker.evaluate('throw new TypeError("boom")'), {name: 'TypeError', message: 'boom'});
  await assert.rejects(worker.evaluate(() => {}, 1, 2), /Too many arguments/);
});

test('serviceWorker network events expose request.serviceWorker(), throw on frame(), and return fromServiceWorker() = false', async () => {
  const {context, sw} = createMockContext();
  const worker = sw.created('sw-1', 'http://127.0.0.1:8080/sw.js');

  const seenRequests = [];
  const seenResponses = [];
  const finished = [];
  context.on('request', req => seenRequests.push(req));
  context.on('response', res => seenResponses.push(res));
  context.on('requestfinished', req => finished.push(req));

  sw.signal({
    name: 'request',
    serviceWorker: 'sw-1',
    resource: 'script',
    data: {
      requestId: 'r-1',
      timestamp: 1,
      wallTime: 1000,
      request: {url: 'http://127.0.0.1:8080/sw.js', method: 'GET', headers: {Accept: '*/*'}},
    },
  });
  sw.signal({
    name: 'response',
    serviceWorker: 'sw-1',
    data: {
      requestId: 'r-1',
      response: {status: 200, statusText: 'OK', headers: {'content-type': 'text/javascript'}},
    },
  });
  sw.signal({
    name: 'requestfinished',
    serviceWorker: 'sw-1',
    data: {requestId: 'r-1', timestamp: 2},
  });

  assert.equal(seenRequests.length, 1);
  assert.equal(seenResponses.length, 1);
  assert.equal(finished.length, 1);

  const req = seenRequests[0];
  assert.equal(req.url(), 'http://127.0.0.1:8080/sw.js');
  assert.equal(req.serviceWorker(), worker);
  assert.throws(() => req.frame(), /Service Worker requests do not have an associated frame/);
  // Also works when passed unbound as in expect(main.frame).toThrow().
  assert.throws(req.frame);
  assert.equal(req.resourceType(), 'script');

  const res = await req.response();
  assert.equal(res, seenResponses[0]);
  assert.equal(res.fromServiceWorker(), false);
  assert.equal(await res.text(), 'hello from sw');
});

test('routeRequest returns the same Request instance later emitted by request event', async () => {
  const {context, sw} = createMockContext();
  const worker = sw.created('sw-1', 'http://127.0.0.1:8080/sw.js');
  const seen = [];
  context.on('request', req => seen.push(req));

  const routed = sw.routeRequest('sw-1', {
    networkId: 'net-1',
    resource: 'fetch',
    url: 'http://127.0.0.1:8080/data.json',
    request: {url: 'http://127.0.0.1:8080/data.json', method: 'GET', headers: {}},
  });
  assert.equal(routed.serviceWorker(), worker);
  assert.throws(routed.frame);

  sw.signal({
    name: 'request',
    serviceWorker: 'sw-1',
    resource: 'fetch',
    data: {
      requestId: 'net-1',
      request: {url: 'http://127.0.0.1:8080/data.json', method: 'GET', headers: {}},
    },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0], routed);
});

test('PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK suppresses SW network events and disables driver network', async () => {
  const env = {PLAYWRIGHT_DISABLE_SERVICE_WORKER_NETWORK: '1'};
  const {context, sw, calls} = createMockContext(env);
  const seen = [];
  context.on('request', req => seen.push(req));

  sw.created('sw-1', 'http://127.0.0.1:8080/sw.js');
  await Promise.resolve();
  assert.ok(calls.some(c => c.method === 'sw.disableNetwork' && c.selector === 'sw-1'));

  sw.signal({
    name: 'request',
    serviceWorker: 'sw-1',
    resource: 'script',
    data: {
      requestId: 'r-1',
      request: {url: 'http://127.0.0.1:8080/sw.js', method: 'GET', headers: {}},
    },
  });
  assert.equal(seen.length, 0);
});

test('console events emit on worker, context, and only scope-matching pages', async () => {
  const {context, sw, pages} = createMockContext();
  const emptyEvents = [];
  const scopeEvents = [];
  const makePage = url => {
    const page = {url: () => url};
    installEvents(page);
    return page;
  };
  const emptyPage = makePage('http://127.0.0.1:8080/empty.html');
  const scopePage = makePage('http://127.0.0.1:8080/serviceworkers/empty/sw.html');
  emptyPage.on('console', m => emptyEvents.push(m));
  scopePage.on('console', m => scopeEvents.push(m));
  pages.push(emptyPage, scopePage);

  const worker = sw.created('sw-1', 'http://127.0.0.1:8080/serviceworkers/empty/sw.js');
  const workerEvents = [];
  const contextEvents = [];
  worker.on('console', m => workerEvents.push(m));
  context.on('console', m => contextEvents.push(m));

  sw.signal({
    name: 'console',
    serviceWorker: 'sw-1',
    data: {
      type: 'log',
      args: [{type: 'string', value: 'hello from service worker'}],
      timestamp: 123,
    },
  });

  assert.equal(workerEvents.length, 1);
  assert.equal(contextEvents.length, 1);
  assert.equal(scopeEvents.length, 1);
  assert.equal(emptyEvents.length, 0);
  assert.equal(workerEvents[0], scopeEvents[0]);
  assert.equal(workerEvents[0], contextEvents[0]);
  assert.equal(workerEvents[0].worker(), worker);
  assert.equal(workerEvents[0].text(), 'hello from service worker');
  assert.equal(workerEvents[0].type(), 'log');
});

test('requestfailed marks request failure and resolves response() to null', async () => {
  const {context, sw} = createMockContext();
  sw.created('sw-1', 'http://127.0.0.1:8080/sw.js');
  const failed = [];
  context.on('requestfailed', req => failed.push(req));
  sw.signal({
    name: 'request',
    serviceWorker: 'sw-1',
    resource: 'fetch',
    data: {
      requestId: 'r-fail',
      request: {url: 'http://127.0.0.1:8080/missing.txt', method: 'GET', headers: {}},
    },
  });
  sw.signal({
    name: 'requestfailed',
    serviceWorker: 'sw-1',
    data: {requestId: 'r-fail', errorText: 'net::ERR_INTERNET_DISCONNECTED'},
  });
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].failure(), {errorText: 'net::ERR_INTERNET_DISCONNECTED'});
  assert.equal(await failed[0].response(), null);
});
