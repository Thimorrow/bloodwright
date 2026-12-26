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

export interface StorageStateOrigin {
  origin: string;
  localStorage: LocalStorageEntry[];
}

export interface StorageState {
  cookies: Cookie[];
  origins: StorageStateOrigin[];
}

export interface StorageStateOptions {
  path?: string;
  indexedDB?: boolean;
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
  /** Returns unexpired cookies matching any supplied URL, or all live cookies when omitted. */
  cookies(urls?: string | readonly string[]): Promise<Cookie[]>;
  addCookies(cookies: readonly SetCookie[]): Promise<void>;
  /** Clears only cookies matching every supplied filter, including an empty name. */
  clearCookies(options?: ClearCookiesFilter): Promise<void>;
  storageState(options?: StorageStateOptions): Promise<StorageState>;
  setStorageState(state: string | { cookies?: SetCookie[]; origins?: StorageStateOrigin[] }, options?: SetStorageStateOptions): Promise<void>;
  grantPermissions(permissions: string[], options?: GrantPermissionsOptions): Promise<void>;
  clearPermissions(): Promise<void>;
  setGeolocation(geolocation: Geolocation | null): Promise<void>;
}

export function installStorage<T extends object>(context: T, request: StorageRequest): T & ContextStorageMethods;
