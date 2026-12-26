import type { Buffer } from 'node:buffer';
import type { APIRequestContext, Browser, BrowserContext, BrowserContextOptions, DeviceDescriptor, Page } from './index.js';
import type { ScreenshotOptions, ViewportSize } from './capture.js';
import type { TracingStartOptions } from './tracing.js';
import type { Fixtures } from './fixtures.js';
import type { Expect } from './expect.js';

export { chromium, firefox, webkit, selectors, request, errors, devices } from './index.js';
export type { Dialog, WebError, Disposable, EvaluationOptions, LaunchOptions, Browser, BrowserContext, BrowserContextOptions, Request, Response, APIRequestContext, APIResponse, JSHandle, ElementHandle, Download, FileChooser, Cookie, Route, RouteHandler, Page, Locator, Frame, FrameLocator, AriaSnapshotNode, FilePayload, ConsoleMessage, WebSocket, WebSocketRoute, Worker, BindingSource, Clock } from './index.js';
export { expect, mergeExpects } from './expect.js';
export type { Expect } from './expect.js';
export type { FixtureOptions, Fixtures, TestFixture, TestFixtureValue, WorkerFixture, WorkerFixtureValue } from './fixtures.js';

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
  launchOptions?: import('./index.js').LaunchOptions;
  browserName: 'chromium' | 'firefox' | 'webkit';
  isAndroid?: boolean;
  isElectron?: boolean;
  isMac?: boolean;
  isLinux?: boolean;
  isWindows?: boolean;
  platform?: NodeJS.Platform;
  headless?: boolean;
  server?: UpstreamServerInfo;
}

export type TraceMode = 'off' | 'on' | 'retain-on-failure' | 'retain-on-first-failure' |
  'retain-on-failure-and-retries' | 'on-first-retry' | 'on-all-retries';
export type VideoMode = TraceMode | 'retry-with-video';
export type ScreenshotMode = 'off' | 'on' | 'only-on-failure' | 'on-first-failure';
export interface ProjectOptions {
  testIdAttribute?: string;
  trace?: TraceMode | ({mode: TraceMode} & Pick<TracingStartOptions, 'screenshots' | 'snapshots'>);
  screenshot?: ScreenshotMode | ({mode: ScreenshotMode} & Omit<ScreenshotOptions, 'path' | 'type' | 'quality' | 'mask'>);
  video?: VideoMode | {mode: TraceMode; size?: ViewportSize; fps?: number};
  launchOptions?: import('./index.js').LaunchOptions;
  headless?: true;
  actionTimeout?: number;
  navigationTimeout?: number;
  contextOptions?: BrowserContextOptions;
  browserName?: 'chromium' | 'firefox' | 'webkit';
}
export interface PlaywrightTestArgs extends BrowserContextOptions {
  contextOptions: BrowserContextOptions;
  actionTimeout?: number;
  navigationTimeout?: number;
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

type TestCallback<Args> = (fixtures: Args, testInfo: TestInfo) => Promise<void> | void;
type ModifierCallback<Args> = (fixtures: Args) => Promise<boolean> | boolean;

export interface TestType<TestArgs extends Record<string, any>, WorkerArgs extends Record<string, any>> {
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

  use(options: Fixtures<Partial<TestArgs>, Partial<WorkerArgs>> & Record<string, unknown>): void;

  extend<
    T extends Record<string, any> = {},
    W extends Record<string, any> = {},
  >(
    fixtures: Fixtures<T, W, TestArgs, WorkerArgs>,
  ): TestType<TestArgs & T, WorkerArgs & W>;

  beforeEach(callback: TestCallback<TestArgs & WorkerArgs>): void;
  beforeEach(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  afterEach(callback: TestCallback<TestArgs & WorkerArgs>): void;
  afterEach(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
  beforeAll(callback: TestCallback<WorkerArgs>): void;
  beforeAll(title: string, callback: TestCallback<WorkerArgs>): void;
  afterAll(callback: TestCallback<WorkerArgs>): void;
  afterAll(title: string, callback: TestCallback<WorkerArgs>): void;

  step: {
    <T>(title: string, body: (step: TestStepInfo) => Promise<T> | T, options?: { box?: boolean; timeout?: number }): Promise<T>;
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
    toHaveScreenshot?: Pick<ScreenshotOptions,'animations' | 'caret' | 'scale' | 'omitBackground' | 'timeout'> &
      {threshold?: number; maxDiffPixels?: number; maxDiffPixelRatio?: number; stylePath?: string | string[]; pathTemplate?: string};
    toMatchSnapshot?: {threshold?: number; maxDiffPixels?: number; maxDiffPixelRatio?: number};
  };
  fullyParallel?: boolean;
  snapshotDir?: string;
  /** Location of baselines, relative to the config, such as '{testDir}/shots/{testFilePath}/{arg}{ext}'. */
  snapshotPathTemplate?: string;
  /** Skip all snapshot comparisons. */
  ignoreSnapshots?: boolean;
  timeout?: number;
  retries?: number;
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
export interface PlaywrightTestConfig<Options = {}> extends PlaywrightTestProject<Options> {
  projects?: PlaywrightTestProject<Options>[];
  tsconfig?: string;
  forbidOnly?: boolean;
  failOnFlakyTests?: boolean;
  maxFailures?: number;
  globalSetup?: string | string[];
  globalTeardown?: string | string[];
  globalTimeout?: number;
  /** When to write baselines. The default writes missing files and fails the test. */
  updateSnapshots?: 'all' | 'changed' | 'missing' | 'none' | 'default';
  quiet?: boolean;
  shard?: {current: number; total: number};
  reporter?: string | ([string] | [string, unknown])[];
}
export function defineConfig<Options = {}>(config: PlaywrightTestConfig<Options>, ...fragments: PlaywrightTestConfig<Options>[]): PlaywrightTestConfig<Options>;
