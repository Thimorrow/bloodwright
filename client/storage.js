import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const MAX_COOKIE_EXPIRES_SECONDS = 253402300799;

// Only this context may access its virtual credential records and known origins.
const states = new WeakMap();

function getState(context) {
  let state = states.get(context);
  if (!state) {
    state = {
      permissions: new Map(),
      origins: new Set(),
      credentials: new Map(),
    };
    states.set(context, state);
  }
  return state;
}

function assertOpen(context) {
  if (typeof context.isClosed === 'function' && context.isClosed())
    throw new Error('Target page, context or browser has been closed (Context is closed)');
}

function normalizeOrigin(origin) {
  if (origin === undefined || origin === null || origin === '')
    return '*';
  if (typeof origin !== 'string')
    throw new TypeError('origin must be a string');
  if (origin === '*')
    return '*';
  const parsed = new URL(origin);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new Error(`Unsupported permission origin protocol: ${parsed.protocol}`);
  return parsed.origin;
}

function validateGeolocation(geolocation) {
  if (geolocation === null || geolocation === undefined)
    return null;
  if (typeof geolocation !== 'object')
    throw new TypeError('geolocation must be an object or null');
  const { latitude, longitude, accuracy = 0 } = geolocation;
  for (const [field, value] of Object.entries({ latitude, longitude, accuracy })) {
    if (typeof value !== 'number')
      throw new TypeError(`geolocation.${field}: expected float, got ${value === null ? 'null' : typeof value}`);
  }
  if (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)
    throw new Error('geolocation.latitude: precondition -90 <= LATITUDE <= 90 failed.');
  if (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)
    throw new Error('geolocation.longitude: precondition -180 <= LONGITUDE <= 180 failed.');
  if (!Number.isFinite(accuracy) || accuracy < 0)
    throw new Error('geolocation.accuracy: precondition 0 <= ACCURACY failed.');
  return { latitude, longitude, accuracy };
}

// Use the same WHATWG host and pathname for rewrites and queries. Credentials,
// query strings and fragments never participate in cookie matching.
function cookieURL(value) {
  if (typeof value !== 'string')
    throw new TypeError('Cookie URL must be a string');
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`Unsupported cookie URL scheme: ${url.protocol}`);
  return url.origin + url.pathname;
}

export function normalizeCookieInput(cookie) {
  if (!cookie || typeof cookie !== 'object')
    throw new TypeError('Cookie must be an object');
  if (typeof cookie.name !== 'string' || typeof cookie.value !== 'string')
    throw new TypeError('Cookie name and value must be strings');
  for (const key of ['url', 'domain', 'path', 'partitionKey']) {
    if (cookie[key] !== undefined && typeof cookie[key] !== 'string')
      throw new TypeError(`Cookie ${key} must be a string`);
  }
  for (const key of ['httpOnly', 'secure']) {
    if (cookie[key] !== undefined && typeof cookie[key] !== 'boolean')
      throw new TypeError(`Cookie ${key} must be a boolean`);
  }
  const hasUrl = cookie.url !== undefined && cookie.url !== '';
  const hasDomain = cookie.domain !== undefined && cookie.domain !== '';
  const hasPath = cookie.path !== undefined && cookie.path !== '';
  if (!hasUrl && !(hasDomain && hasPath))
    throw new Error('Cookie should have a url or a domain/path pair');
  if (hasUrl && hasDomain)
    throw new Error('Cookie should have either url or domain');
  if (hasUrl && hasPath)
    throw new Error('Cookie should have either url or path');
  const { expires } = cookie;
  if (expires !== undefined && expires !== -1 &&
      (!Number.isFinite(expires) || expires < 0 || expires > MAX_COOKIE_EXPIRES_SECONDS))
    throw new Error('Cookie should have a valid expires, only -1 or a non-negative unix timestamp in seconds is allowed');
  if (cookie.sameSite !== undefined && cookie.sameSite !== 'Strict' && cookie.sameSite !== 'Lax' && cookie.sameSite !== 'None')
    throw new Error(`Cookie sameSite must be Strict, Lax, or None, got: ${cookie.sameSite}`);
  if (hasUrl) {
    if (cookie.url === 'about:blank')
      throw new Error(`Blank page can not have cookie "${cookie.name}"`);
    if (cookie.url.startsWith('data:'))
      throw new Error(`Data URL page can not have cookie "${cookie.name}"`);
    return { ...cookie, url: cookieURL(cookie.url) };
  }
  return cookie;
}

