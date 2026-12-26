import type { Buffer } from 'node:buffer';
import type { ReadStream } from 'node:fs';

export interface NameValue {
  name: string;
  value: string;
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

export interface HTTPCredentials {
  username: string;
  password: string;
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

export interface APIRequestContextOptions {
  baseURL?: string;
  extraHTTPHeaders?: Record<string, string | undefined>;
  timeout?: number;
  maxRedirects?: number;
  failOnStatusCode?: boolean;
  ignoreHTTPSErrors?: boolean;
  userAgent?: string;
  httpCredentials?: HTTPCredentials;
  storageState?: string | StorageState;
  /** Override the standalone Blood API binary path (defaults to BLOOD_API_DRIVER or ../api/api). */
  driverPath?: string;
}

export interface APIRequestOptions {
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
  body(): Promise<Buffer>;
  text(): Promise<string>;
  json(): Promise<any>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  toString(): string;
}

export declare class APIRequestContext {
  fetch(urlOrRequest: string | RequestLike, options?: APIRequestOptions): Promise<APIResponse>;
  get(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  post(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  put(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  patch(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  delete(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  head(url: string, options?: Omit<APIRequestOptions, 'method'>): Promise<APIResponse>;
  storageState(options?: { path?: string }): Promise<StorageState>;
  /** Integration hook for future BrowserContext cookie sharing. */
  _addCookies(cookies: Array<Partial<Cookie> & Pick<Cookie, 'name' | 'value' | 'domain'>>): Promise<void>;
  /** Integration hook for future BrowserContext cookie sharing. */
  _clearCookies(): Promise<void>;
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface APIRequest {
  newContext(options?: APIRequestContextOptions): Promise<APIRequestContext>;
}

export declare const request: APIRequest;
