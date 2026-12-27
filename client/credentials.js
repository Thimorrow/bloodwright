// context.credentials.install(): the virtual WebAuthn authenticator of
// Playwright 1.66.1 (Apache-2.0). It replaces navigator.credentials in the page
// and signs in Node, so it behaves the same in all three engines. The records
// are for synthetic test data and stay in the context which owns them.
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const BINDING = '__pwWebAuthnBinding';

// Runs in the page.
function inject() {
  if (globalThis.__pwWebAuthnInstalled) return;
  const binding = globalThis.__pwWebAuthnBinding;
  if (!binding || !globalThis.navigator) return;
  globalThis.__pwWebAuthnInstalled = true;
  if (!navigator.credentials) {
    Object.defineProperty(navigator, 'credentials', {configurable:true, writable:true,
      value:{create:async () => null, get:async () => null}});
  }
  const encode = value => {
    let bytes;
    if (!value) bytes = new Uint8Array();
    else if (ArrayBuffer.isView(value)) bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    else bytes = new Uint8Array(value);
    let text = '';
    for (let i = 0; i < bytes.length; i++) text += String.fromCharCode(bytes[i]);
    return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  };
  const decode = text => {
    let base64 = text.replaceAll('-', '+').replaceAll('_', '/');
    while (base64.length % 4) base64 += '=';
    return Uint8Array.from(atob(base64), c => c.charCodeAt(0)).buffer;
  };
  const Credential = globalThis.PublicKeyCredential;
  const instance = (Type, values) => {
    const object = Object.create(Type?.prototype ?? Object.prototype);
    for (const [name, value] of Object.entries(values))
      Object.defineProperty(object, name, {value, enumerable:true, configurable:true});
    return object;
  };
  const credential = (id, response, json) => instance(Credential, {
    id, rawId:decode(id), type:'public-key', authenticatorAttachment:'platform', response,
    getClientExtensionResults:() => ({}),
    toJSON:() => ({id, rawId:id, response:{...json}, authenticatorAttachment:'platform',
      clientExtensionResults:{}, type:'public-key'}),
  });
  const request = async message => {
    const result = await binding(message);
    if (!result.ok) throw new DOMException(result.message, result.name);
    return result;
  };
  const descriptors = list => Array.from(list ?? [], c => ({id:encode(c.id)}));
  const create = navigator.credentials.create.bind(navigator.credentials);
  const get = navigator.credentials.get.bind(navigator.credentials);
  navigator.credentials.create = async options => {
    const key = options?.publicKey;
    if (!key) return create(options);
    const result = await request({type:'create', origin:location.origin, challenge:encode(key.challenge),
      rpId:key.rp?.id, userHandle:encode(key.user?.id), excludeCredentials:descriptors(key.excludeCredentials),
      residentKey:key.authenticatorSelection?.residentKey});
    const {clientDataJSON, attestationObject, authenticatorData, publicKey} = result;
    const response = instance(globalThis.AuthenticatorAttestationResponse, {
      clientDataJSON:decode(clientDataJSON), attestationObject:decode(attestationObject),
      getTransports:() => ['internal'], getAuthenticatorData:() => decode(authenticatorData),
      getPublicKey:() => decode(publicKey), getPublicKeyAlgorithm:() => -7,
    });
    return credential(result.id, response, {clientDataJSON, authenticatorData, transports:['internal'],
      publicKey, publicKeyAlgorithm:-7, attestationObject});
  };
  navigator.credentials.get = async options => {
    const key = options?.publicKey;
    if (!key) return get(options);
    const result = await request({type:'get', origin:location.origin, challenge:encode(key.challenge),
      rpId:key.rpId, allowCredentials:descriptors(key.allowCredentials)});
    const {clientDataJSON, authenticatorData, signature, userHandle} = result;
    const response = instance(globalThis.AuthenticatorAssertionResponse, {
      clientDataJSON:decode(clientDataJSON), authenticatorData:decode(authenticatorData),
      signature:decode(signature), userHandle:userHandle ? decode(userHandle) : null,
    });
    return credential(result.id, response, {clientDataJSON, authenticatorData, signature, ...(userHandle && {userHandle})});
  };
  if (Credential) {
    Credential.isUserVerifyingPlatformAuthenticatorAvailable = async () => true;
    Credential.isConditionalMediationAvailable = async () => true;
  }
}

// The subset of CBOR which attestation objects and COSE keys need.
function head(major, value) {
  if (value < 24) return Buffer.from([major << 5 | value]);
  const size = value < 256 ? 1 : value < 65536 ? 2 : 4;
  const bytes = Buffer.alloc(1 + size);
  bytes[0] = major << 5 | (size === 4 ? 26 : 23 + size);
  bytes.writeUIntBE(value, 1, size);
  return bytes;
}

function cbor(value) {
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v)])]);
}

const sha256 = data => createHash('sha256').update(data).digest();

function authenticatorData(rpId, flags, signCount, attested = Buffer.alloc(0)) {
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(signCount);
  return Buffer.concat([sha256(rpId), Buffer.from([flags]), counter, attested]);
}

const clientData = (type, {challenge, origin}) =>
  Buffer.from(JSON.stringify({type, challenge, origin, crossOrigin:false}));

