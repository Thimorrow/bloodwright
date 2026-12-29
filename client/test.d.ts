export type { Android, AndroidBrowserOptions, AndroidServer, AndroidDevice, AndroidInput, AndroidKey, AndroidElementInfo, AndroidSelector, AndroidSocket, AndroidWebView } from './index.js';
import type { Buffer } from 'node:buffer';
import type { APIRequestContext, APIResponse, Browser, BrowserContext, BrowserContextOptions, DeviceDescriptor, Locator, Page } from './index.js';
import type { ScreenshotOptions, ViewportSize } from './capture.js';
import type { TracingStartOptions } from './tracing.js';
import type { FixtureOptions, TestFixture, WorkerFixture } from './fixtures.js';
import type { ScreenshotAssertionOptions } from './expect.js';

export { chromium, firefox, webkit, blood, selectors, request, errors, devices, _android } from './index.js';
export type { Dialog, WebError, Disposable, EvaluationOptions, LaunchOptions, Browser, BrowserContext, BrowserContextOptions, Request, Response, APIRequestContext, APIResponse, JSHandle, ElementHandle, Download, FileChooser, Cookie, Route, RouteHandler, Page, Locator, Frame, FrameLocator, AriaSnapshotNode, FilePayload, ConsoleMessage, WebSocket, WebSocketRoute, Worker, BindingSource, Clock } from './index.js';
export type { FixtureOptions, TestFixture, WorkerFixture } from './fixtures.js';

declare global {
  namespace PlaywrightTest {
    interface Matchers<R, T = unknown> {}
    interface ExpectMatcherUtils {
      matcherHint(matcherName: string, received?: any, expected?: any, options?: {
        comment?: string;
        expectedColor?: (str: string) => string;
        isNot?: boolean;
        promise?: string;
        receivedColor?: (str: string) => string;
        secondArgument?: string;
        secondArgumentColor?: (str: string) => string;
      }): string;
      printExpected(value: unknown): string;
      printReceived(value: unknown): string;
      stringify(object: unknown, maxDepth?: number): string;
      [key: string]: any;
    }
  }
}

export interface MatcherReturnType {
  message?: () => string;
  pass: boolean;
  name?: string;
  expected?: unknown;
  actual?: unknown;
  log?: string[];
}

export interface ExpectMatcherState {
  isNot?: boolean;
  promise?: string;
  timeout: number;
  utils: PlaywrightTest.ExpectMatcherUtils;
  equals(a: unknown, b: unknown, customTesters?: Array<any>, strictCheck?: boolean): boolean;
  currentTestName?: string;
  testPath?: string;
}

type ExpectText = string | RegExp;
type ExpectTexts = ExpectText | readonly ExpectText[];
type ExpectURLPattern = typeof globalThis extends { URLPattern: { prototype: infer T } } ? T : never;
interface ExpectWait { timeout?: number; signal?: AbortSignal }
interface ExpectTextOptions extends ExpectWait { ignoreCase?: boolean; useInnerText?: boolean }
type ExpectSnapshotOptions = Pick<ScreenshotAssertionOptions, 'threshold' | 'maxDiffPixels' | 'maxDiffPixelRatio'>;

interface BaseValueMatchers<R> {
  toBe(expected: unknown): R;
  toBeDefined(): R;
  toBeFalsy(): R;
  toBeNull(): R;
  toBeTruthy(): R;
  toBeUndefined(): R;
}

interface ValueMatchers<R> extends BaseValueMatchers<R> {
  toEqual(expected: unknown): R;
  toStrictEqual(expected: unknown): R;
  toMatchObject(expected: object): R;
  toBeNaN(): R;
  toHaveLength(expected: number): R;
  toBeInstanceOf(expected: Function): R;
  toBeGreaterThan(expected: number | bigint): R;
  toBeGreaterThanOrEqual(expected: number | bigint): R;
  toBeLessThan(expected: number | bigint): R;
  toBeLessThanOrEqual(expected: number | bigint): R;
  toBeCloseTo(expected: number, digits?: number): R;
  toMatch(expected: ExpectText): R;
  toMatchSnapshot(name: string | readonly string[], options?: ExpectSnapshotOptions): R;
  toMatchSnapshot(options?: ExpectSnapshotOptions & { name?: string | readonly string[] }): R;
  toContain(expected: unknown): R;
  toContainEqual(expected: unknown): R;
  toHaveProperty(path: string | readonly string[], expected?: unknown): R;
  toThrow(expected?: unknown): R;
  toThrowError(expected?: unknown): R;
  toPass(options?: { timeout?: number; intervals?: number[] }): Promise<void>;
}

