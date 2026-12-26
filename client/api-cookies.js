import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { matchesFilterValue, normalizeClearFilter, normalizeCookieInput } from './storage.js';

const cookieKey = cookie => JSON.stringify([cookie.domain, cookie.path, cookie.name]);

function normalizeCookie(cookie) {
  return {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || '/',
    expires: Number.isFinite(cookie.expires) ? cookie.expires : -1,
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
    sameSite: cookie.sameSite === 'Strict' || cookie.sameSite === 'None' ? cookie.sameSite : 'Lax',
  };
}

// Accept the cookie shapes of BrowserContext.addCookies().
function cookieFromInput(input) {
  const { url, ...cookie } = normalizeCookieInput(input);
  if (!url) return normalizeCookie(cookie);
  const { hostname, pathname, protocol } = new URL(url);
  return normalizeCookie({
    ...cookie, domain: hostname, path: pathname.slice(0, pathname.lastIndexOf('/') + 1),
    secure: cookie.secure ?? protocol === 'https:',
  });
}

const isLoopback = host => host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(\.\d+){3}$/.test(host);

function cookieMatchesURL(cookie, url) {
  const { hostname, pathname, protocol } = url;
  if (hostname !== cookie.domain && !(cookie.domain.startsWith('.') && ('.' + hostname).endsWith(cookie.domain)))
    return false;
  if (pathname !== cookie.path) {
    if (!pathname.startsWith(cookie.path)) return false;
    if (!cookie.path.endsWith('/') && pathname[cookie.path.length] !== '/') return false;
  }
  return !cookie.secure || protocol === 'https:' || isLoopback(hostname);
}

// What one request changed. Concurrent requests must not undo each other.
export function cookieChanges(before, after) {
  const old = new Map(before.map(cookie => [cookieKey(cookie), normalizeCookie(cookie)]));
  const changed = [];
  for (const cookie of after) {
    const key = cookieKey(cookie);
    if (JSON.stringify(old.get(key)) !== JSON.stringify(normalizeCookie(cookie))) changed.push(cookie);
    old.delete(key);
  }
  return { changed, removed: [...old.values()] };
}

export async function loadStorageState(input) {
  if (input === undefined) return undefined;
  const state = typeof input === 'string' ? JSON.parse(await readFile(input, 'utf8')) : input;
  const { cookies = [], origins = [] } = state ?? {};
  if (!state || typeof state !== 'object' || !Array.isArray(cookies) || !Array.isArray(origins))
    throw new TypeError('storageState must be a file path or an object with cookies and origins arrays');
  return { cookies: cookies.map(cookieFromInput), origins: structuredClone(origins) };
}

/** Cookies and origin storage of a request context without a browser. */
export class CookieJar {
  #cookies = new Map();
  #origins;

  constructor(state) {
    this.#origins = state?.origins ?? [];
    this.#store(state?.cookies ?? []);
  }

  #store(cookies) {
    for (const cookie of cookies) {
      const expired = cookie.expires >= 0 && cookie.expires <= Date.now() / 1000;
      if (expired) this.#cookies.delete(cookieKey(cookie));
      else this.#cookies.set(cookieKey(cookie), normalizeCookie(cookie));
    }
  }

  async cookies(urls = []) {
    const list = (Array.isArray(urls) ? urls : [urls]).map(url => new URL(url));
    this.#store([...this.#cookies.values()]);
    return [...this.#cookies.values()]
        .filter(cookie => !list.length || list.some(url => cookieMatchesURL(cookie, url)))
        .map(cookie => ({ ...cookie }));
  }

  async addCookies(cookies) {
    if (!Array.isArray(cookies)) throw new TypeError('cookies must be an array');
    this.#store(cookies.map(cookieFromInput));
  }

  async clearCookies(options) {
    const filter = normalizeClearFilter(options);
    for (const [key, cookie] of this.#cookies) {
      if (['name', 'domain', 'path'].every(field => matchesFilterValue(cookie[field], filter[field])))
        this.#cookies.delete(key);
    }
  }

  async apply({ changed, removed }) {
    for (const cookie of removed) this.#cookies.delete(cookieKey(cookie));
    this.#store(changed);
  }

  async storageState({ path, indexedDB, opfs } = {}) {
    const origins = structuredClone(this.#origins);
    for (const origin of origins) {
      if (!indexedDB) delete origin.indexedDB;
      if (!opfs) delete origin.opfs;
    }
    const state = { cookies: await this.cookies(), origins };
    if (path) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    }
    return state;
  }
}

/** The same interface over a browser context, which owns the real cookie store. */
export class BrowserCookies {
  #context;
  constructor(context) { this.#context = context; }
  cookies(urls) { return this.#context.cookies(urls); }
  addCookies(cookies) { return this.#context.addCookies(cookies); }
  clearCookies(options) { return this.#context.clearCookies(options); }
  storageState(options) { return this.#context.storageState(options); }

  async apply({ changed, removed }) {
    for (const { domain, path, name } of removed) await this.clearCookies({ domain, path, name });
    if (!changed.length) return;
    try {
      await this.addCookies(changed);
    } catch (error) {
      if (this.#context.isClosed()) throw error;
      // Browsers reject oversized values and SameSite=None without Secure.
      // Keep the other cookies of the response.
      for (const cookie of changed) await this.addCookies([cookie]).catch(() => {});
    }
  }
}
