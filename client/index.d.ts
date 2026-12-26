import type { Buffer } from 'node:buffer';
import type { ElementHandle, JSHandle, PageHandles, SelectorWaitOptions } from './handles.js';
import type { APIRequestContext, APIResponse } from './api.js';
import type { FileChooser, InputFiles, SetInputFilesOptions } from './uploads.js';
import type { CaptureMethods } from './capture.js';
import type { ContextStorageMethods } from './storage.js';
import type { Mouse, Keyboard, Touchscreen, DragOptions, DragAndDropOptions } from './input.js';
export type { JSHandle, ElementHandle } from './handles.js';
export type { Cookie } from './storage.js';
export type { FileChooser, FilePayload } from './uploads.js';
export type { APIRequestContext, APIResponse } from './api.js';
export { request } from './api.js';
export { errors } from './errors.js';

export interface SelectorEngine {
  query?(root: Document | Element, selector: string): Element | null;
  queryAll(root: Document | Element, selector: string): Iterable<Element>;
}
export const selectors: {
  register(name: string, script: string | (() => SelectorEngine) | {path: string} | {content: string}): Promise<void>;
  setTestIdAttribute(name: string): void;
};

type OptionValue = string | ElementHandle | { label?: string; value?: string; index?: number };
export type SelectValues = OptionValue | readonly OptionValue[] | null;
export type ControlOptions = {timeout?: number; force?: boolean};
export interface AriaSnapshotOptions {
  mode?: 'default' | 'ai';
  depth?: number;
  boxes?: boolean;
  timeout?: number;
}
export interface AriaSnapshotNode {
  role: string;
  name?: string;
  ref?: string;
  text?: string;
  children?: Array<string | AriaSnapshotNode>;
  [property: string]: unknown;
}
export interface LaunchOptions {
  driverPath?: string;
  executablePath?: string;
}

export const chromium: {
  name(): string;
  launch(options?: LaunchOptions): Promise<Browser>;
};

export const firefox: typeof chromium;
export const webkit: typeof chromium;

export interface BrowserContextOptions {
  baseURL?: string;
  extraHTTPHeaders?: Record<string,string>;
  ignoreHTTPSErrors?: boolean;
}

export interface Browser {
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>;
  newPage(options?: BrowserContextOptions): Promise<Page>;
  contexts(): BrowserContext[];
  isConnected(): boolean;
  isClosed(): boolean;
  close(): Promise<void>;
}

export interface BrowserContext extends ContextStorageMethods {
  readonly request: APIRequestContext;
  setDefaultTimeout(ms: number): void;
  setExtraHTTPHeaders(headers: Record<string,string>): Promise<void>;
  on<K extends keyof ContextEvents>(event: K, handler: (value: ContextEvents[K]) => void): this;
  once<K extends keyof ContextEvents>(event: K, handler: (value: ContextEvents[K]) => void): this;
  off<K extends keyof ContextEvents>(event: K, handler: (value: ContextEvents[K]) => void): this;
  waitForEvent<K extends keyof ContextEvents>(event: K, options?: WaitEvent<ContextEvents[K]>): Promise<ContextEvents[K]>;
  browser(): Browser;
  newPage(): Promise<Page>;
  pages(): Page[];
  isClosed(): boolean;
  close(): Promise<void>;
}