interface PageOnlyMatchers {
  toHaveTitle(expected: ExpectText, options?: ExpectWait): Promise<void>;
  toHaveURL(expected: ExpectText | ((url: URL) => boolean) | ExpectURLPattern, options?: ExpectWait & { ignoreCase?: boolean }): Promise<void>;
  toHaveScreenshot(name?: string | readonly string[], options?: ScreenshotAssertionOptions): Promise<void>;
  toHaveScreenshot(options: ScreenshotAssertionOptions & { name?: string | readonly string[] }): Promise<void>;
  toMatchAriaSnapshot(expected: string, options?: ExpectWait): Promise<void>;
  toMatchAriaSnapshot(options?: ExpectWait & { name?: string }): Promise<void>;
}

interface LocatorOnlyMatchers {
  toBeVisible(options?: ExpectWait & { visible?: boolean }): Promise<void>;
  toBeHidden(options?: ExpectWait): Promise<void>;
  toBeAttached(options?: ExpectWait & { attached?: boolean }): Promise<void>;
  toBeChecked(options?: ExpectWait & { checked?: boolean; indeterminate?: boolean }): Promise<void>;
  toBeEnabled(options?: ExpectWait & { enabled?: boolean }): Promise<void>;
  toBeDisabled(options?: ExpectWait): Promise<void>;
  toBeEditable(options?: ExpectWait & { editable?: boolean }): Promise<void>;
  toBeFocused(options?: ExpectWait): Promise<void>;
  toBeEmpty(options?: ExpectWait): Promise<void>;
  toBeInViewport(options?: ExpectWait & { ratio?: number }): Promise<void>;
  toHaveScreenshot(name?: string | readonly string[], options?: ScreenshotAssertionOptions): Promise<void>;
  toHaveScreenshot(options: ScreenshotAssertionOptions & { name?: string | readonly string[] }): Promise<void>;
  toMatchAriaSnapshot(expected: string, options?: ExpectWait): Promise<void>;
  toMatchAriaSnapshot(options?: ExpectWait & { name?: string }): Promise<void>;
  toHaveText(expected: ExpectTexts, options?: ExpectTextOptions): Promise<void>;
  toContainText(expected: ExpectTexts, options?: ExpectTextOptions): Promise<void>;
  toHaveId(expected: ExpectText, options?: ExpectWait): Promise<void>;
  toHaveClass(expected: ExpectTexts, options?: ExpectWait): Promise<void>;
  toContainClass(expected: string | readonly string[], options?: ExpectWait): Promise<void>;
  toHaveValue(expected: ExpectText, options?: ExpectWait): Promise<void>;
  toHaveValues(expected: readonly ExpectText[], options?: ExpectWait): Promise<void>;
  toHaveRole(expected: string, options?: ExpectWait): Promise<void>;
  toHaveAccessibleName(expected: ExpectText, options?: ExpectTextOptions): Promise<void>;
  toHaveAccessibleDescription(expected: ExpectText, options?: ExpectTextOptions): Promise<void>;
  toHaveAccessibleErrorMessage(expected: ExpectText, options?: ExpectTextOptions): Promise<void>;
  toHaveAttribute(name: string, options?: ExpectWait): Promise<void>;
  toHaveAttribute(name: string, expected: ExpectText, options?: ExpectWait & { ignoreCase?: boolean }): Promise<void>;
  toHaveCSS(name: string, expected: ExpectText, options?: ExpectWait & { pseudo?: string }): Promise<void>;
  toHaveJSProperty(name: string, expected: unknown, options?: ExpectWait): Promise<void>;
  toHaveCount(expected: number, options?: ExpectWait): Promise<void>;
}

interface APIResponseOnlyMatchers {
  toBeOK(): Promise<void>;
}

type IsAny<T> = 0 extends 1 & T ? true : false;
type CustomFor<M, Receiver, R> = {
  [K in keyof M as M[K] extends (receiver: infer Rec, ...args: any[]) => any
    ? (IsAny<Receiver> extends true ? true : Receiver extends Rec ? true : false) extends true ? K : never
    : never]:
  M[K] extends (receiver: any, ...args: infer A) => infer Result
    ? (...args: A) => Result extends Promise<any> ? Promise<void> : R
    : never;
};

