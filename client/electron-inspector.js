import { once } from 'node:events';

class MainHandle {
  constructor(inspector, remote) {
    this.inspector = inspector;
    this.remote = remote;
  }
  argument(inspector) {
    if (this.disposed || inspector !== this.inspector) throw Error('Invalid Electron handle');
    const {objectId, value, unserializableValue} = this.remote;
    return {objectId, value, unserializableValue};
  }
  evaluate(fn, arg) { return this.inspector.call(fn, this, arg); }
  jsonValue() { return this.evaluate(value => value); }
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.remote.objectId) await this.inspector.send('Runtime.releaseObject', {objectId:this.remote.objectId});
  }
}

function preview(arg) {
  if (arg.preview?.type === 'object' && arg.description === 'Object') {
    const fields = arg.preview.properties.map(p => p.name + ': ' + p.value);
    if (arg.preview.overflow) fields.push('…');
    return '{' + fields.join(', ') + '}';
  }
  return String(arg.description ?? arg.value);
}

export class ElectronInspector {
  #pending = new Map();
  #id = 0;
  async connect(url) {
    const socket = this.socket = new WebSocket(url);
    socket.onclose = () => {
      for (const {reject} of this.#pending.values()) reject(Object.assign(Error('Electron inspector closed'), {code:'INSPECTOR_CLOSED'}));
      this.#pending.clear();
    };
    socket.onmessage = ({data}) => {
      const {id, result, error, method, params} = JSON.parse(data);
      if (method === 'Runtime.consoleAPICalled') {
        const handles = params.args.map(arg => new MainHandle(this, arg));
        this.onConsole?.({type:() => params.type, text:() => params.args.map(preview).join(' '), args:() => handles});
      }
      const request = this.#pending.get(id);
      if (!request) return;
      this.#pending.delete(id);
      if (error || result.exceptionDetails)
        request.reject(Error(error?.message ?? result.exceptionDetails.exception?.description ?? result.exceptionDetails.text));
      else request.resolve(result.result);
    };
    await once(socket, 'open');
    await this.send('Runtime.enable');
    const electron = await this.send('Runtime.evaluate', {
      expression:'process.getBuiltinModule("module").createRequire(process.execPath)("electron")',
    });
    this.electron = new MainHandle(this, electron);
    await this.call(({app}) => app.whenReady().then(() => undefined), this.electron);
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.socket.readyState !== WebSocket.OPEN) throw Error('Electron inspector closed');
      const id = ++this.#id;
      this.socket.send(JSON.stringify({id, method, params}));
      this.#pending.set(id, {resolve, reject});
    });
  }
  async call(fn, receiver, arg, handle = false) {
    if (typeof fn !== 'function') throw TypeError('Expected an Electron callback');
    const result = await this.send('Runtime.callFunctionOn', {
      objectId:this.electron.remote.objectId,
      functionDeclaration:'function(subject, arg) { return (' + fn.toString() + ')(subject, arg); }',
      arguments:[receiver, arg].map(value => value instanceof MainHandle ? value.argument(this) : {value}),
      awaitPromise:true, returnByValue:!handle,
    });
    return handle ? new MainHandle(this, result) : result.value;
  }
  close() { this.socket?.close(); }
}
