import { EventEmitter } from 'node:events';

function checkListener(listener) {
  if (typeof listener !== 'function')
    throw new TypeError('The "listener" argument must be of type Function. Received type ' + typeof listener);
}

// Keep Node's listener storage, ordering, once wrappers and meta-events. Track
// async work per dispatch, since a callback can run again before it settles.
export class ClientEventEmitter extends EventEmitter {
  #running = new Set();

  on(name, listener) {
    checkListener(listener);
    return super.on(name, listener);
  }

  removeListener(name, listener) {
    checkListener(listener);
    return super.removeListener(name, listener);
  }

  setMaxListeners(n) {
    if (typeof n !== 'number' || n < 0 || Number.isNaN(n))
      throw new RangeError('The value of "n" is out of range. It must be a non-negative number.');
    return super.setMaxListeners(n);
  }

  emit(name, ...args) {
    const listeners = this.rawListeners(name);
    if (!listeners.length) return name === 'error' ? super.emit(name, ...args) : false;
    for (const listener of listeners) {
      try {
        const result = listener.apply(this, args);
        const then = result?.then;
        if (typeof then === 'function') this.#track(name, result, then);
      } catch (error) {
        this.#report(name, error);
      }
    }
    return true;
  }

  #track(name, result, then) {
    // Read a thenable's getter only once, including for promises from a
    // different JavaScript realm. Preserve the receiver of the captured method.
    const promise = new Promise((resolve, reject) => Reflect.apply(then, result, [resolve, reject]));
    const entry = {name, promise, handled:false};
    this.#running.add(entry);
    promise.then(() => this.#running.delete(entry), error => {
      this.#running.delete(entry);
      if (!entry.handled) this.#report(name, error);
    });
  }

  #report(name, error) {
    if (name === 'error' || !this.listenerCount('error')) throw error;
    this.emit('error', error);
  }

  removeAllListeners(name, {behavior = 'default'} = {}) {
    if (!['default', 'wait', 'ignoreErrors'].includes(behavior)) throw TypeError('Invalid listener removal behavior');
    if (name === undefined) super.removeAllListeners();
    else super.removeAllListeners(name);
    if (behavior === 'default') return this;
    const pending = [];
    for (const entry of this.#running) {
      if (name !== undefined && entry.name !== name) continue;
      entry.handled = true;
      if (behavior === 'ignoreErrors') this.#running.delete(entry);
      else pending.push(entry.promise);
    }
    if (behavior === 'ignoreErrors') return Promise.resolve();
    return Promise.allSettled(pending).then(results => {
      const rejected = results.find(item => item.status === 'rejected');
      if (rejected) throw rejected.reason;
    });
  }
}

ClientEventEmitter.prototype.addListener = ClientEventEmitter.prototype.on;
ClientEventEmitter.prototype.off = ClientEventEmitter.prototype.removeListener;