type PageAssertion<M> = PageOnlyMatchers & BaseValueMatchers<void> & PlaywrightTest.Matchers<void, Page> & CustomFor<M, Page, void> & {
  not: PageAssertion<M>;
};
type LocatorAssertion<M> = LocatorOnlyMatchers & BaseValueMatchers<void> & PlaywrightTest.Matchers<void, Locator> & CustomFor<M, Locator, void> & {
  not: LocatorAssertion<M>;
};
type APIResponseAssertion<M> = APIResponseOnlyMatchers & BaseValueMatchers<void> & PlaywrightTest.Matchers<void, APIResponse> & CustomFor<M, APIResponse, void> & {
  not: APIResponseAssertion<M>;
};
type AnyAssertion<M> = PageOnlyMatchers & LocatorOnlyMatchers & APIResponseOnlyMatchers & ValueMatchers<void> &
  PlaywrightTest.Matchers<void, any> & CustomFor<M, any, void> & {
    not: AnyAssertion<M>;
    resolves: ValueMatchers<Promise<void>> & APIResponseOnlyMatchers & PlaywrightTest.Matchers<Promise<void>, any> & CustomFor<M, any, Promise<void>> & {
      not: ValueMatchers<Promise<void>> & APIResponseOnlyMatchers & PlaywrightTest.Matchers<Promise<void>, any> & CustomFor<M, any, Promise<void>>;
    };
    rejects: ValueMatchers<Promise<void>> & APIResponseOnlyMatchers & PlaywrightTest.Matchers<Promise<void>, any> & CustomFor<M, any, Promise<void>> & {
      not: ValueMatchers<Promise<void>> & APIResponseOnlyMatchers & PlaywrightTest.Matchers<Promise<void>, any> & CustomFor<M, any, Promise<void>>;
    };
  };
type GenericPromiseAssertion<T, M> = Omit<ValueMatchers<Promise<void>>, 'toPass' | 'toMatchSnapshot'> &
  PlaywrightTest.Matchers<Promise<void>, T> & CustomFor<M, T, Promise<void>> & {
    not: GenericPromiseAssertion<T, M>;
  };
type GenericAssertion<T, M> = ValueMatchers<void> & PlaywrightTest.Matchers<void, T> & CustomFor<M, T, void> & {
  not: GenericAssertion<T, M>;
  resolves: GenericPromiseAssertion<T, M>;
  rejects: GenericPromiseAssertion<T, M>;
};

type ExpectReturn<T, M> =
  IsAny<T> extends true ? AnyAssertion<M> :
  T extends Page ? PageAssertion<M> :
  T extends Locator ? LocatorAssertion<M> :
  T extends APIResponse ? APIResponseAssertion<M> :
  GenericAssertion<T, M>;

interface PollOptions { message?: string; timeout?: number; intervals?: number[] }
type PollMatchers<M> = Omit<ValueMatchers<Promise<void>>, 'toPass' | 'toMatchSnapshot'> &
  PlaywrightTest.Matchers<Promise<void>, unknown> & CustomFor<M, any, Promise<void>> & { not: PollMatchers<M> };
type Poll<M> = (actual: () => unknown, options?: string | PollOptions) => PollMatchers<M>;

type CustomMatcherFn = (this: ExpectMatcherState, receiver: any, ...args: any[]) => MatcherReturnType | Promise<MatcherReturnType>;
type CustomAsymmetric<M> = {
  [K in keyof M]: M[K] extends (receiver: any, ...args: infer A) => any ? (...args: A) => any : never;
};
interface NotAsymmetricMatchers {
  objectContaining(expected: object): any;
  arrayContaining(expected: readonly unknown[]): any;
  arrayOf(expected: unknown): any;
  stringContaining(expected: string): any;
  stringMatching(expected: ExpectText): any;
}

