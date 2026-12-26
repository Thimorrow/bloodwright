import type { Buffer } from 'node:buffer';
import type { APIRequestContext, Browser, BrowserContext, BrowserContextOptions, Page } from './index.js';
import type { Fixtures } from './fixtures.js';

export { chromium, firefox, webkit, selectors, request, errors } from './index.js';
export type { Dialog, WebError, Disposable, EvaluationOptions, LaunchOptions, Browser, BrowserContext, BrowserContextOptions, Request, Response, APIRequestContext, APIResponse, JSHandle, ElementHandle, Download, FileChooser, Cookie, Route, RouteHandler, Page, Locator, Frame, FrameLocator, AriaSnapshotNode, FilePayload, ConsoleMessage, WebSocket, BindingSource } from './index.js';
export { expect } from './expect.js';
export type { Expect } from './expect.js';
export type { FixtureOptions, Fixtures, TestFixture, TestFixtureValue, WorkerFixture, WorkerFixtureValue } from './fixtures.js';

export interface TestAnnotation {
  type: string;
  description?: string;
}

export interface TestAttachment {
  name: string;
  contentType?: string;
  path?: string;
  body?: Buffer;
}

export interface TestDetails {
  tag?: string | string[];
  annotation?: TestAnnotation | TestAnnotation[];
}

export interface DescribeConfigureOptions {
  mode?: 'default' | 'parallel' | 'serial';
  retries?: number;
  timeout?: number;
}

export interface UpstreamServerInfo {
  PREFIX: string;
  EMPTY_PAGE: string;
  CROSS_PROCESS_PREFIX: string;
}

export interface PlaywrightWorkerArgs {
  browser: Browser;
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
  file: string;
  fn: Function;
  retry: number;
  repeatEachIndex: number;
  workerIndex: number;
  parallelIndex: number;
  project: { name: string; use: Record<string, unknown> };
  config: Record<string, unknown>;
  timeout: number;
  expectedStatus: TestStatus;
  status?: TestStatus;
  duration: number;
  errors: unknown[];
  error?: unknown;
  annotations: TestAnnotation[];
  tags: string[];
  attachments: TestAttachment[];
  readonly outputDir: string;
  outputPath(...segments: string[]): string;
  attach(name: string, options?: Omit<TestAttachment, 'name'>): void;
  setTimeout(timeout: number): void;
  skip(condition?: boolean, description?: string): void;
  fixme(condition?: boolean, description?: string): void;
  fail(condition?: boolean, description?: string): void;
  slow(condition?: boolean, description?: string): void;
}

export interface TestStepInfo {
  titlePath: string[];
  skip(condition?: boolean, description?: string): void;
  attach(name: string, options?: Omit<TestAttachment, 'name'>): void;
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
    (condition: boolean, description?: string): void;
    (callback: ModifierCallback<TestArgs & WorkerArgs>, description?: string): void;
    (title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
    (title: string, details: TestDetails, callback: TestCallback<TestArgs & WorkerArgs>): void;
    only(title: string, callback: TestCallback<TestArgs & WorkerArgs>): void;
    only(title: string, details: TestDetails, callback: TestCallback<TestArgs & WorkerArgs>): void;
    skip(title: string, callback?: TestCallback<TestArgs & WorkerArgs>): void;
    skip(title: string, details: TestDetails, callback?: TestCallback<TestArgs & WorkerArgs>): void;
  };

  slow(): void;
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
export default test;
