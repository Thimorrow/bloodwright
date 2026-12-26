// The pinned event specs exercise the same implementation as the client.
export { ClientEventEmitter as clientEventEmitter } from '../client/event-emitter.js';

class ManualPromise extends Promise {
  static get [Symbol.species]() { return Promise; }
  constructor() {
    let fulfill, fail;
    super((resolve, reject) => { fulfill = resolve; fail = reject; });
    this.resolve = fulfill;
    this.reject = fail;
  }
}

export const iso = { ManualPromise };
