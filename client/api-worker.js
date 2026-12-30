import { TimeoutError } from './errors.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

// Each driver process serves one command at a time. Requests in flight at the
// same time use separate processes, so killing one aborts exactly one request.
const MAX_WORKERS = 32;
const MAX_IDLE_WORKERS = 4;
const pools = new Map();

const NODE_CODES = { connection_reset: 'ECONNRESET' };

class ApiWorker {
  #child;
  #exited;
  #pending;
  #failure;
  #shuttingDown = false;
  #curl;
  #nextId = 1;

  constructor(driverPath) {
    const child = this.#child = spawn(driverPath, [], { stdio: ['pipe', 'pipe', 'inherit'], keepStdio: true });
    this.#exited = new Promise(resolve => {
      child.once('close', (code, signal) => {
        this.#fail(new Error(`Blood API driver exited (${signal || code})`));
        resolve();
      });
      child.once('error', resolve);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    for (const stream of [child, child.stdin, lines])
      stream.on('error', error => this.#fail(error));
    lines.on('line', line => this.#receive(line));
    lines.on('close', () => this.#fail(new Error('Blood API driver closed stdout unexpectedly')));
  }

  get failed() { return !!this.#failure; }

  async ready() { await once(this.#child, 'spawn'); }

  async send(method, { context = '', payload = '', lookup, onResponseError } = {}) {
    if (this.#failure) throw this.#failure;
    if (this.#pending) throw new Error('Blood API driver is busy');
    const id = String(this.#nextId++);
    const reply = Promise.withResolvers();
    this.#pending = { id, method, lookup, onResponseError, ...reply };
    this.#write({ id, method, context, payload });
    return reply.promise;
  }

  #write(message) {
    this.#child.stdin.write(JSON.stringify(message) + '\n', error => { if (error) this.#fail(error); });
  }

  #receive(line) {
    const pending = this.#pending;
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      return this.#fail(new Error('Invalid JSON from Blood API driver'));
    }
    if (pending && response?.event === 'child') {
      this.#curl = response.pid;
      return;
    }
    if (pending?.lookup && response?.event === 'lookup')
      return void this.#lookup(pending.lookup, response.host);
    if (!pending || response?.id !== pending.id || typeof response.ok !== 'boolean')
      return this.#fail(new Error('Invalid or out-of-order response from Blood API driver'));
    this.#pending = undefined;
    this.#curl = undefined;
    if (response.ok)
      return pending.resolve(response.value);
    let message = `${pending.method}: ${response.error || 'Unknown error'}`;
    if (response.code === 'http_status' && response.bodyPreviewBase64) {
      let preview = Buffer.from(response.bodyPreviewBase64, 'base64').toString('utf8');
      if (preview.length > 1000)
        preview = preview.slice(0, 997) + '...';
      message += `\nResponse text:\n${preview}`;
    }
    const error = response.code === 'timeout' ? new TimeoutError(message) : new Error(message);
    if (typeof response.code === 'string')
      error.code = NODE_CODES[response.code] ?? response.code;
    if (response.response && pending.onResponseError) {
      try { pending.onResponseError(response.response); }
      catch (cause) { error.cause = cause; }
    }
    pending.reject(error);
  }

  async #lookup(lookup, host) {
    let answer;
    try {
      answer = { addresses: Array.from(await lookup(host), entry => entry.address) };
    } catch (error) {
      answer = { error: String(error?.message || error) };
    }
    if (!this.#failure) this.#write(answer);
  }

  #fail(error) {
    if (this.#failure || this.#shuttingDown) return;
    this.#failure = error;
    this.#pending?.reject(error);
    this.#pending = undefined;
    if (this.#curl) {
      try { process.kill(this.#curl, 'SIGKILL'); } catch { /* curl has already exited */ }
    }
    if (this.#child.exitCode === null && this.#child.signalCode === null)
      this.#child.kill('SIGKILL');
  }

  abort(error) { this.#fail(error); }

  // An idle worker must not keep a script alive when its context was never
  // disposed. The driver exits when its stdin closes.
  hold(active) {
    for (const handle of [this.#child, this.#child.stdin, this.#child.stdout])
      active ? handle.ref() : handle.unref();
  }

  async close() {
    if (!this.#failure) {
      const timer = setTimeout(() => this.#child.kill('SIGKILL'), 5_000);
      try {
        await this.send('shutdown');
        this.#shuttingDown = true;
        this.#child.stdin.end();
        await this.#exited;
      } catch (error) {
        this.#fail(error);
      } finally {
        clearTimeout(timer);
      }
    }
    await this.#exited;
  }
}

class WorkerPool {
  #driverPath;
  #refs = 0;
  #idle = [];
  #count = 0;
  #waiting = [];

  constructor(driverPath) { this.#driverPath = driverPath; }

  addRef() { this.#refs++; }

  async releaseRef() {
    if (--this.#refs > 0) return;
    if (pools.get(this.#driverPath) === this) pools.delete(this.#driverPath);
    await Promise.all(this.#idle.splice(0).map(worker => this.#retire(worker)));
  }

  async lease() {
    while (!this.#idle.length && this.#count >= MAX_WORKERS)
      await new Promise(resolve => this.#waiting.push(resolve));
    const idle = this.#idle.pop();
    if (idle && !idle.failed) {
      idle.hold(true);
      return idle;
    }
    if (idle) this.#count--;
    this.#count++;
    const worker = new ApiWorker(this.#driverPath);
    try {
      await worker.ready();
      return worker;
    } catch (error) {
      this.#count--;
      this.#waiting.shift()?.();
      throw error;
    }
  }

  async release(worker) {
    if (!worker.failed && this.#refs > 0 && this.#idle.length < MAX_IDLE_WORKERS) {
      worker.hold(false);
      this.#idle.push(worker);
    } else {
      await this.#retire(worker);
    }
    this.#waiting.shift()?.();
  }

  async #retire(worker) {
    this.#count--;
    worker.hold(true);
    await worker.close();
  }
}

export function acquirePool(driverPath) {
  let pool = pools.get(driverPath);
  if (!pool) pools.set(driverPath, pool = new WorkerPool(driverPath));
  pool.addRef();
  return pool;
}
