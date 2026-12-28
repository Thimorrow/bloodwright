export type { Android, AndroidBrowserOptions, AndroidServer, AndroidDevice, AndroidInput, AndroidKey, AndroidElementInfo, AndroidSelector, AndroidSocket, AndroidWebView } from './android.js';
export const _android: import('./android.js').Android;
import type { Download } from './downloads.js';
export type { Download } from './downloads.js';
import type { Buffer } from 'node:buffer';
import type { ElementHandle, JSHandle, PageHandles, SelectorWaitOptions } from './handles.js';
import type { APIRequestContext, APIResponse, ClientCertificate, HTTPCredentials, ProxySettings } from './api.js';
import type { FileChooser, InputFiles, SetInputFilesOptions } from './uploads.js';
import type { CaptureMethods, EmulateMediaOptions, ViewportSize } from './capture.js';
import type { CDPSession, Coverage } from './coverage.js';
export type { CDPSession, Coverage } from './coverage.js';
import type { Tracing } from './tracing.js';
export type {
  Tracing, TracingDisposable, TracingGroupOptions, TracingLocation, TracingSnapshotsOptions,
  TracingStartChunkOptions, TracingStartHarOptions, TracingStartOptions, TracingStopOptions,
} from './tracing.js';
import type { Screencast } from './screencast.js';
export type { Screencast } from './screencast.js';
export type { ViewportSize } from './capture.js';
import type { ContextStorageMethods, Geolocation, StorageStateInput, WebStorage } from './storage.js';
import type { Mouse, MouseButton, Keyboard, Touchscreen, DragOptions, DragAndDropOptions, PointerOptions } from './input.js';
export type { JSHandle, ElementHandle } from './handles.js';
export type { Cookie, Geolocation, StorageState, StorageStateInput, VirtualCredential, WebStorage } from './storage.js';
export type { FileChooser, FilePayload } from './uploads.js';
export type { APIRequestContext, APIRequestTracing, APIResponse, ClientCertificate, ProxySettings } from './api.js';
export { request } from './api.js';
export { errors } from './errors.js';

export interface SelectorEngine {
  query?(root: Document | Element, selector: string): Element | null;
  queryAll(root: Document | Element, selector: string): Iterable<Element>;
}
export const selectors: {
  register(name: string, script: string | (() => SelectorEngine) | {path: string} | {content: string}, options?: {contentScript?: boolean}): Promise<void>;
  setTestIdAttribute(name: string): void;
};

