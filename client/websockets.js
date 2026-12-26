// The driver can deliver creation and the first frame in one pipe read.
// Let each waiter's continuation install the next listener between events.
class WebSocket {
  #page;
  #url;
  #closed = false;
  #tail = Promise.resolve();

  constructor(page, url, installEvents) {
    this.#page = page;
    this.#url = url;
    installEvents(this, undefined, (name, fail) => {
      const closed = () => {
        if (page._closing) fail('Target page, context or browser has been closed');
        else if (name !== 'close') fail('Socket closed');
      };
      if (page._closing) return closed();
      if (this.#closed) return fail('Socket closed');
      const socketError = () => fail('Socket error');
      if (name !== 'socketerror') this.on('socketerror', socketError);
      this.on('close', closed);
      return () => {
        this.off('close', closed);
        this.off('socketerror', socketError);
      };
    });
  }

  get _timeout() { return this.#page._timeout ?? this.#page._context._timeout; }
  url() { return this.#url; }
  isClosed() { return this.#closed; }

  dispatch({type, opcode, payload, error}) {
    this.#tail = this.#tail.then(() => {
      if (this.#closed) return;
      if (type === 'close') {
        this.#closed = true;
        this._emit('close', this);
      } else if (type === 'socketerror') {
        if (!this.#page._closing) this._emit(type, error);
      } else {
        this._emit(type, {payload: opcode === 2 ? Buffer.from(payload, 'base64') : payload});
      }
    }).catch(err => { this.#page._eventFailure = err; });
  }
}

export function installWebSockets(page, installEvents) {
  const sockets = new Map();
  const handshakes = new Map();
  const observed = () => page.listenerCount('websocket') || page._context._hars?.size;

  // Juggler reports a rejected upgrade as an HTTP response followed by
  // CLOSE_ABNORMAL. Only successful connections get a webSocketOpened
  // with the network request ID. Keep failures scoped to the frame and URL.
  function matches(entry, request) {
    return !entry.opened && entry.frame === request.frame && entry.socket.url() === request.url;
  }

  function network({name, resource, data}) {
    if (!sockets.size && !observed()) return;
    const id = data.requestId;
    if (name === 'request' && resource === 'websocket') {
      handshakes.set(id, {frame:data.frameId, url:data.url.replace(/^http/, 'ws')});
      return;
    }
    const request = handshakes.get(id);
    if (!request) return;
    if (name === 'response' && data.status >= 400 && [...sockets.values()].some(entry => matches(entry, request))) {
      request.error = data.statusText + ': ' + data.status;
    } else if (!request.error && (name === 'response' || name === 'requestfinished' || name === 'requestfailed')) {
      handshakes.delete(id);
    }
  }

  function closeError(entry, fallback) {
    for (const [id, request] of handshakes) {
      if (request.error && matches(entry, request)) {
        handshakes.delete(id);
        return request.error;
      }
    }
    return fallback;
  }

  function signal(data) {
    const {id, type} = data;
    if (type === 'created') {
      if (!observed() || page._closing || sockets.has(id)) return;
      const socket = new WebSocket(page, data.url, installEvents);
      sockets.set(id, {socket, frame:data.frame});
      page._emit('websocket', socket);
      return;
    }
    const entry = sockets.get(id);
    if (!entry) return;
    if (type === 'opened') {
      entry.opened = true;
      return;
    }
    if (type === 'close') {
      sockets.delete(id);
      const error = closeError(entry, data.error);
      if (!sockets.size) handshakes.clear();
      if (error) entry.socket.dispatch({type:'socketerror', error});
    }
    entry.socket.dispatch(data);
  }

  function close(frame) {
    for (const [id, entry] of sockets) {
      if (frame && entry.frame !== frame) continue;
      sockets.delete(id);
      entry.socket.dispatch({type:'close'});
    }
    for (const [id, request] of handshakes) {
      if (!frame || request.frame === frame) handshakes.delete(id);
    }
  }

  return {signal, network, close, active:() => sockets.size > 0};
}
