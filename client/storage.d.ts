export type SameSite = 'Strict' | 'Lax' | 'None';

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix time in seconds, or -1 for a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: SameSite;
  partitionKey?: string;
}

export interface SetCookie {
  name: string;
  value: string;
  /** HTTP(S) URL used to derive the host, directory path and secure flag. Alternatively, supply domain and path. */
  url?: string;
  domain?: string;
  path?: string;
  /** Unix time in seconds. Omit or set to -1 for a session cookie. Zero expires a matching cookie. */
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: SameSite;
  partitionKey?: string;
}

export interface ClearCookiesFilter {
  name?: string | RegExp;
  domain?: string | RegExp;
  path?: string | RegExp;
}

export interface LocalStorageEntry {
  name: string;
  value: string;
}

export interface IndexedDBDatabase {
  name: string;
  version: number;
  stores: Array<{
    name: string;
    autoIncrement: boolean;
    keyPath?: string;
    keyPathArray?: string[];
    indexes: Array<{ name: string; keyPath?: string; keyPathArray?: string[]; multiEntry: boolean; unique: boolean }>;
    records: Array<{ key?: unknown; keyEncoded?: unknown; value?: unknown; valueEncoded?: unknown }>;
  }>;
}

export type OPFSEntry = { path: string; type: 'directory' } | { path: string; type: 'file'; base64: string };

export interface VirtualCredential {
  id: string;
  rpId: string;
  userHandle: string;
  privateKey: string;
  publicKey: string;
  signCount: number;
}

export interface StorageStateOrigin {
  origin: string;
  localStorage: LocalStorageEntry[];
  indexedDB?: IndexedDBDatabase[];
  opfs?: OPFSEntry[];
}

export interface StorageState {
  cookies: Cookie[];
  origins: StorageStateOrigin[];
  credentials?: VirtualCredential[];
}

export type StorageStateInput = string | {
  cookies?: readonly SetCookie[];
  origins?: readonly StorageStateOrigin[];
  credentials?: readonly VirtualCredential[];
};

export interface WebStorage {
  items(): Promise<LocalStorageEntry[]>;
  getItem(name: string): Promise<string | null>;
  setItem(name: string, value: string): Promise<void>;
  removeItem(name: string): Promise<void>;
  clear(): Promise<void>;
}

export interface StorageStateOptions {
  path?: string;
  indexedDB?: boolean;
  opfs?: boolean;
  credentials?: boolean;
}

export interface SetStorageStateOptions {
  clear?: boolean;
}

export interface Geolocation {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

export interface GrantPermissionsOptions {
  origin?: string;
}

export type StorageRequest = (method: string, value: string) => Promise<string>;

export interface ContextStorageMethods {
  /** Context-local virtual records for storage state. Browser WebAuthn interception is unavailable. */
  readonly credentials: {
    create(rpId: string, options?: Partial<Omit<VirtualCredential, 'rpId'>>): Promise<VirtualCredential>;
    get(filter?: { id?: string; rpId?: string }): Promise<VirtualCredential[]>;
    delete(id: string): Promise<void>;
  };
  /** Returns unexpired cookies matching any supplied URL, or all live cookies when omitted. */
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  addCookies(cookies: readonly SetCookie[]): Promise<void>;
  /** Clears only cookies matching every supplied filter, including an empty name. */
  clearCookies(options?: ClearCookiesFilter): Promise<void>;
  storageState(options?: StorageStateOptions): Promise<StorageState>;
  setStorageState(state: StorageStateInput, options?: SetStorageStateOptions): Promise<void>;
  grantPermissions(permissions: string[], options?: GrantPermissionsOptions): Promise<void>;
  clearPermissions(): Promise<void>;
  setGeolocation(geolocation: Geolocation | null): Promise<void>;
}

export function installStorage<T extends object>(context: T, request: StorageRequest): T & ContextStorageMethods;