interface LocatorOptions {
  hasText?: string | RegExp;
  hasNotText?: string | RegExp;
  has?: Locator;
  hasNot?: Locator;
  visible?: boolean;
}
interface Queries {
  locator(selector: string | Locator, options?: LocatorOptions): Locator;
  frameLocator(selector?: string): FrameLocator;
  getByText(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByLabel(text: string | RegExp, options?: { exact?: boolean }): Locator;
  getByTitle(text: string, options?: { exact?: boolean }): Locator;
  getByAltText(text: string, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string, options?: { exact?: boolean }): Locator;
  getByRole(role: string, options?: {
    name?: string | RegExp; exact?: boolean; includeHidden?: boolean;
    description?: string | RegExp; disabled?: boolean; selected?: boolean;
    checked?: boolean | 'mixed'; expanded?: boolean; level?: number; pressed?: boolean | 'mixed';
  }): Locator;
  getByTestId(id: string | RegExp): Locator;
}

export interface FrameLocator extends Queries {
  owner(): Locator;
  first(): FrameLocator;
  last(): FrameLocator;
  nth(index: number): FrameLocator;
}

interface HTTPHeaders {
  headers(): Record<string,string>;
  allHeaders(): Promise<Record<string,string>>;
  headersArray(): Promise<Array<{name: string; value: string}>>;
  headerValue(name: string): Promise<string | null>;
}
export interface Request extends HTTPHeaders {
  url(): string;
  method(): string;
  resourceType(): string;
  postData(): string | null;
  postDataBuffer(): Buffer | null;
  postDataJSON(): any;
  isNavigationRequest(): boolean;
  frame(): Frame;
  redirectedFrom(): Request | null;
  redirectedTo(): Request | null;
  response(): Promise<Response | null>;
  existingResponse(): Response | null;
  failure(): {errorText: string} | null;
  serviceWorker(): null;
  sizes(): Promise<{requestBodySize: number; requestHeadersSize: number; responseBodySize: number; responseHeadersSize: number}>;
}
export interface Response extends HTTPHeaders {
  url(): string;
  status(): number;
  statusText(): string;
  ok(): boolean;
  request(): Request;
  frame(): Frame;
  fromServiceWorker(): boolean;
  headerValues(name: string): Promise<string[]>;
  finished(): Promise<Error | null>;
  httpVersion(): Promise<string | null>;
  serverAddr(): Promise<{ipAddress: string; port: number} | null>;
  securityDetails(): Promise<Record<string,unknown> | null>;
  body(): Promise<Buffer>;
  text(): Promise<string>;
  json(): Promise<any>;
}
export interface RouteOverrides {
  url?: string;
  method?: string;
  headers?: Record<string,string | undefined>;
  postData?: string | Buffer | object;
}
export interface Route {
  request(): Request;
  fulfill(options?: {status?: number; json?: unknown; body?: string | Buffer; contentType?: string; headers?: Record<string,string>; path?: string; response?: APIResponse}): Promise<void>;
  abort(code?: string): Promise<void>;
  continue(options?: RouteOverrides): Promise<void>;
  fallback(options?: RouteOverrides): Promise<void>;
}
export interface ConsoleMessage {
  page(): Page;
  type(): string;
  text(): string;
  /** Values stay in the page. Handles fail after its document is replaced. */
  args(): JSHandle<any>[];
  location(): { url: string; line: number; column: number; lineNumber: number; columnNumber: number };
  timestamp(): number;
}
export interface Frame extends Queries {
  name(): string;
  url(): string;
  page(): Page;
  parentFrame(): Frame | null;
  childFrames(): Frame[];
  isDetached(): boolean;
  $: Page['$'];
  $$: Page['$$'];
  waitForSelector: Page['waitForSelector'];
  hover: Page['hover'];
  $eval: Page['$eval'];
  $$eval: Page['$$eval'];
  evaluate: Page['evaluate'];
  evaluateHandle: Page['evaluateHandle'];
  waitForFunction: Page['waitForFunction'];
  click: Page['click'];
  fill: Page['fill'];
  setContent: Page['setContent'];
}
export interface BindingSource { page: Page; context: BrowserContext; frame: Frame }
interface NetworkEvents {
  request: Request;
  requestfailed: Request;
  requestfinished: Request;
  response: Response;
}
interface ContextEvents extends NetworkEvents {
  page: Page;
  pageclose: Page;
  close: BrowserContext;
  console: ConsoleMessage;
  weberror: {page(): Page; error(): Error};
}
interface PageEvents extends NetworkEvents {
  filechooser: FileChooser;
  popup: Page;
  console: ConsoleMessage;
  pageerror: Error;
  framenavigated: Frame;
  close: Page;
  load: Page;
  domcontentloaded: Page;
}
type EventPredicate<T> = (value: T) => boolean | Promise<boolean>;
export interface HistoryOptions { filter?: 'all' | 'since-navigation' }
export type RouteHandler = (route: Route, request: Request) => void | Promise<void>;
type RoutePattern = string | RegExp | ((url: URL) => boolean);
type WaitOptions = {timeout?: number; signal?: AbortSignal};
type WaitEvent<T> = EventPredicate<T> | (WaitOptions & {predicate?: EventPredicate<T>});
export interface Page extends Queries, PageHandles, Omit<CaptureMethods, '_locatorScreenshot'> {
  readonly mouse: Mouse;
  readonly keyboard: Keyboard;
  readonly touchscreen: Touchscreen;
  readonly request: APIRequestContext;
  waitForRequest(pattern: string | RegExp | EventPredicate<Request>, options?: WaitOptions): Promise<Request>;
  waitForResponse(pattern: string | RegExp | EventPredicate<Response>, options?: WaitOptions): Promise<Response>;
  requests(): Promise<Request[]>;
  setDefaultTimeout(ms: number): void;
  setDefaultNavigationTimeout(ms: number): void;
  setExtraHTTPHeaders(headers: Record<string,string>): Promise<void>;
  setInputFiles(selector: string, files: InputFiles, options?: SetInputFilesOptions): Promise<void>;
  route(pattern: RoutePattern, handler: RouteHandler, options?: {times?: number}): Promise<void>;
  unroute(pattern: RoutePattern, handler?: RouteHandler): Promise<void>;
  unrouteAll(): Promise<void>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<A,R>(fn: (arg:A) => R | Promise<R>, arg: A): Promise<R>;
  evaluate<R=unknown>(expression: string): Promise<R>;
  isHidden(selector: string): Promise<boolean>;
  setChecked(selector: string, value: boolean): Promise<void>;
  innerHTML(selector: string): Promise<string>;
  innerText(selector: string): Promise<string>;
  isChecked(selector: string): Promise<boolean>;
  isEnabled(selector: string): Promise<boolean>;
  isDisabled(selector: string): Promise<boolean>;
  isEditable(selector: string): Promise<boolean>;
  allTextContents(selector: string): Promise<string[]>;
  allInnerTexts(selector: string): Promise<string[]>;
  getAttribute(selector: string, name: string): Promise<string | null>;
  boundingBox(selector: string): Promise<{ x: number; y: number; width: number; height: number } | null>;
  hover(selector: string): Promise<void>;
  focus(selector: string): Promise<void>;
  blur(selector: string): Promise<void>;
  check(selector: string): Promise<void>;
  uncheck(selector: string): Promise<void>;
  /** The callback can use the page. Not available in cross-origin frames or popups. */
  exposeFunction(name: string, callback: (...args: any[]) => unknown): Promise<void>;
  exposeBinding(name: string, callback: (source: BindingSource, ...args: any[]) => unknown): Promise<void>;
  /** Messages of the current document. The browser keeps the last 200. */
  consoleMessages(options?: HistoryOptions): Promise<ConsoleMessage[]>;
  clearConsoleMessages(): Promise<void>;
  pageErrors(options?: HistoryOptions): Promise<Error[]>;
  clearPageErrors(): Promise<void>;
  mainFrame(): Frame;
  frames(): Frame[];
  frame(options: string | {name?: string; url?: RoutePattern}): Frame | null;
  waitForTimeout(ms: number): Promise<void>;
  waitForFunction<R, A = undefined>(fn: ((arg: A) => R | Promise<R>) | string, arg?: A, options?: WaitOptions & {polling?: number | 'raf'}): Promise<JSHandle<R>>;
  on<K extends keyof PageEvents>(event: K, handler: (value: PageEvents[K]) => void): this;
  once<K extends keyof PageEvents>(event: K, handler: (value: PageEvents[K]) => void): this;
  off<K extends keyof PageEvents>(event: K, handler: (value: PageEvents[K]) => void): this;
  waitForEvent<K extends keyof PageEvents>(event: K, options?: WaitEvent<PageEvents[K]>): Promise<PageEvents[K]>;
  waitForNavigation(options?: { url?: RoutePattern; timeout?: number }): Promise<Response | null>;
  waitForURL(url: RoutePattern, options?: { timeout?: number }): Promise<void>;
  waitForLoadState(state?: 'load' | 'commit' | 'domcontentloaded' | 'networkidle', options?: {timeout?: number}): Promise<void>;
  /** The page that opened this popup, or null. */
  opener(): Promise<Page | null>;
  context(): BrowserContext;
  isClosed(): boolean;
  close(): Promise<void>;
  snapshot(): Promise<{ title: string; truncated: boolean; elements: { ref: string; role: string; name: string; disabled?: boolean; checked?: boolean }[] }>;
  goto(url: string): Promise<Response | null>;
  reload(): Promise<Response | null>;
  url(): string;
  setContent(html: string): Promise<void>;
  title(): Promise<string>;
  urlAsync(): Promise<string>;
  content(): Promise<string>;
  press(selector: string, key: string, options?: {delay?: number}): Promise<void>;
  dragAndDrop(source: string, target: string, options?: DragAndDropOptions): Promise<void>;
  ariaSnapshot(options?: AriaSnapshotOptions): Promise<string>;
  ariaSnapshotJSON(options?: AriaSnapshotOptions): Promise<Array<string | AriaSnapshotNode>>;
  getByRef(ref: string): Locator & { normalize(): Promise<Locator> };
  waitForSelector(selector: string, options?: SelectorWaitOptions): Promise<ElementHandle | null>;
  $eval<R, A = undefined>(selector: string, fn: (node: Element, arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  $$eval<R, A = undefined>(selector: string, fn: (nodes: Element[], arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  dblclick(selector: string): Promise<void>;
  click(selector: string, options?: {timeout?: number; noWaitAfter?: boolean}): Promise<void>;
  fill(selector: string, value: string, options?: ControlOptions): Promise<void>;
  selectText(selector: string, options?: {timeout?: number}): Promise<void>;
  selectOption(selector: string, values: SelectValues, options?: ControlOptions): Promise<string[]>;
  dispatchEvent(selector: string, type: string, init?: object, options?: {timeout?: number}): Promise<void>;
  type(selector: string, text: string, options?: {delay?: number}): Promise<void>;
  textContent(selector: string): Promise<string>;
  inputValue(selector: string): Promise<string>;
  count(selector: string): Promise<number>;
  isVisible(selector: string): Promise<boolean>;
  expectText(selector: string, value: string): Promise<void>;
}

export interface Locator extends Queries {
  setInputFiles(files: InputFiles, options?: SetInputFilesOptions): Promise<void>;
  page(): Page;
  isHidden(): Promise<boolean>;
  clear(): Promise<void>;
  setChecked(value: boolean): Promise<void>;
  contentFrame(): FrameLocator;
  dragTo(target: Locator, options?: DragOptions): Promise<void>;
  ariaSnapshot: Page['ariaSnapshot'];
  ariaSnapshotJSON: Page['ariaSnapshotJSON'];
  screenshot(options?: import('./capture.js').LocatorScreenshotOptions): Promise<Buffer>;
  waitFor(options?: Omit<SelectorWaitOptions, 'strict'>): Promise<void>;
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  all(): Promise<Locator[]>;
  filter(options: LocatorOptions): Locator;
  and(other: Locator): Locator;
  or(other: Locator): Locator;
  within(other: Locator): Locator;
  visible(): Locator;
  describe(name: string | null): Locator;
  description(): string | null;
  pressSequentially(text: string, options?: {delay?: number}): Promise<void>;
  innerHTML(): Promise<string>;
  innerText(): Promise<string>;
  isChecked(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  isEditable(): Promise<boolean>;
  allTextContents(): Promise<string[]>;
  allInnerTexts(): Promise<string[]>;
  getAttribute(name: string): Promise<string | null>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  hover(): Promise<void>;
  focus(): Promise<void>;
  blur(): Promise<void>;
  check(): Promise<void>;
  uncheck(): Promise<void>;
  press(key: string, options?: {delay?: number}): Promise<void>;
  evaluate<R, A = undefined>(fn: (node: Element, arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  evaluateAll<R, A = undefined>(fn: (nodes: Element[], arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  dblclick(): Promise<void>;
  click(options?: {timeout?: number; noWaitAfter?: boolean}): Promise<void>;
  fill(value: string, options?: ControlOptions): Promise<void>;
  selectText(options?: {timeout?: number}): Promise<void>;
  selectOption(values: SelectValues, options?: ControlOptions): Promise<string[]>;
  type(text: string, options?: {delay?: number}): Promise<void>;
  scrollIntoViewIfNeeded(options?: {timeout?: number}): Promise<void>;
  dispatchEvent(type: string, init?: object, options?: {timeout?: number}): Promise<void>;
  evaluateHandle<R, A = undefined>(fn: (node: Element, arg:A) => R | Promise<R>, arg?: A, options?: {timeout?: number}): Promise<JSHandle<R>>;
  waitForFunction<R, A = undefined>(fn: (node: Element, arg: A) => R | Promise<R>, arg?: A, options?: WaitOptions & {polling?: number | 'raf'}): Promise<JSHandle<R>>;
  elementHandle(options?: {timeout?: number}): Promise<ElementHandle>;
  elementHandles(): Promise<ElementHandle[]>;
  textContent(): Promise<string>;
  inputValue(): Promise<string>;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  expectText(value: string): Promise<void>;
}