export function matchesFilterValue(actual, expected) {
  if (expected === undefined)
    return true;
  if (expected instanceof RegExp) {
    expected.lastIndex = 0;
    return expected.test(actual);
  }
  return actual === expected;
}

export function normalizeClearFilter(options) {
  if (options === undefined || options === null)
    return {};
  if (typeof options !== 'object')
    throw new TypeError('clearCookies options must be an object');
  // Snapshot before awaiting the driver. Matching must not change the caller's
  // RegExp.lastIndex or pick up mutations to the filter while reading cookies.
  const filter = {};
  for (const key of ['name', 'domain', 'path']) {
    const val = options[key];
    if (val === undefined)
      continue;
    if (typeof val !== 'string' && !(val instanceof RegExp))
      throw new TypeError(`clearCookies ${key} filter must be a string or RegExp`);
    filter[key] = val instanceof RegExp ? new RegExp(val.source, val.flags) : val;
  }
  return filter;
}

// These records are for synthetic test data. They stay in the context and
// enter exported storage only when explicitly requested.
function credentialRecord(rpId, options) {
  const { id, userHandle, privateKey, publicKey, signCount = 0 } = options;
  for (const [field, value] of Object.entries({ rpId, id, userHandle, privateKey, publicKey })) {
    if (typeof value !== 'string' || !value)
      throw new TypeError(`Invalid credential ${field}`);
  }
  if (!Number.isInteger(signCount) || signCount < 0 || signCount > 0xffffffff)
    throw new RangeError('signCount must be between 0 and 4294967295');
  return { id, rpId, userHandle, privateKey, publicKey, signCount };
}

function virtualCredentials(context, records) {
  return {
    async create(rpId, options = {}) {
      assertOpen(context);
      const { id = randomBytes(16).toString('base64url'), userHandle = randomBytes(16).toString('base64url'), signCount = 0 } = options;
      let { privateKey, publicKey } = options;
      if (privateKey === undefined && publicKey === undefined) {
        const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        privateKey = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
        publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
      }
      const record = credentialRecord(rpId, { id, userHandle, privateKey, publicKey, signCount });
      records.set(id, record);
      return { ...record };
    },
    async get({ id, rpId } = {}) {
      assertOpen(context);
      return [...records.values()].filter(c => (id === undefined || c.id === id) &&
        (rpId === undefined || c.rpId === rpId)).map(c => ({ ...c }));
    },
    async delete(id) {
      assertOpen(context);
      records.delete(id);
    },
  };
}