type OptionValue = string | ElementHandle | { label?: string; value?: string; index?: number };
export type SelectValues = OptionValue | readonly OptionValue[] | null;
export type TapOptions = PointerOptions & {
  modifiers?: ('Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift')[];
};
export type ClickOptions = TapOptions & {
  noWaitAfter?: boolean;
  button?: MouseButton;
  clickCount?: number;
  steps?: number;
};
type DoubleClickOptions = Omit<ClickOptions, 'clickCount' | 'noWaitAfter'>;
export type ControlOptions = WaitOptions & {force?: boolean};
export type { PointerOptions } from './input.js';
export interface AriaSnapshotOptions {
  signal?: AbortSignal;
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
/** Receives the start and outcome of the main API calls, without arguments, results or error messages. */
export interface Logger {
  isEnabled(name: string, severity: 'verbose'|'info'|'warning'|'error'): boolean;
  log(name: string, severity: 'verbose'|'info'|'warning'|'error', message: string|Error,
    args: ReadonlyArray<Object>, hints: {color?: string}): void;
}
export interface LaunchOptions {
  /** Installed Chrome distribution on macOS and Linux. */
  channel?: string;
  logger?: Logger;
  /** Milliseconds to wait after each browser action. Defaults to 0. */
  slowMo?: number;
  /** Used by every context without a proxy of its own. */
  proxy?: ProxySettings;
  downloadsPath?: string;
  artifactsDir?: string;
  /** Directory for intermediate context tracing files. */
  tracesDir?: string;
  driverPath?: string;
  executablePath?: string;
  /**
   * Defaults to true. A visible Chromium needs the full build from `./pw install --headed`,
   * and Linux a display.
   */
  headless?: boolean;
  /** Chromium only: `--remote-debugging-port=PORT`, `--site-per-process`, `--enable-features=WebMCP` or
   * `--disable-features=OverlayScrollbar,FluentOverlayScrollbar,OverlayScrollbars`.
   * Also accepts `--enable-features=AllowDevtoolsConnectedDiscard`, `--user-agent=VALUE` (printable ASCII), mock keychain, basic password store, no-proxy-server, disable-http2, third-party cookie phaseout
   * and explicit .test or .example host resolver mappings to 127.0.0.1.
   * Persistent full Chromium also accepts matching --load-extension and
   * --disable-extensions-except lists of absolute unpacked extension directories. */
  args?: readonly string[];
  /** Only Chromium's headless scrollbar default can be omitted. */
  /** Chromium only. The driver currently removes only --hide-scrollbars. */
  ignoreDefaultArgs?: boolean | readonly string[];
}
export interface PersistentContextOptions extends BrowserContextOptions, LaunchOptions {
  /** Maximum startup time in milliseconds. Defaults to 30000. Use 0 to disable it. */
  timeout?: number;
}
export interface ConnectOverCDPOptions {
  logger?: Logger;
  artifactsDir?: string;
  driverPath?: string;
  headers?: { [name: string]: string };
  /** Leave the download behavior of the browser's default context unchanged. */
  noDefaults?: boolean;
  /** Milliseconds to wait for busy pages. They appear later as `page` events. Defaults to 5000. */
  maxPageAttachTime?: number;
  /** Maximum time in milliseconds for discovery and the connection. Defaults to 30000. Use 0 to disable it. */
  timeout?: number;
}

export interface LaunchServerOptions extends LaunchOptions {
  /** Defaults to 127.0.0.1. Any other address exposes the browser to that network. */
  host?: string;
  /** Defaults to an ephemeral port. */
  port?: number;
  /** The secret path of the endpoint. Defaults to 32 random hexadecimal characters. */
  wsPath?: string;
  /** Accepted Host headers. Replaces the loopback default. */
  allowedHosts?: string[];
  timeout?: number;
}

export interface BrowserServerProcess extends NodeJS.EventEmitter {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface BrowserServer {
  wsEndpoint(): string;
  /** A handle with the browser's pid. It has no stdio streams. */
  process(): BrowserServerProcess;
  close(): Promise<void>;
  kill(): Promise<void>;
  on(event: 'close', listener: (exitCode: number | null, signal: NodeJS.Signals | null) => unknown): this;
  once(event: 'close', listener: (exitCode: number | null, signal: NodeJS.Signals | null) => unknown): this;
  off(event: 'close', listener: (exitCode: number | null, signal: NodeJS.Signals | null) => unknown): this;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
}

export interface ConnectOptions {
  headers?: Record<string, string>;
  /** Deadline for the connection and browser initialization in milliseconds. Zero disables it. */
  timeout?: number;
  slowMo?: number;
  logger?: Logger;
  /** Directory for videos, unless the server has one of its own. */
  artifactsDir?: string;
  /**
   * Hosts which the remote browser reaches through this process, for example
   * `<loopback>`, `*.app.test` or `*`. Needs a server started with `./pw run-server`.
   */
  exposeNetwork?: string;
}

/** A connection of the caller's own, which passes on parsed CDP messages. */
export interface ConnectionTransport {
  send(message: object): void;
  close(): void;
  onmessage?: (message: object) => void;
  onclose?: (reason?: string) => void;
}

export interface BindOptions {
  /** With neither host nor port, the server listens on a local pipe. */
  host?: string;
  port?: number;
  wsPath?: string;
  workspaceDir?: string;
  metadata?: Record<string, unknown>;
}

export interface BrowserType {
  name(): string;
  executablePath(): string;
  /** SELENIUM_REMOTE_URL selects a local Chromium Grid with an explicit loopback port. Closing the browser deletes the session. */
  launch(options?: LaunchOptions): Promise<Browser>;
  /** Chromium only. The profile must be inside the temporary directory. An empty path uses a new one. */
  launchPersistentContext(userDataDir: string, options?: PersistentContextOptions): Promise<BrowserContext>;
  /** Chromium only. */
  launchServer(options?: LaunchServerOptions): Promise<BrowserServer>;
  /** Chromium only. Connects to a Bloodwright server or bound browser over a local pipe
   * or a loopback ws:// or wss:// endpoint with an explicit port. */
  connect(wsEndpoint: string, options?: ConnectOptions): Promise<Browser>;
  connect(options: ConnectOptions & { wsEndpoint: string }): Promise<Browser>;
  /**
   * Chromium only. The endpoint must be a loopback address with an explicit port. Includes existing pages and their frames. The names `chrome` and
   * `chromium` and `remote-debugging://chromium?userDataDir=PATH` read the port from a temporary profile.
   */
  connectOverCDP(endpointURL: string, options?: ConnectOverCDPOptions): Promise<Browser>;
  connectOverCDP(transport: ConnectionTransport, options?: ConnectOverCDPOptions): Promise<Browser>;
  connectOverCDP(options: ConnectOverCDPOptions & ({ endpointURL: string } | { wsEndpoint: string })): Promise<Browser>;
}

export const blood: BrowserType;
export const chromium: BrowserType;
export const firefox: BrowserType;
export const webkit: BrowserType;

export interface RecordVideoOptions {
  /** Directory for one WebM file per page. Defaults to `artifactsDir` or a directory removed with the browser. */
  dir?: string;
  /** Defaults to the viewport scaled down to fit into 800 by 800, or 800 by 600 with a null viewport. */
  size?: ViewportSize;
  /** Frames per second. Defaults to 25. */
  fps?: number;
}
/** The file is complete once the page or its context has closed. */
export interface Video {
  /** Available at once, before the recording ends. */
  path(): Promise<string>;
  /** Waits for the end of the recording. Rejects after the browser has closed. */
  saveAs(path: string): Promise<void>;
  /** Waits for the end of the recording and pending copies. */
  delete(): Promise<void>;
}

export type BrowserHTTPCredentials = HTTPCredentials;
export interface BrowserContextOptions extends Omit<EmulateMediaOptions, 'media'> {
  /** Replaces the browser's logger for this context and its pages. */
  logger?: Logger;
  httpCredentials?: BrowserHTTPCredentials | BrowserHTTPCredentials[];
  /** Replaces the browser's proxy. Also applies to `context.request`. */
  proxy?: ProxySettings;
  /**
   * TLS client certificates by origin, for pages and `context.request`. The client checks the servers of
   * this context instead of the browser. A failed check gives a page with status 503.
   * Only use test credentials on a trusted host. Local browser contexts only. Unsupported on macOS WebKit.
   */
  clientCertificates?: readonly ClientCertificate[];
  strictSelectors?: boolean;
  /**
   * Locators find only visible elements, and first(), last() and nth() count only visible ones.
   * An explicit visible filter in the same position wins. Selector methods such as page.$$ are unaffected.
   * Defaults to false.
   */
  locateOnlyVisible?: boolean;
  serviceWorkers?: 'allow' | 'block';
  acceptDownloads?: boolean;
  /** Resolves relative navigation, URL assertions and string matchers. Leading * globs stay global. */
  baseURL?: string;
  storageState?: StorageStateInput;
  geolocation?: Geolocation;
  permissions?: readonly string[];
  javaScriptEnabled?: boolean;
  extraHTTPHeaders?: Record<string,string>;
  ignoreHTTPSErrors?: boolean;
  locale?: string;
  timezoneId?: string;
  userAgent?: string;
  hasTouch?: boolean;
  offline?: boolean;
  /** Ignores the page's Content-Security-Policy. Not supported in WebKit. */
  bypassCSP?: boolean;
  /** Defaults to 1280 by 720. Use null to keep the native window size. */
  viewport?: ViewportSize | null;
  /** Size reported by window.screen. Defaults to the viewport, or to the native screen in Firefox. */
  screen?: ViewportSize;
  deviceScaleFactor?: number;
  isMobile?: boolean;
  /** Requires the ffmpeg build installed by `./pw install`. */
  recordVideo?: RecordVideoOptions;
  /** Written by context.close(). An unknown value is -1 or missing in the file. */
  recordHar?: RecordHarOptions;
}
export interface RecordHarOptions {
  /** A path ending in .zip creates an archive. Existing links are not followed. */
  path: string;
  /** Defaults to attach for archives and to embed otherwise. */
  content?: 'embed' | 'attach' | 'omit';
  /** Use content: 'omit' instead. */
  omitContent?: boolean;
  /** minimal leaves out sizes, timings, cookies, addresses and pages. Defaults to full. */
  mode?: 'full' | 'minimal';
  urlFilter?: string | RegExp;
}
export interface RouteFromHAROptions {
  url?: string | RegExp;
  /** Requests without a recording are aborted by default. fallback passes them on. */
  notFound?: 'abort' | 'fallback';
  /** Record into the file instead of replaying it. */
  update?: boolean;
  /** Defaults to attach. */
  updateContent?: 'embed' | 'attach';
  /** Defaults to minimal. */
  updateMode?: 'full' | 'minimal';
}

export interface DeviceDescriptor {
  userAgent: string;
  viewport: ViewportSize;
  screen?: ViewportSize;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  defaultBrowserType: 'chromium' | 'firefox' | 'webkit';
}
/** Device settings from Playwright 1.66.1, ready to spread into newContext(). */
export const devices: Record<string, DeviceDescriptor>;

interface BrowserEvents {context: BrowserContext; disconnected: Browser}
export interface Browser extends ListenerMethods<BrowserEvents> {
  on<K extends keyof BrowserEvents>(event: K, handler: (value: BrowserEvents[K]) => void): this;
  once<K extends keyof BrowserEvents>(event: K, handler: (value: BrowserEvents[K]) => void): this;
  off<K extends keyof BrowserEvents>(event: K, handler: (value: BrowserEvents[K]) => void): this;
  browserType(): BrowserType;
  version(): string;
  newContext(options?: BrowserContextOptions): Promise<BrowserContext>;
  newPage(options?: BrowserContextOptions): Promise<Page>;
  contexts(): BrowserContext[];
  /** Chromium only. */
  newBrowserCDPSession(): Promise<CDPSession>;
  /** Chromium performance trace. Separate from context.tracing archives. */
  startTracing(page?: Page, options?: {path?: string; screenshots?: boolean; categories?: string[]}): Promise<void>;
  stopTracing(): Promise<Buffer>;
  isConnected(): boolean;
  isClosed(): boolean;
  /** Chromium with a CDP endpoint only, for example --remote-debugging-port=0. */
  bind(title: string, options?: BindOptions): Promise<{ endpoint: string }>;
  unbind(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
  on(event: 'disconnected', listener: (browser: Browser) => unknown): this;
  once(event: 'disconnected', listener: (browser: Browser) => unknown): this;
  off(event: 'disconnected', listener: (browser: Browser) => unknown): this;
  close(): Promise<void>;
}

/** Controls wall time and timers for the pages of a browser context. */
export interface Clock {
  /** Installs virtual timers. Time continues to run until paused. */
  install(options?: {time?: number | string | Date}): Promise<void>;
  /** Fixes Date.now() and new Date() at the given time. */
  setFixedTime(time: number | string | Date): Promise<void>;
  /** Sets wall time without advancing pending timers. */
  setSystemTime(time: number | string | Date): Promise<void>;
  pauseAt(time: number | string | Date): Promise<void>;
  /** Runs timers at their scheduled times for the given duration. */
  runFor(ticks: number | string): Promise<void>;
  /** Jumps ahead, firing each due timer at most once. */
  fastForward(ticks: number | string): Promise<void>;
  resume(): Promise<void>;
}

export interface Disposable {
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
export interface EvaluationOptions { exposeFunctions?: boolean }
type ScriptSource = string | {path: string} | {content: string};
type TagSource = {url: string} | {path: string} | {content: string};
interface Bindings {
  addInitScript<A = undefined>(fn: ((arg: A) => unknown) | ScriptSource, arg?: A, options?: EvaluationOptions): Promise<Disposable>;
  exposeFunction(name: string, callback: (...args: any[]) => unknown): Promise<Disposable>;
  exposeBinding(name: string, callback: (source: BindingSource, ...args: any[]) => unknown): Promise<Disposable>;
}
interface ListenerMethods<Events> {
  addListener<K extends keyof Events>(event: K, handler: (value: Events[K]) => void): this;
  removeListener<K extends keyof Events>(event: K, handler: (value: Events[K]) => void): this;
  prependListener<K extends keyof Events>(event: K, handler: (value: Events[K]) => void): this;
  prependOnceListener<K extends keyof Events>(event: K, handler: (value: Events[K]) => void): this;
  listenerCount<K extends keyof Events>(event: K, listener?: (value: Events[K]) => void): number;
  listeners<K extends keyof Events>(event: K): Array<(value: Events[K]) => void>;
  removeAllListeners(event?: keyof Events, options?: {behavior?: 'default' | 'wait' | 'ignoreErrors'}): Promise<void>;
}
export interface BrowserContext extends ContextStorageMethods, RouteMethods, Bindings, ListenerMethods<ContextEvents> {
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
  readonly clock: Clock;
  readonly tracing: Tracing;
  readonly request: APIRequestContext;
  setDefaultTimeout(ms: number): void;
  setDefaultNavigationTimeout(ms: number | undefined): void;
  setHTTPCredentials(credentials: BrowserHTTPCredentials | BrowserHTTPCredentials[] | null): Promise<void>;
  setExtraHTTPHeaders(headers: Record<string,string>): Promise<void>;
  setOffline(offline: boolean): Promise<void>;
  on<K extends keyof ContextEvents>(event: K, handler: (value: ContextEvents[K]) => void): this;
  once<K extends keyof ContextEvents>(event: K, handler: (value: ContextEvents[K]) => void): this;
  off<K extends keyof ContextEvents>(event: K, handler: (value: ContextEvents[K]) => void): this;
  waitForEvent<K extends keyof ContextEvents>(event: K, options?: WaitEvent<ContextEvents[K]>): Promise<ContextEvents[K]>;
  browser(): Browser;
  newPage(options?: {background?: boolean}): Promise<Page>;
  /** Chromium only. A child frame needs its own renderer process. */
  newCDPSession(page: Page | Frame): Promise<CDPSession>;
  pages(): Page[];
  /** @deprecated Manifest V2 background pages were removed. Always returns an empty array. */
  backgroundPages(): Page[];
  /** Currently running service workers. Only Chromium reports these targets. */
  serviceWorkers(): Worker[];
  isClosed(): boolean;
  close(options?: {reason?: string}): Promise<void>;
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
  /** Without a selector, search this frame and its same-origin descendants. Matches in different frames are ambiguous. */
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
  timing(): import('./api.js').ResourceTiming;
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
  serviceWorker(): Worker | null;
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
  fetch(options?: RouteOverrides & {maxRedirects?: number; maxRetries?: number; timeout?: number}): Promise<APIResponse>;
  fulfill(options?: {status?: number; json?: unknown; body?: string | Buffer; contentType?: string; headers?: Record<string,string>; path?: string; response?: APIResponse}): Promise<void>;
  abort(code?: string): Promise<void>;
  continue(options?: RouteOverrides): Promise<void>;
  fallback(options?: RouteOverrides): Promise<void>;
}
export interface ConsoleMessage {
  page(): Page | null;
  worker(): Worker | null;
  type(): string;
  text(): string;
  args(): JSHandle<any>[];
  location(): { url: string; line: number; column: number; lineNumber: number; columnNumber: number };
  timestamp(): number;
}
interface ListenerEvents {
  /** An exception or rejection from a client listener. */
  error: unknown;
}
interface WorkerEvents extends ListenerEvents {
  close: Worker;
  console: ConsoleMessage;
}
export interface Worker extends ListenerMethods<WorkerEvents> {
  url(): string;
  evaluate<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  evaluate<R extends number | boolean | bigint>(expression: R): Promise<R extends boolean ? boolean : number>;
  evaluate<R = unknown>(expression: string): Promise<R>;
  evaluateHandle<R, A = undefined>(fn: (arg: A) => R | Promise<R>, arg?: A): Promise<JSHandle<R>>;
  evaluateHandle<R extends number | boolean | bigint>(expression: R): Promise<JSHandle<R extends boolean ? boolean : number>>;
  evaluateHandle<R = unknown>(expression: string): Promise<JSHandle<R>>;
  on<K extends keyof WorkerEvents>(event: K, handler: (value: WorkerEvents[K]) => void): this;
  once<K extends keyof WorkerEvents>(event: K, handler: (value: WorkerEvents[K]) => void): this;
  off<K extends keyof WorkerEvents>(event: K, handler: (value: WorkerEvents[K]) => void): this;
  waitForEvent<K extends keyof WorkerEvents>(event: K, options?: WaitEvent<WorkerEvents[K]>): Promise<WorkerEvents[K]>;
}
export interface Frame extends Queries {
  name(): string;
  url(): string;
  page(): Page;
  parentFrame(): Frame | null;
  /** Returns the embedding element in its parent frame. Rejects for a detached or main frame. */
  frameElement(): Promise<ElementHandle<HTMLIFrameElement | HTMLFrameElement>>;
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
  focus: Page['focus'];
  blur: Page['blur'];
  check: Page['check'];
  uncheck: Page['uncheck'];
  setChecked: Page['setChecked'];
  dblclick: Page['dblclick'];
  type: Page['type'];
  selectOption: Page['selectOption'];
  dispatchEvent: Page['dispatchEvent'];
  tap: Page['tap'];
  setInputFiles: Page['setInputFiles'];
  dragAndDrop: Page['dragAndDrop'];
  fill: Page['fill'];
  setContent: Page['setContent'];
  content: Page['content'];
  title: Page['title'];
  innerHTML: Page['innerHTML'];
  innerText: Page['innerText'];
  textContent: Page['textContent'];
  inputValue: Page['inputValue'];
  getAttribute: Page['getAttribute'];
  isVisible: Page['isVisible'];
  isHidden: Page['isHidden'];
  isEnabled: Page['isEnabled'];
  isDisabled: Page['isDisabled'];
  isChecked: Page['isChecked'];
  isEditable: Page['isEditable'];
  waitForNavigation: Page['waitForNavigation'];
  waitForTimeout: Page['waitForTimeout'];
  addScriptTag: Page['addScriptTag'];
  addStyleTag: Page['addStyleTag'];
  press: Page['press'];
  goto: Page['goto'];
  waitForURL: Page['waitForURL'];
  waitForLoadState: Page['waitForLoadState'];
  /** Chromium launched with `--enable-features=WebMCP` only. */
  readonly webmcp: WebMCP;
}
export interface WebMCPTool {
  name: string;
  description: string;
  inputSchema?: any;
  annotations?: {readOnly?: boolean; untrustedContent?: boolean; consequential?: boolean};
}
/** Names, descriptions, schemas and results come from the page. Treat them as untrusted. */
export interface WebMCP {
  tools(options?: {timeout?: number}): Promise<WebMCPTool[]>;
  /** A timeout ends the wait, but does not stop the tool. */
  callTool(name: string, input?: any, options?: {timeout?: number}): Promise<any>;
}
export interface BindingSource { page: Page; context: BrowserContext; frame: Frame }
interface NetworkEvents extends ListenerEvents {
  request: Request;
  requestfailed: Request;
  requestfinished: Request;
  response: Response;
}
export interface Dialog {
  page(): Page | null;
  message(): string;
  type(): string;
  defaultValue(): string;
  accept(promptText?: string): Promise<void>;
  dismiss(): Promise<void>;
}
export interface WebError {
  page(): Page | null;
  error(): Error;
  location(): {url: string; line: number; column: number};
}
interface ContextEvents extends NetworkEvents {
  /** @deprecated Manifest V2 background pages were removed. This event never fires. */
  backgroundpage: Page;
  serviceworker: Worker;
  pageload: Page;
  dialog: Dialog;
  dialogclosed: Dialog;
  frameattached: Frame;
  framedetached: Frame;
  framenavigated: Frame;
  download: Download;
  page: Page;
  pageclose: Page;
  close: BrowserContext;
  console: ConsoleMessage;
  weberror: WebError;
}
interface WebSocketEvents extends ListenerEvents {
  framesent: {payload: string | Buffer};
  framereceived: {payload: string | Buffer};
  socketerror: string;
  close: WebSocket;
}
export interface WebSocket {
  url(): string;
  isClosed(): boolean;
  on<K extends keyof WebSocketEvents>(event: K, handler: (value: WebSocketEvents[K]) => void): this;
  once<K extends keyof WebSocketEvents>(event: K, handler: (value: WebSocketEvents[K]) => void): this;
  off<K extends keyof WebSocketEvents>(event: K, handler: (value: WebSocketEvents[K]) => void): this;
  addListener: WebSocket['on'];
  removeListener: WebSocket['off'];
  prependListener: WebSocket['on'];
  waitForEvent<K extends keyof WebSocketEvents>(event: K, options?: WaitEvent<WebSocketEvents[K]>): Promise<WebSocketEvents[K]>;
}
export interface WebSocketRoute extends AsyncDisposable {
  url(): string;
  protocols(): string[];
  connectToServer(): WebSocketRoute;
  send(message: string | Buffer): void;
  onMessage(handler: (message: string | Buffer) => void): void;
  onClose(handler: (code: number | undefined, reason: string | undefined) => void): void;
  close(options?: {code?: number; reason?: string}): Promise<void>;
}
interface PageEvents extends NetworkEvents {
  crash: Page;
  dialog: Dialog;
  dialogclosed: Dialog;
  websocket: WebSocket;
  worker: Worker;
  download: Download;
  filechooser: FileChooser;
  popup: Page;
  console: ConsoleMessage;
  pageerror: Error;
  frameattached: Frame;
  framedetached: Frame;
  framenavigated: Frame;
  close: Page;
  load: Page;
  domcontentloaded: Page;
}
type EventPredicate<T> = (value: T) => boolean | Promise<boolean>;
export interface HistoryOptions { filter?: 'all' | 'since-navigation' }
export type RouteHandler = (route: Route, request: Request) => void | Promise<void>;
type RouteURLPattern = typeof globalThis extends { URLPattern: { prototype: infer T } } ? T : never;
type RoutePattern = string | RegExp | RouteURLPattern | ((url: URL) => boolean);
interface RouteMethods {
  route(pattern: RoutePattern, handler: RouteHandler, options?: {times?: number}): Promise<void>;
  /** Answers requests from a .har file or a .zip archive. */
  routeFromHAR(har: string, options?: RouteFromHAROptions): Promise<void>;
  routeWebSocket(pattern: RoutePattern, handler: (route: WebSocketRoute) => unknown): Promise<void>;
  unroute(pattern: RoutePattern, handler?: RouteHandler): Promise<void>;
  unrouteAll(options?: {behavior?: 'default' | 'wait' | 'ignoreErrors'}): Promise<void>;
}
export type LoadState = 'load' | 'commit' | 'domcontentloaded' | 'networkidle';
export interface NavigationOptions { waitUntil?: LoadState; timeout?: number }
export interface GotoOptions extends NavigationOptions { referer?: string }
type WaitOptions = {timeout?: number; signal?: AbortSignal};
type WaitEvent<T> = EventPredicate<T> | (WaitOptions & {predicate?: EventPredicate<T>});
export interface Page extends Queries, RouteMethods, Bindings, ListenerMethods<PageEvents>, PageHandles, Omit<CaptureMethods, '_locatorScreenshot'> {
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
  readonly clock: Clock;
  readonly screencast: Screencast;
  /** Chromium only. */
  readonly coverage: Coverage;
  /** Tools of the main frame. Chromium launched with `--enable-features=WebMCP` only. */
  readonly webmcp: WebMCP;
  readonly localStorage: WebStorage;
  readonly sessionStorage: WebStorage;
  readonly mouse: Mouse;
  readonly keyboard: Keyboard;
  readonly touchscreen: Touchscreen;
  readonly request: APIRequestContext;
  workers(): Worker[];
  waitForRequest(pattern: string | RegExp | EventPredicate<Request>, options?: WaitOptions): Promise<Request>;
  waitForResponse(pattern: string | RegExp | EventPredicate<Response>, options?: WaitOptions): Promise<Response>;
  requests(): Promise<Request[]>;
  /** Null unless the context was created with `recordVideo`. */
  video(): Video | null;
  setDefaultTimeout(ms: number): void;
  setDefaultNavigationTimeout(ms: number | undefined): void;
  setExtraHTTPHeaders(headers: Record<string,string>): Promise<void>;
  setInputFiles(selector: string, files: InputFiles, options?: SetInputFilesOptions & {signal?: AbortSignal}): Promise<void>;
  isHidden(selector: string): Promise<boolean>;
  setChecked(selector: string, value: boolean, options?: PointerOptions): Promise<void>;
  innerHTML(selector: string, options?: WaitOptions): Promise<string>;
  innerText(selector: string, options?: WaitOptions): Promise<string>;
  isChecked(selector: string, options?: WaitOptions): Promise<boolean>;
  isEnabled(selector: string, options?: WaitOptions): Promise<boolean>;
  isDisabled(selector: string, options?: WaitOptions): Promise<boolean>;
  isEditable(selector: string, options?: WaitOptions): Promise<boolean>;
  allTextContents(selector: string): Promise<string[]>;
  allInnerTexts(selector: string): Promise<string[]>;
  getAttribute(selector: string, name: string, options?: WaitOptions & {strict?: boolean}): Promise<string | null>;
  boundingBox(selector: string): Promise<{ x: number; y: number; width: number; height: number } | null>;
  /** During a native drag, trusted dragenter and dragover events also confirm hover delivery. */
  hover(selector: string, options?: PointerOptions): Promise<void>;
  focus(selector: string, options?: WaitOptions): Promise<void>;
  blur(selector: string, options?: WaitOptions): Promise<void>;
  check(selector: string, options?: PointerOptions): Promise<void>;
  uncheck(selector: string, options?: PointerOptions): Promise<void>;
  bringToFront(): Promise<void>;
  /** Wait until the inspector or `playwright.resume()` in the page continues. */
  pause(): Promise<void>;
  /** Highlight elements under the mouse and return a locator for the clicked one. */
  pickLocator(): Promise<Locator>;
  cancelPickLocator(): Promise<void>;
  requestGC(): Promise<void>;
  addScriptTag(options: TagSource & {type?: string}): Promise<ElementHandle<HTMLScriptElement>>;
  addStyleTag(options: TagSource): Promise<ElementHandle<HTMLLinkElement | HTMLStyleElement>>;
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
  waitForNavigation(options?: NavigationOptions & {url?: RoutePattern}): Promise<Response | null>;
  waitForURL(url: RoutePattern, options?: NavigationOptions): Promise<void>;
  waitForLoadState(state?: LoadState, options?: {timeout?: number}): Promise<void>;
  /** The page that opened this popup, or null. */
  opener(): Promise<Page | null>;
  context(): BrowserContext;
  isClosed(): boolean;
  /** With runBeforeUnload, request a close without waiting for the dialog decision. Closing the context accepts a pending unload. */
  close(options?: {reason?: string; runBeforeUnload?: boolean}): Promise<void>;
  addLocatorHandler(locator: Locator, handler: (locator: Locator) => Promise<unknown> | unknown,
    options?: {times?: number; noWaitAfter?: boolean}): Promise<void>;
  removeLocatorHandler(locator: Locator): Promise<void>;
  snapshot(): Promise<{ title: string; truncated: boolean; elements: { ref: string; role: string; name: string; disabled?: boolean; checked?: boolean }[] }>;
  goto(url: string, options?: GotoOptions): Promise<Response | null>;
  reload(options?: NavigationOptions): Promise<Response | null>;
  goBack(options?: NavigationOptions): Promise<Response | null>;
  goForward(options?: NavigationOptions): Promise<Response | null>;
  url(): string;
  setContent(html: string, options?: NavigationOptions): Promise<void>;
  title(): Promise<string>;
  urlAsync(): Promise<string>;
  content(options?: {includeShadow?: boolean}): Promise<string>;
  press(selector: string, key: string, options?: WaitOptions & {delay?: number}): Promise<void>;
  hideHighlight(): Promise<void>;
  dragAndDrop(source: string, target: string, options?: DragAndDropOptions): Promise<void>;
  ariaSnapshot(options?: AriaSnapshotOptions): Promise<string>;
  ariaSnapshotJSON(options?: AriaSnapshotOptions): Promise<Array<string | AriaSnapshotNode>>;
  getByRef(ref: string): Locator;
  /** Return the first match, or null once the hidden or detached condition holds. */
  waitForSelector(selector: string, options?: SelectorWaitOptions & {state?: 'visible' | 'attached'}): Promise<ElementHandle>;
  waitForSelector(selector: string, options: SelectorWaitOptions & {state: 'hidden' | 'detached'}): Promise<null>;
  waitForSelector(selector: string, options?: SelectorWaitOptions): Promise<ElementHandle | null>;
  $eval<R, A = undefined>(selector: string, fn: (node: Element, arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  $$eval<R, A = undefined>(selector: string, fn: (nodes: Element[], arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  dblclick(selector: string, options?: DoubleClickOptions & {strict?: boolean}): Promise<void>;
  tap(selector: string, options?: TapOptions & {strict?:boolean}): Promise<void>;
  click(selector: string, options?: ClickOptions & {strict?: boolean}): Promise<void>;
  fill(selector: string, value: string, options?: ControlOptions): Promise<void>;
  selectText(selector: string, options?: WaitOptions): Promise<void>;
  selectOption(selector: string, values: SelectValues, options?: ControlOptions): Promise<string[]>;
  dispatchEvent(selector: string, type: string, init?: object, options?: WaitOptions): Promise<void>;
  type(selector: string, text: string, options?: WaitOptions & {delay?: number}): Promise<void>;
  textContent(selector: string, options?: WaitOptions & {strict?: boolean}): Promise<string>;
  inputValue(selector: string, options?: WaitOptions & {strict?: boolean}): Promise<string>;
  count(selector: string): Promise<number>;
  isVisible(selector: string): Promise<boolean>;
  expectText(selector: string, value: string): Promise<void>;
}

export interface Locator extends Queries {
  /** Generate a reusable locator for the current match, including an AI snapshot reference. */
  normalize(): Promise<Locator>;
  toString(): string;
  setInputFiles(files: InputFiles, options?: SetInputFilesOptions & {signal?: AbortSignal}): Promise<void>;
  page(): Page;
  isHidden(): Promise<boolean>;
  clear(options?: ControlOptions): Promise<void>;
  setChecked(value: boolean, options?: PointerOptions): Promise<void>;
  contentFrame(): FrameLocator;
  drop(payload: {files?: InputFiles; data?: Record<string, string>}, options?: Pick<PointerOptions, 'timeout' | 'position' | 'signal'>): Promise<void>;
  highlight(options?: {style?: string | Record<string, string | number>}): Promise<Disposable>;
  hideHighlight(): Promise<void>;
  dragTo(target: Locator, options?: DragOptions): Promise<void>;
  ariaSnapshot: Page['ariaSnapshot'];
  ariaSnapshotJSON: Page['ariaSnapshotJSON'];
  screenshot(options?: import('./capture.js').LocatorScreenshotOptions): Promise<Buffer>;
  /** Wait strictly across DOM replacements. A zero timeout leaves the wait active until cancelled or satisfied. */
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
  pressSequentially(text: string, options?: WaitOptions & {delay?: number}): Promise<void>;
  innerHTML(options?: WaitOptions): Promise<string>;
  innerText(options?: WaitOptions): Promise<string>;
  isChecked(options?: WaitOptions): Promise<boolean>;
  isEnabled(options?: WaitOptions): Promise<boolean>;
  isDisabled(options?: WaitOptions): Promise<boolean>;
  isEditable(options?: WaitOptions): Promise<boolean>;
  allTextContents(): Promise<string[]>;
  allInnerTexts(): Promise<string[]>;
  getAttribute(name: string, options?: WaitOptions): Promise<string | null>;
  boundingBox(options?: WaitOptions): Promise<{ x: number; y: number; width: number; height: number } | null>;
  /** During a native drag, trusted dragenter and dragover events also confirm hover delivery. */
  hover(options?: PointerOptions): Promise<void>;
  focus(options?: WaitOptions): Promise<void>;
  blur(options?: WaitOptions): Promise<void>;
  check(options?: PointerOptions): Promise<void>;
  uncheck(options?: PointerOptions): Promise<void>;
  press(key: string, options?: WaitOptions & {delay?: number}): Promise<void>;
  evaluate<R, A = undefined>(fn: (node: Element, arg:A) => R | Promise<R>, arg?: A, options?: EvaluationOptions & WaitOptions): Promise<R>;
  evaluateAll<R, A = undefined>(fn: (nodes: Element[], arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  dblclick(options?: DoubleClickOptions): Promise<void>;
  tap(options?: TapOptions): Promise<void>;
  click(options?: ClickOptions): Promise<void>;
  fill(value: string, options?: ControlOptions): Promise<void>;
  selectText(options?: WaitOptions): Promise<void>;
  selectOption(values: SelectValues, options?: ControlOptions): Promise<string[]>;
  type(text: string, options?: WaitOptions & {delay?: number}): Promise<void>;
  scrollIntoViewIfNeeded(options?: WaitOptions): Promise<void>;
  dispatchEvent(type: string, init?: object, options?: WaitOptions): Promise<void>;
  evaluateHandle<R, A = undefined>(fn: (node: Element, arg:A) => R | Promise<R>, arg?: A, options?: EvaluationOptions & WaitOptions): Promise<JSHandle<R>>;
  waitForFunction<R, A = undefined>(fn: (node: Element, arg: A) => R | Promise<R>, arg?: A, options?: WaitOptions & {polling?: number | 'raf'}): Promise<JSHandle<R>>;
  elementHandle(options?: WaitOptions): Promise<ElementHandle>;
  elementHandles(): Promise<ElementHandle[]>;
  textContent(options?: WaitOptions): Promise<string>;
  inputValue(options?: WaitOptions): Promise<string>;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  expectText(value: string): Promise<void>;
}