export interface Expect<M = {}> {
  <T>(actual: T, message?: string | { message?: string }): ExpectReturn<T, M>;
  soft: {
    <T>(actual: T, message?: string | { message?: string }): ExpectReturn<T, M>;
    poll: Poll<M>;
  };
  poll: Poll<M>;
  configure(options: { timeout?: number; soft?: boolean; message?: string }): Expect<M>;
  extend<T extends Record<string, CustomMatcherFn>>(matchers: T & ThisType<ExpectMatcherState>): Expect<M & T>;
  getState(): ExpectMatcherState;
  any(constructor: Function): any;
  anything(): any;
  objectContaining(expected: object): any;
  arrayContaining(expected: readonly unknown[]): any;
  arrayOf(expected: unknown): any;
  stringContaining(expected: string): any;
  stringMatching(expected: ExpectText): any;
  closeTo(expected: number, digits?: number): any;
  not: NotAsymmetricMatchers & CustomAsymmetric<M>;
}

export const expect: Expect;

type CombinedMatchers<T extends readonly unknown[]> = T extends readonly [Expect<infer Head>, ...infer Tail]
  ? Head & CombinedMatchers<Tail> : {};
export function mergeExpects<T extends readonly Expect<any>[]>(...assertions: T): Expect<CombinedMatchers<T>>;

// A function-valued fixture must be supplied through use(), since a bare
// function in a fixture definition is always invoked as a factory.
type LiteralFixture<T> = T extends Function ? never : T;
export type TestFixtureValue<T, Args> = LiteralFixture<T> | TestFixture<T, Args>;
export type WorkerFixtureValue<T, Args> = LiteralFixture<T> | WorkerFixture<T, Args>;

type Override<Value, Scope> = Value | [Value, Pick<FixtureOptions, 'timeout' | 'box' | 'title'> & { scope: Scope }];

/** Overrides keep their original scope. Only new fixtures may opt into auto or option. */
export type Fixtures<T = {}, W = {}, ParentTest = {}, ParentWorker = {}> = {
  [K in keyof ParentWorker]?: Override<WorkerFixtureValue<ParentWorker[K], ParentWorker & W>, 'worker'>;
} & {
  [K in keyof ParentTest]?: Override<TestFixtureValue<ParentTest[K], ParentTest & ParentWorker & T & W>, 'test'>;
} & {
  [K in Exclude<keyof W, keyof ParentWorker | keyof ParentTest>]?:
    [WorkerFixtureValue<W[K], ParentWorker & W>, FixtureOptions & { scope: 'worker' }];
} & {
  [K in Exclude<keyof T, keyof ParentWorker | keyof ParentTest>]?:
    TestFixtureValue<T[K], ParentTest & ParentWorker & T & W> |
    [TestFixtureValue<T[K], ParentTest & ParentWorker & T & W>, FixtureOptions & { scope?: 'test' }];
};

export interface TestAnnotation {
  location?: {file: string; line: number; column: number};
  type: string;
  description?: string;
}

export interface TestAttachment {
  name: string;
  contentType?: string;
  path?: string;
  body?: Buffer;
}

export interface TestAttachmentOptions {
  contentType?: string;
  path?: string;
  body?: string | Buffer;
}

export interface TestDetails {
  lock?: string | string[];
  tag?: string | string[];
  annotation?: TestAnnotation | TestAnnotation[];
}

export interface DescribeConfigureOptions {
  lock?: string | string[];
  mode?: 'default' | 'parallel' | 'serial';
  retries?: number | { count: number; condition?: RegExp }[];
  timeout?: number;
}

export interface UpstreamServerInfo {
  PREFIX: string;
  EMPTY_PAGE: string;
  CROSS_PROCESS_PREFIX: string;
}

export interface PlaywrightWorkerArgs {
  browser: Browser;
  launchOptions?: Omit<import('./index.js').LaunchOptions, 'tracesDir'>;
  browserName: 'chromium' | 'firefox' | 'webkit' | 'blood';
  isAndroid?: boolean;
  isElectron?: boolean;
  isMac?: boolean;
  isLinux?: boolean;
  isWindows?: boolean;
  platform?: NodeJS.Platform;
  headless: boolean;
  /** Reuse one Chromium context for consecutive tests. Requires `video: 'off'`. */
  reuseContext: boolean;
  server?: UpstreamServerInfo;
}

export type TraceMode = 'off' | 'on' | 'retain-on-failure' | 'retain-on-first-failure' |
  'retain-on-failure-and-retries' | 'on-first-retry' | 'on-all-retries';
