import type { Buffer } from 'node:buffer';
import type { ReadStream } from 'node:fs';

export interface NameValue {
  name: string;
  value: string;
}

export interface RemoteAddr {
  ipAddress: string;
  port: number;
}

export interface Cookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
}

export interface StorageState {
  cookies: Cookie[];
  origins: Array<{
    origin: string;
    localStorage: NameValue[];
  }>;
}

export interface CookieInput extends Partial<Omit<Cookie, 'name' | 'value'>> {
  name: string;
  value: string;
  /** Either url, or both domain and path. */
  url?: string;
}

export interface CookieFilter {
  name?: string | RegExp;
  domain?: string | RegExp;
  path?: string | RegExp;
}

export interface HTTPCredentials {
  username: string;
  password: string;
  /** Use the credentials for this origin only. */
  origin?: string;
  /**
   * 'always' sends the header with each matching request. 'unauthorized' waits
   * for a 401 response with a Basic challenge (the default).
   */
  send?: 'always' | 'unauthorized';
}

export interface SecurityDetails {
  issuer?: string;
  protocol?: string;
  subjectName?: string;
  /** Unix time in seconds. */
  validFrom?: number;
  validTo?: number;
}

/** Milliseconds relative to startTime. -1 means that the step did not happen. */
export interface ResourceTiming {
  startTime: number;
  domainLookupStart: number;
  domainLookupEnd: number;
  connectStart: number;
  secureConnectionStart: number;
  connectEnd: number;
  requestStart: number;
  responseStart: number;
  responseEnd: number;
}

export interface MultipartFilePayload {
  name: string;
  mimeType?: string;
  buffer: Buffer | Uint8Array | ArrayBuffer | string;
}

export type MultipartFieldValue =
  | string
  | number
  | boolean
  | File
  | ReadStream
  | Buffer
  | Uint8Array
  | ArrayBuffer
  | MultipartFilePayload;

export type SearchParamsInput =
  | Record<string, string | number | boolean | Array<string | number | boolean> | undefined>
  | URLSearchParams
  | string;

export interface ProxySettings {
  /** HTTP or SOCKS proxy, such as `http://localhost:3128` or `socks5://localhost:3128`. `localhost:3128` means HTTP. */
  server: string;
  /** Comma-separated hosts to reach without the proxy, such as `.example.test, localhost`. */
  bypass?: string;
  /** Credentials for an HTTP proxy. SOCKS proxies do not support them. */
  username?: string;
  password?: string;
}

export interface ClientCertificate {
  /** Exact origin, such as `https://example.test:8443`. Other origins never receive the certificate. */
  origin: string;
  /** PEM certificate and key, as files or content. */
  certPath?: string;
  cert?: Uint8Array;
  keyPath?: string;
  key?: Uint8Array;
  /** PKCS #12 archive with both, instead of cert and key. */
  pfxPath?: string;
  pfx?: Uint8Array;
  /** For an encrypted key or archive. */
  passphrase?: string;
}

export interface APIRequestContextOptions {
  clientCertificates?: readonly ClientCertificate[];
  baseURL?: string;
  extraHTTPHeaders?: Record<string, string | undefined>;
  timeout?: number;
  maxRedirects?: number;
  failOnStatusCode?: boolean;
  ignoreHTTPSErrors?: boolean;
  userAgent?: string;
  httpCredentials?: HTTPCredentials | HTTPCredentials[];
  /** Requests use a CONNECT tunnel or SOCKS. Requires curl, also for `http://` addresses. */
  proxy?: ProxySettings;
  storageState?: string | Partial<StorageState>;
  /** Override the standalone Blood API binary path (defaults to BLOOD_API_DRIVER or ../api/api). */
  driverPath?: string;
}

export interface APIRequestOptions {
  /** Stop this request without disposing its context or other requests. */
  signal?: AbortSignal;
  data?: unknown;
  failOnStatusCode?: boolean;
  /** URL-encoded fields. Use multipart for FormData containing files. */
  form?: Record<string, string | number | boolean | undefined> | URLSearchParams | FormData;
  headers?: Record<string, string | undefined>;
  ignoreHTTPSErrors?: boolean;
  maxRedirects?: number;
  maxRetries?: number;
  method?: string;
  /** Multipart fields and files. FormData preserves repeated names and entry order. */
  multipart?: Record<string, MultipartFieldValue | undefined> | FormData;
  params?: SearchParamsInput;
  timeout?: number;
}

export interface RequestLike {
  url(): string;
  method?(): string;
}

export declare class APIResponse {
  url(): string;
  status(): number;
  statusText(): string;
  ok(): boolean;
  headers(): Record<string, string>;
  headersArray(): NameValue[];
  serverAddr(): Promise<RemoteAddr | null>;
  /** Timing of the final hop after redirects. */
  timing(): ResourceTiming;
  /** Null for plain HTTP. */
  securityDetails(): Promise<SecurityDetails | null>;
  body(): Promise<Buffer>;
  text(): Promise<string>;
  json(): Promise<any>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  toString(): string;
}

export interface APIRequestTracing {
  start(options?: {title?: string; snapshots?: boolean}): Promise<void>;
  stop(options?: {path?: string}): Promise<void>;
  startHar(path: string, options?: {
    content?: 'embed' | 'attach' | 'omit';
    mode?: 'full' | 'minimal';
    urlFilter?: string | RegExp;
  }): Promise<{ dispose(): Promise<void>; [Symbol.asyncDispose](): Promise<void> }>;
  stopHar(): Promise<void>;
}

export declare class APIRequestContext {
  /** Trace and HAR recording of the requests of this context. */
  readonly tracing: APIRequestTracing;
  fetch(urlOrRequest: string | RequestLike, options?: APIRequestOptions): Promise<APIResponse>;
  get(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  post(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  put(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  patch(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  delete(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  head(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  storageState(options?: { path?: string; indexedDB?: boolean; opfs?: boolean }): Promise<StorageState>;
  cookies(urls?: string | string[]): Promise<Cookie[]>;
  addCookies(cookies: CookieInput[]): Promise<void>;
  clearCookies(options?: CookieFilter): Promise<void>;
  /** Aborts requests in flight. */
  /** Legacy alias. */
  _addCookies(cookies: Array<Partial<Cookie> & Pick<Cookie, 'name' | 'value' | 'domain'>>): Promise<void>;
  /** Legacy alias. */
  _clearCookies(): Promise<void>;
  dispose(options?: { reason?: string }): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface APIRequest {
  newContext(options?: APIRequestContextOptions): Promise<APIRequestContext>;
}

export declare const request: APIRequest;