const refuse = (name, message) => ({ok:false, name, message});

function checkSignCount(signCount) {
  if (!Number.isInteger(signCount) || signCount < 0 || signCount > 0xffffffff)
    throw new RangeError(`signCount must be between 0 and 4294967295, got ${signCount}`);
}

/**
 * Extends the credential records of a context with install(). The records
 * remain those of context.credentials, so storageState() sees every passkey.
 * Wire it up after installStorage():
 *   context.credentials = createCredentials(context);
 */
export function createCredentials(context) {
  const records = context.credentials;
  if (records.install) return records;
  // Ids which came through create(). Any other record was restored from a
  // storage state, which installs the authenticator without install().
  const own = new Set();
  const hidden = new Set(); // not discoverable without allowCredentials
  let installing;

  async function store(rpId, options = {}) {
    const {signCount = 0} = options;
    checkSignCount(signCount);
    const pair = options.privateKey && options.publicKey;
    const record = await records.create(rpId, {...options, signCount,
      id:options.id || undefined, userHandle:options.userHandle || undefined,
      privateKey:pair ? options.privateKey : undefined, publicKey:pair ? options.publicKey : undefined});
    own.add(record.id);
    return record;
  }

  async function register(request) {
    const rpId = request.rpId || new URL(request.origin).hostname;
    for (const {id} of request.excludeCredentials) {
      if ((await records.get({id, rpId})).length) return refuse('InvalidStateError', 'Credential excluded');
    }
    const pair = generateKeyPairSync('ec', {namedCurve:'P-256'});
    const publicKey = pair.publicKey.export({format:'der', type:'spki'});
    const id = randomBytes(16);
    await store(rpId, {id:id.toString('base64url'), userHandle:request.userHandle,
      privateKey:pair.privateKey.export({format:'der', type:'pkcs8'}).toString('base64url'),
      publicKey:publicKey.toString('base64url')});
    if (!['required', 'preferred'].includes(request.residentKey)) hidden.add(id.toString('base64url'));
    const {x, y} = pair.publicKey.export({format:'jwk'});
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
    // AAGUID of zeros, then the length of the id.
    const data = authenticatorData(rpId, 0x45, 0, Buffer.concat([Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]));
    return {
      ok:true, id:id.toString('base64url'), publicKey:publicKey.toString('base64url'),
      clientDataJSON:clientData('webauthn.create', request).toString('base64url'),
      authenticatorData:data.toString('base64url'),
      attestationObject:cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', data]])).toString('base64url'),
    };
  }

  // One assertion at a time, so no two report the same signature counter.
  let tail = Promise.resolve();
  function assertion(request) {
    const result = tail.then(async () => {
      const rpId = request.rpId || new URL(request.origin).hostname;
      const known = await records.get({rpId});
      const record = request.allowCredentials.length
        ? request.allowCredentials.map(c => known.find(k => k.id === c.id)).find(Boolean)
        : known.find(k => !hidden.has(k.id));
      if (!record) return refuse('NotAllowedError', 'No matching credential');
      const signCount = (record.signCount + 1) >>> 0;
      await records.create(rpId, {...record, signCount});
      const data = authenticatorData(rpId, 0x05, signCount);
      const client = clientData('webauthn.get', request);
      const key = createPrivateKey({key:Buffer.from(record.privateKey, 'base64url'), format:'der', type:'pkcs8'});
      return {
        ok:true, id:record.id, userHandle:record.userHandle,
        clientDataJSON:client.toString('base64url'), authenticatorData:data.toString('base64url'),
        signature:sign('sha256', Buffer.concat([data, sha256(client)]), key).toString('base64url'),
      };
    });
    tail = result.catch(() => {});
    return result;
  }

  async function answer(_source, request) {
    try {
      if (request?.type === 'create') return await register(request);
      if (request?.type === 'get') return await assertion(request);
      return refuse('NotAllowedError', 'Unknown WebAuthn request');
    } catch (error) {
      return refuse('NotAllowedError', error.message);
    }
  }

  async function install() {
    await context.exposeBinding(BINDING, answer);
    const script = '(' + inject + ')()';
    await context.addInitScript(script);
    // A frame can go away meanwhile. New documents run the init script.
    await Promise.all(context.pages().flatMap(page => page.frames()).map(frame => frame.evaluate(script).catch(() => {})));
  }

  const credentials = {
    create:store,
    get:options => records.get(options),
    delete:id => records.delete(id),
    install() {
      return installing ??= install().catch(error => { installing = undefined; throw error; });
    },
  };

  const restored = async () => (await records.get()).some(c => !own.has(c.id));

  // Context creation holds the driver's queue, so a storageState option cannot
  // install there. Do it before the first page of the context opens.
  const {newPage, setStorageState} = context;
  if (newPage) context.newPage = async function(...args) {
    if (!installing && !this.isClosed() && await restored()) await credentials.install();
    return newPage.apply(this, args);
  };
  if (setStorageState) context.setStorageState = async function(state, options) {
    const kept = new Set(options?.clear === false ? (await records.get()).map(c => c.id) : []);
    await setStorageState.call(this, state, options);
    if ((await records.get()).some(c => !kept.has(c.id))) await credentials.install();
  };

  return credentials;
}