function normalizeStateInput(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state))
    throw new TypeError('storageState must be an object or file path');
  const cookies = state.cookies ?? [];
  const origins = state.origins ?? [];
  if (!Array.isArray(cookies))
    throw new TypeError('storageState.cookies must be an array');
  if (!Array.isArray(origins))
    throw new TypeError('storageState.origins must be an array');
  const normalizedCookies = Array.from(cookies, normalizeCookieInput);
  const normalizedOrigins = Array.from(origins, entry => {
    if (!entry || typeof entry !== 'object' || typeof entry.origin !== 'string')
      throw new TypeError('Each storageState origin entry must have an origin string');
    const parsed = URL.parse(entry.origin);
    if (!parsed)
      throw new Error(`Invalid URL: ${entry.origin}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      throw new Error(`Unsupported storageState origin protocol: ${parsed.protocol}`);
    const localStorage = entry.localStorage ?? [];
    if (!Array.isArray(localStorage))
      throw new TypeError('storageState origin localStorage must be an array');
    for (const item of localStorage) {
      if (!item || typeof item.name !== 'string' || typeof item.value !== 'string')
        throw new TypeError('Each localStorage entry must have string name and value');
    }
    const result = { origin: parsed.origin, localStorage: localStorage.map(({ name, value }) => ({ name, value })) };
    for (const key of ['indexedDB', 'opfs']) {
      if (entry[key] === undefined) continue;
      if (!Array.isArray(entry[key])) throw new TypeError(`storageState origin ${key} must be an array`);
      result[key] = entry[key];
    }
    return result;
  });
  const credentials = state.credentials ?? [];
  if (!Array.isArray(credentials))
    throw new TypeError('storageState.credentials must be an array');
  return {
    cookies: normalizedCookies, origins: normalizedOrigins,
    credentials: Array.from(credentials, c => credentialRecord(c?.rpId, c ?? {})),
  };
}

async function applyPermissions(state, request, permissions, options) {
  if (!Array.isArray(permissions) || permissions.some(p => typeof p !== 'string'))
    throw new TypeError('permissions must be an array of strings');
  const origin = normalizeOrigin(options?.origin);
  const merged = new Set(state.permissions.get(origin) || []);
  for (const permission of permissions)
    merged.add(permission);
  const list = [...merged];
  await request('storage.grantPermissions', JSON.stringify({ permissions: list, origin }));
  // Commit only after the driver accepts the permissions (avoid poisoning state on unknown permission).
  state.permissions.set(origin, merged);
}

async function applyGeolocation(request, geolocation) {
  const normalized = validateGeolocation(geolocation);
  const payload = normalized ? { ...normalized, timestamp: Date.now() } : null;
  await request('storage.setGeolocation', JSON.stringify(payload));
}

async function restoreState(state, request, stateInput, options) {
  let parsed = stateInput;
  if (typeof stateInput === 'string') {
    try {
      parsed = JSON.parse(await readFile(stateInput, 'utf8'));
    } catch (error) {
      throw new Error(`Error reading storage state from ${stateInput}:\n${error.message}`, { cause: error });
    }
  }
  const normalized = normalizeStateInput(parsed);
  const clear = options?.clear ?? true;
  if (typeof clear !== 'boolean') throw new TypeError('setStorageState clear must be a boolean');
  await request('storage.importState', JSON.stringify({
    clear,
    cookies: normalized.cookies,
    origins: normalized.origins,
    clearOrigins: clear ? [...state.origins] : [],
  }));
  if (clear) state.credentials.clear();
  for (const c of normalized.credentials) state.credentials.set(c.id, c);
  if (clear)
    state.origins = new Set(normalized.origins.map(o => o.origin));
  else {
    for (const o of normalized.origins)
      state.origins.add(o.origin);
  }
}

// Context creation already holds the driver's queue. Use the same validators
// and state transitions as public methods without queuing a nested operation.
export async function initializeStorage(context, options, request) {
  const state = getState(context);
  if (options.storageState !== undefined) {
    try {
      await restoreState(state, request, options.storageState, { clear: false });
    } catch (error) {
      throw new Error(`Error setting storage state: ${error.message}`, { cause: error });
    }
  }
  if (options.permissions !== undefined)
    await applyPermissions(state, request, options.permissions);
  if (options.geolocation !== undefined)
    await applyGeolocation(request, options.geolocation);
  if (options.javaScriptEnabled === false)
    await request('storage.disableJavaScript', '');
  if (options.bypassCSP !== undefined && typeof options.bypassCSP !== 'boolean') throw new TypeError('bypassCSP must be a boolean');
  if (options.bypassCSP) await request('storage.bypassCSP', '');
}

export function recordStorageOrigin(context, url) {
  const parsed = URL.parse(url);
  if (parsed?.protocol === 'http:' || parsed?.protocol === 'https:')
    getState(context).origins.add(parsed.origin);
}

export const storageOrigins = context => [...getState(context).origins];

export function installPageStorage(page) {
  for (const area of ['localStorage', 'sessionStorage']) {
    page[area] = {
      items: () => page.evaluate(area => {
        const storage = window[area];
        return Array.from({ length: storage.length }, (_, i) => {
          const name = storage.key(i);
          return { name, value: storage.getItem(name) };
        });
      }, area),
      getItem: name => page.evaluate(([area, name]) => window[area].getItem(name), [area, name]),
      setItem: (name, value) => page.evaluate(([area, name, value]) => window[area].setItem(name, value), [area, name, value]),
      removeItem: name => page.evaluate(([area, name]) => window[area].removeItem(name), [area, name]),
      clear: () => page.evaluate(area => window[area].clear(), area),
    };
  }
}

export function installStorage(context, request) {
  if (!context || typeof context !== 'object')
    throw new TypeError('context must be an object');
  if (typeof request !== 'function')
    throw new TypeError('request must be a function');

  const state = getState(context);

  context.credentials = virtualCredentials(context, state.credentials);

  context.cookies = async function cookies(urls) {
    assertOpen(this);
    let list;
    if (urls === undefined)
      list = [];
    else if (typeof urls === 'string')
      list = [urls];
    else if (Array.isArray(urls))
      list = urls;
    else
      throw new TypeError('urls must be a string or an array of strings');
    const raw = await request('storage.cookies', JSON.stringify(Array.from(list, cookieURL)));
    return JSON.parse(raw);
  };

  context.addCookies = async function addCookies(cookies) {
    assertOpen(this);
    if (!Array.isArray(cookies))
      throw new TypeError('cookies must be an array');
    await request('storage.addCookies', JSON.stringify(Array.from(cookies, normalizeCookieInput)));
  };

  context.clearCookies = async function clearCookies(options) {
    assertOpen(this);
    const filter = normalizeClearFilter(options);
    if (Object.values(filter).every(value => typeof value === 'string')) {
      await request('storage.clearCookies', JSON.stringify(filter));
      return;
    }
    // RegExp filter path: fetch cookies, match with JS RegExp (resetting lastIndex),
    // and expire matches while preserving their original value and attributes.
    const current = JSON.parse(await request('storage.cookies', '[]'));
    const toExpire = current.filter(cookie =>
      matchesFilterValue(cookie.name, filter.name) &&
      matchesFilterValue(cookie.domain, filter.domain) &&
      matchesFilterValue(cookie.path, filter.path)
    );
    if (!toExpire.length)
      return;
    await request('storage.addCookies', JSON.stringify(toExpire.map(cookie => ({
      ...cookie,
      expires: 0,
    }))));
  };

  context.grantPermissions = async function grantPermissions(permissions, options = {}) {
    assertOpen(this);
    await applyPermissions(state, request, permissions, options);
  };

  context.clearPermissions = async function clearPermissions() {
    assertOpen(this);
    await request('storage.clearPermissions', '');
    state.permissions.clear();
  };

  context.setGeolocation = async function setGeolocation(geolocation) {
    assertOpen(this);
    await applyGeolocation(request, geolocation);
  };

  context.storageState = async function storageState(options = {}) {
    assertOpen(this);
    const { path, credentials, indexedDB, opfs } = options ?? {};
    if (path !== undefined && (typeof path !== 'string' || !path))
      throw new TypeError('storageState path must be a non-empty string');
    for (const key of ['indexedDB', 'opfs', 'credentials']) {
      if (options?.[key] !== undefined && typeof options[key] !== 'boolean')
        throw new TypeError(`storageState ${key} must be a boolean`);
    }
    const raw = await request('storage.exportState', JSON.stringify({
      origins: [...state.origins], indexedDB: !!indexedDB, opfs: !!opfs,
    }));
    const result = JSON.parse(raw);
    if (credentials) result.credentials = await context.credentials.get();
    for (const entry of result.origins) {
      if (entry?.origin)
        state.origins.add(entry.origin);
    }
    if (path !== undefined) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(result, null, 2), { encoding: 'utf8', mode: 0o600 });
    }
    return result;
  };

  context.setStorageState = async function setStorageState(stateInput, options = {}) {
    assertOpen(this);
    await restoreState(state, request, stateInput, options);
  };

  return context;
}
