import { JSHandle, encodeFunctionOrExpression, remoteValue, parseResult, serializeArgument, toThrownError } from './handles.js';

const closedMessage = 'Target page, context or browser has been closed';

// Drop the transport callback on termination, including when a caller
// keeps the Worker object for its URL or close event.
export class WorkerChannel {
  constructor(request, id) { this.request = request; this.id = id; }
  send(method, value) { return this.request(method, this.id, value); }
}

class Worker {
  #url;
  #page;
  #channel;
  #starting;
  #ready;
  #nextRemote = 0;
  #remotes = new Map();

  constructor(page, request, {id, url}, installEvents) {
    this.#channel = new WorkerChannel(request, id);
    this.#url = url;
    this.#page = page;
    installEvents(this, () => page._listen());
    const waitForEvent = this.waitForEvent;
    this.waitForEvent = (name, options) => !this.#channel
      ? Promise.reject(Error(closedMessage))
      : waitForEvent(name, options);
  }

  get _timeout() { return this.#page._timeout ?? this.#page._context._timeout; }
  url() { return this.#url; }

  #isClosed() { return !this.#channel || this.#page._closing || this.#page.isClosed(); }

  async #send(method, value) {
    if (this.#isClosed()) throw Error(closedMessage);
    try {
      return JSON.parse(await this.#channel.send(method, value));
    } catch (error) {
      if (this.#isClosed()) throw Error(closedMessage);
      throw error;
    }
  }

  // Startup may take multiple pump turns. Preserve submission order, but let
  // later evaluations run while an earlier one awaits a promise in the worker.
  async #ticket(method, value) {
    for (;;) {
      const {id} = await this.#send(method, value);
      if (id !== undefined) return JSON.stringify({id});
    }
  }

  async #finish(ticket) {
    for (;;) {
      const result = await this.#send('worker.poll', ticket);
      if (result.pending) continue;
      if (result.ok === undefined && typeof result.error === 'string') throw Error(result.error);
      if (!result.ok) throw toThrownError(result.error);
      return result;
    }
  }

  async #start(op, payload, objectId) {
    if (this.#starting) await this.#starting;
    this.#ready ??= this.#ticket('worker.init', '').then(ticket => this.#finish(ticket));
    await this.#ready;
    return this.#ticket('worker.evaluate', JSON.stringify({op, payload, objectId}));
  }

  async #invoke(op, payload, objectId) {
    const submission = this.#start(op, payload, objectId);
    this.#starting = submission.catch(() => {});
    return this.#finish(await submission);
  }

  #handleRequest = async (op, selector, payload) => {
    if (this.#isClosed()) throw Error(closedMessage);
    for (const [, id] of payload.matchAll(/"(?:id|h)":"(c:\d+:)"/g)) {
      const remote = this.#remotes.get(id);
      if (remote) {
        await this.#invoke('handle.adopt', JSON.stringify({id, wire:remote.wire}), remote.objectId);
        this.#remotes.delete(id);
      }
    }
    return JSON.stringify(await this.#invoke(op, payload));
  };

  _remoteHandle(remote, preview) {
    const id = 'c:' + ++this.#nextRemote + ':';
    this.#remotes.set(id, remote.objectId ? {objectId:remote.objectId} : {wire:serializeArgument(remoteValue(remote), this)});
    return new JSHandle(this, this.#handleRequest, {id, preview});
  }

  async #evaluate(fn, arg, handle) {
    if (this.#isClosed()) throw Error(closedMessage);
    const payload = encodeFunctionOrExpression(fn, true);
    if (arg !== undefined) payload.arg = serializeArgument(arg, this);
    const op = handle ? 'handle.evaluateHandle' : 'handle.evaluate';
    const result = JSON.parse(await this.#handleRequest(op, '', JSON.stringify(payload)));
    return handle ? new JSHandle(this, this.#handleRequest, result.handle) : parseResult(result.value);
  }

  async evaluate(fn, arg) {
    if (arguments.length > 2) throw Error('Too many arguments. Wrap arguments in an object.');
    return this.#evaluate(fn, arg, false);
  }

  async evaluateHandle(fn, arg) {
    if (arguments.length > 2) throw Error('Too many arguments. Wrap arguments in an object.');
    return this.#evaluate(fn, arg, true);
  }

  isClosed() { return this.#isClosed(); }

  _close() {
    this.#channel = undefined;
    this.#remotes.clear();
    this._emit('close', this);
  }
}

export function installWorkers(page, request, installEvents) {
  const workers = new Map();
  let tracking = false;
  page.workers = () => {
    tracking = true;
    page._listen();
    return [...workers.values()];
  };
  return {
    active: () => tracking || [...workers.values()].some(worker => worker._eventNames().length),
    get: id => workers.get(id),
    created(id, url) {
      if (workers.has(id)) return;
      const worker = new Worker(page, request, {id, url}, installEvents);
      workers.set(id, worker);
      page._emit('worker', worker);
    },
    removed(id) {
      const worker = workers.get(id);
      if (!workers.delete(id)) return;
      worker._close();
    },
    close() {
      const closing = [...workers.values()];
      workers.clear();
      for (const worker of closing) worker._close();
    },
  };
}