export type VideoMode = TraceMode | 'retry-with-video';
export type ScreenshotMode = 'off' | 'on' | 'only-on-failure' | 'on-first-failure';
/** Decorates the recorded pages. */
export interface VideoShowOptions {
  actions?: {duration?: number; position?: OverlayPosition; fontSize?: number; cursor?: 'none' | 'pointer'};
  /** File, test title and, by default, the current steps. */
  test?: {level?: 'file' | 'title' | 'step'; position?: OverlayPosition; fontSize?: number};
}
type OverlayPosition = 'top-left' | 'top' | 'top-right' | 'bottom-left' | 'bottom' | 'bottom-right';
export interface ProjectOptions {
  testIdAttribute?: string;
  trace?: TraceMode | ({mode: TraceMode; attachments?: boolean} & Pick<TracingStartOptions, 'screenshots' | 'snapshots' | 'sources'>);
  screenshot?: ScreenshotMode | ({mode: ScreenshotMode} & Omit<ScreenshotOptions, 'path' | 'type' | 'quality' | 'mask'>);
  video?: VideoMode | {mode: TraceMode; size?: ViewportSize; fps?: number; show?: VideoShowOptions};
  /** Reuse one Chromium context for consecutive tests. Requires `video: 'off'`. */
  reuseContext?: boolean;
  launchOptions?: Omit<import('./index.js').LaunchOptions, 'tracesDir'>;
  headless?: boolean;
  actionTimeout?: number;
  navigationTimeout?: number;
  contextOptions?: BrowserContextOptions;
  browserName?: 'chromium' | 'firefox' | 'webkit' | 'blood';
}
// These options always have a value inside a test.
type ResolvedContextOption = 'acceptDownloads' | 'bypassCSP' | 'hasTouch' | 'ignoreHTTPSErrors' | 'isMobile' |
  'javaScriptEnabled' | 'offline';
export interface PlaywrightTestArgs extends Omit<BrowserContextOptions, ResolvedContextOption>,
  Required<Pick<BrowserContextOptions, ResolvedContextOption>> {
  contextOptions: BrowserContextOptions;
  /** 0 keeps the library's default timeout. */
  actionTimeout: number;
  navigationTimeout: number;
  testIdAttribute: string;
  request: APIRequestContext;
  context: BrowserContext;
  page: Page;
}

export type TestStatus = 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';

export interface TestInfo {
  title: string;
  titlePath: string[];
  testId?: string;
  line?: number;
  column?: number;
  file: string;
  fn: Function;
  retry: number;
  repeatEachIndex: number;
  workerIndex: number;
  parallelIndex: number;
  project: { name: string; use: Record<string, unknown>; testDir?: string; outputDir?: string; metadata?: Record<string, unknown> };
  config: Record<string, unknown>;
  timeout: number;
  expectedStatus: TestStatus;
  status?: TestStatus;
  duration: number;
  errors: unknown[];
  error?: unknown;
  annotations: TestAnnotation[];
  tags: string[];
  readonly locks: string[];
  attachments: TestAttachment[];
  readonly outputDir: string;
  outputPath(...segments: string[]): string;
  readonly snapshotDir: string;
  snapshotSuffix: string;
  snapshotPath(...segments: string[]): string;
  snapshotPath(options: { kind: 'screenshot' }): string;
  snapshotPath(name: string, options: { kind: 'snapshot' | 'screenshot' | 'aria' }): string;
  attach(name: string, options?: TestAttachmentOptions): Promise<void>;
  setTimeout(timeout: number): void;
  skip(condition?: boolean, description?: string): void;
  fixme(condition?: boolean, description?: string): void;
  fail(condition?: boolean, description?: string): void;
  slow(condition?: boolean, description?: string): void;
}

export interface TestStepInfo {
  annotations: TestAnnotation[];
  titlePath: string[];
  skip(condition?: boolean, description?: string): void;
  attach(name: string, options?: TestAttachmentOptions): Promise<void>;
}

export interface DescribeFunction {
  (define: () => void): void;
  (title: string, define: () => void): void;
  (title: string, details: TestDetails, define: () => void): void;
}

export interface TestDescribe extends DescribeFunction {
  only: DescribeFunction;
  skip: DescribeFunction;
  fixme: DescribeFunction;
  serial: DescribeFunction & {
    only: DescribeFunction;
    skip: DescribeFunction;
    fixme: DescribeFunction;
  };
  parallel: DescribeFunction & {
    only: DescribeFunction;
    skip: DescribeFunction;
    fixme: DescribeFunction;
  };
  configure(options: DescribeConfigureOptions): void;
}

type TestCallback<Args> = (fixtures: Args, testInfo: TestInfo) => unknown;
type ModifierCallback<Args> = (fixtures: Args) => Promise<boolean> | boolean;

export interface TestType<TestArgs extends object, WorkerArgs extends object> {
  readonly expect: Expect;
  (title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  (title: string, details: TestDetails, callback: TestCallback<TestArgs & WorkerArgs>): void;

  only(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  only(title: string, details: TestDetails, callback: TestCallback<TestArgs & WorkerArgs>): void;

  skip(): void;
  skip(condition: boolean, description?: string): void;
  skip(callback: ModifierCallback<TestArgs & WorkerArgs>, description?: string): void;
  skip(title: string, callback?: TestCallback<TestArgs & WorkerArgs>): void;
  skip(title: string, details: TestDetails, callback?: TestCallback<TestArgs & WorkerArgs>): void;

  fixme(): void;
  fixme(condition: boolean, description?: string): void;
  fixme(callback: ModifierCallback<TestArgs & WorkerArgs>, description?: string): void;
  fixme(title: string, callback?: TestCallback<TestArgs & WorkerArgs>): void;
  fixme(title: string, details: TestDetails, callback?: TestCallback<TestArgs & WorkerArgs>): void;

  fail: {
    (): void;
    (description: string): void;
    (condition: boolean, description?: string): void;
    (callback: ModifierCallback<TestArgs & WorkerArgs>, description?: string): void;
    (title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
    (title: string, details: TestDetails, callback: TestCallback<TestArgs & WorkerArgs>): void;
    only(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
    only(title: string, details: TestDetails, callback: TestCallback<TestArgs & WorkerArgs>): void;
    skip(title: string, callback?: TestCallback<TestArgs & WorkerArgs>): void;
    skip(title: string, details: TestDetails, callback?: TestCallback<TestArgs & WorkerArgs>): void;
  };

  abort(message?: string): never;
  /** With --reuse-browser, triples the current attempt deadline once. */
  slow(): void;
  slow(description: string): void;
  slow(condition: boolean, description?: string): void;
  slow(callback: ModifierCallback<TestArgs & WorkerArgs>, description?: string): void;

  info(): TestInfo;
  setTimeout(timeout: number): void;

  describe: TestDescribe;

  use(options: Fixtures<{}, {}, TestArgs, WorkerArgs>): void;

  extend<
    T extends object = {},
    W extends object = {},
  >(
    fixtures: Fixtures<T, W, TestArgs, WorkerArgs>,
  ): TestType<TestArgs & T, WorkerArgs & W>;

  beforeEach(callback: TestCallback<TestArgs & WorkerArgs>): void;
  beforeEach(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  afterEach(callback: TestCallback<TestArgs & WorkerArgs>): void;
  afterEach(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  beforeAll(callback: TestCallback<TestArgs & WorkerArgs>): void;
  beforeAll(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  afterAll(callback: TestCallback<TestArgs & WorkerArgs>): void;
  afterAll(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;

  step: {
    <T>(title: string, body: (step: TestStepInfo) => Promise<T> | T, options?: { box?: boolean; timeout?: number; params?: Record<string, unknown>; location?: { file: string; line: number; column: number }; subtitle?: string }): Promise<T>;
    skip<T>(title: string, body: (step: TestStepInfo) => Promise<T> | T): Promise<void>;
  };
}

export const test: TestType<PlaywrightTestArgs, PlaywrightWorkerArgs>;
type MergeTests<T extends readonly TestType<any, any>[], A = {}, W = {}> =
  T extends readonly [TestType<infer B, infer V>, ...infer Rest extends TestType<any, any>[]]
    ? MergeTests<Rest, A & B, W & V>
    : TestType<A & PlaywrightTestArgs, W & PlaywrightWorkerArgs>;
export function mergeTests<T extends TestType<any, any>[]>(...tests: T): MergeTests<T>;
export default test;

export interface Location {
  file: string;
  line: number;
  column: number;
}

export interface TestError {
  message?: string;
  stack?: string;
  value?: string;
  snippet?: string;
  location?: Location;
  cause?: TestError;
}

export interface TestStep {
  title: string;
  titlePath(): string[];
  category: string;
  location?: Location;
  parent?: TestStep;
  steps: TestStep[];
  error?: TestError;
  duration: number;
  startTime: Date;
  annotations: { type: string; description?: string }[];
  attachments: { name: string; contentType: string; path?: string; body?: Buffer }[];
  subtitle?: string;
}

export interface TestResult {
  retry: number;
  workerIndex: number;
  parallelIndex: number;
  startTime: Date;
  duration: number;
  status: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  attachments: { name: string; contentType: string; path?: string; body?: Buffer }[];
  stdout: (string | Buffer)[];
  stderr: (string | Buffer)[];
  steps: TestStep[];
  error?: TestError;
  errors: TestError[];
  annotations: { type: string; description?: string }[];
}

export interface TestCase {
  id: string;
  title: string;
  titlePath(): string[];
  location: Location;
  parent: Suite;
  expectedStatus: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  timeout: number;
  retries: number;
  repeatEachIndex: number;
  annotations: { type: string; description?: string }[];
  tags: string[];
  results: TestResult[];
  outcome(): 'skipped' | 'expected' | 'unexpected' | 'flaky';
  ok(): boolean;
}

export interface Suite {
  title: string;
  type?: 'root' | 'project' | 'file' | 'describe';
  parent?: Suite;
  suites: Suite[];
  tests: TestCase[];
  location?: Location;
  allTests(): TestCase[];
  titlePath(): string[];
  project(): FullProject | undefined;
}

export interface FullResult {
  status: 'passed' | 'failed' | 'timedout' | 'interrupted';
  startTime: Date;
  duration: number;
}

/** Changes the plan before the first test. Setup and teardown projects cannot be changed. */
export interface TestRun {
  exclude(test: TestCase | Suite): void;
  fail(test: TestCase | Suite, reason?: string): void;
  fixme(test: TestCase | Suite, reason?: string): void;
  skip(test: TestCase | Suite, reason?: string): void;
  mode(suite: Suite): 'serial' | 'parallel' | 'default';
  skipSharding(): void;
}

export interface Reporter {
  preprocess?(params: { config: FullConfig; suite: Suite; testRun: TestRun }): Promise<void> | void;
  onBegin?(config: FullConfig, suite: Suite): void;
  onTestBegin?(test: TestCase, result: TestResult): void;
  onStdOut?(chunk: string | Buffer, test?: TestCase, result?: TestResult): void;
  onStdErr?(chunk: string | Buffer, test?: TestCase, result?: TestResult): void;
  onStepBegin?(test: TestCase, result: TestResult, step: TestStep): void;
  onStepEnd?(test: TestCase, result: TestResult, step: TestStep): void;
  onTestEnd?(test: TestCase, result: TestResult): void;
  onError?(error: TestError): void;
  onEnd?(result: FullResult): Promise<{ status?: FullResult['status'] } | undefined | void> | { status?: FullResult['status'] } | undefined | void;
  onExit?(): Promise<void> | void;
  printsToStdio?(): boolean;
}

export interface TestConfigWebServer {
  command: string;
  cwd?: string;
  env?: Record<string, string>;
  name?: string;
  url?: string;
  port?: number;
  timeout?: number;
  ignoreHTTPSErrors?: boolean;
  reuseExistingServer?: boolean;
  wait?: {stdout?: RegExp; stderr?: RegExp};
  stdout?: 'ignore' | 'pipe';
  stderr?: 'ignore' | 'pipe';
  gracefulShutdown?: {signal: 'SIGTERM' | 'SIGINT'; timeout?: number};
}
export interface FullProject {
  name: string;
  use: BrowserContextOptions & Record<string, unknown>;
  testDir: string;
  outputDir: string;
  metadata: Record<string, unknown>;
  timeout: number;
  retries: number;
  repeatEach: number;
  dependencies: string[];
  teardown?: string;
  webServer: TestConfigWebServer[];
}
export interface FullConfig {
  configFile: string;
  rootDir: string;
  workers: number;
  globalTimeout: number;
  maxFailures: number;
  projects: FullProject[];
  filteredProjects: FullProject[];
  forbidOnly?: boolean;
  fullyParallel?: boolean;
  globalSetup?: string | null;
  globalTeardown?: string | null;
  metadata?: Record<string, unknown>;
  quiet?: boolean;
  reporter?: [string, unknown][];
}
export interface PlaywrightTestProject<Options = {}> {
  name?: string;
  testDir?: string;
  testMatch?: string | RegExp | (string | RegExp)[];
  testIgnore?: string | RegExp | (string | RegExp)[];
  respectGitIgnore?: boolean;
  use?: Partial<Options> & BrowserContextOptions & ProjectOptions;
  expect?: {
    timeout?: number;
    toPass?: {timeout?: number; intervals?: number[]};
    toHaveScreenshot?: Pick<ScreenshotOptions,'animations' | 'caret' | 'scale' | 'timeout'> &
      {threshold?: number; maxDiffPixels?: number; maxDiffPixelRatio?: number; stylePath?: string | string[]; pathTemplate?: string; type?: 'png' | 'webp'};
    toMatchSnapshot?: {threshold?: number; maxDiffPixels?: number; maxDiffPixelRatio?: number};
    toMatchAriaSnapshot?: {pathTemplate?: string; children?: 'contain' | 'equal' | 'deep-equal'};
  };
  fullyParallel?: boolean;
  snapshotDir?: string;
  /** Location of baselines, relative to the config, such as '{testDir}/shots/{testFilePath}/{arg}{ext}'. */
  snapshotPathTemplate?: string;
  /** Skip all snapshot comparisons. */
  ignoreSnapshots?: boolean;
  timeout?: number;
  retries?: number | { count: number; condition?: RegExp }[];
  repeatEach?: number;
  workers?: number | `${number}%`;
  webServer?: TestConfigWebServer | TestConfigWebServer[];
  outputDir?: string;
  grep?: RegExp | RegExp[];
  grepInvert?: RegExp | RegExp[];
  dependencies?: string[];
  teardown?: string;
  default?: boolean;
  metadata?: Record<string, unknown>;
}
export interface PlaywrightTestConfig<Options = {}, WorkerOptions = {}> extends PlaywrightTestProject<Options & WorkerOptions> {
  projects?: PlaywrightTestProject<Options & WorkerOptions>[];
  tsconfig?: string;
  forbidOnly?: boolean;
  failOnFlakyTests?: boolean;
  maxFailures?: number;
  globalSetup?: string | string[];
  globalTeardown?: string | string[];
  globalTimeout?: number;
  /** When to write baselines. The default writes missing files and fails the test. */
  updateSnapshots?: 'all' | 'changed' | 'missing' | 'none' | 'default';
  /** How new ARIA snapshots reach the test files. The default writes a patch file. */
  updateSourceMethod?: 'patch' | 'overwrite' | '3way';
  preserveOutput?: 'always' | 'never' | 'failures-only';
  /** Files which take longer than threshold milliseconds. Null turns the list off. */
  reportSlowTests?: {max: number; threshold: number} | null;
  quiet?: boolean;
  shard?: {current: number; total: number};
  reporter?: string | ([string] | [string, unknown])[];
}
/** Config describes just the given options. PlaywrightTestConfig adds the built-in options. */
export type Config<Options = {}, WorkerOptions = {}> = Omit<PlaywrightTestConfig, 'use' | 'projects'> & {
  use?: Partial<Options & WorkerOptions>;
  projects?: (Omit<PlaywrightTestProject, 'use'> & { use?: Partial<Options & WorkerOptions> })[];
};

// Keep config arguments out of inference on TypeScript versions before 5.4.
type ConfigInput<T> = [T][T extends any ? 0 : never];
export function defineConfig<Options = {}, WorkerOptions = {}>(
  config: PlaywrightTestConfig<ConfigInput<Options>, ConfigInput<WorkerOptions>>,
  ...fragments: PlaywrightTestConfig<ConfigInput<Options>, ConfigInput<WorkerOptions>>[]
): PlaywrightTestConfig<Options, WorkerOptions>;

export interface ElectronApplication {
  context(): BrowserContext;
  windows(): Page[];
  firstWindow(options?: { timeout?: number }): Promise<Page>;
  process(): import('node:child_process').ChildProcess;
  evaluate<R, A = undefined>(fn: (electron: any, arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  close(): Promise<void>;
}
export interface Electron {
  launch(options?: { args?: string[]; executablePath?: string; timeout?: number; tracesDir?: string; env?: Record<string, string> }): Promise<ElectronApplication>;
}
export const _electron: Electron;
