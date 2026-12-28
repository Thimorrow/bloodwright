import type { ScreenshotOptions } from './capture.js';

type Text = string | RegExp;
type Texts = Text | readonly Text[];
type Pattern = typeof globalThis extends { URLPattern: { prototype: infer T } } ? T : never;
interface Wait { timeout?: number; signal?: AbortSignal }
interface TextOptions extends Wait { ignoreCase?: boolean; useInnerText?: boolean }

export interface ScreenshotAssertionOptions extends Pick<ScreenshotOptions,
  'animations' | 'caret' | 'mask' | 'maskColor' | 'omitBackground' | 'scale' | 'style' | 'timeout'> {
  /** Stop waiting when this signal aborts. */
  signal?: AbortSignal;
  /** Capture the entire scrollable page. Supported for page screenshots. */
  fullPage?: ScreenshotOptions['fullPage'];
  /** Crop the captured image. Supported for page screenshots. */
  clip?: ScreenshotOptions['clip'];
  /** Perceptual color difference between 0 and 1 required to count a pixel as different. Defaults to 0.2. */
  threshold?: number;
  /** Maximum fraction of different pixels, between 0 and 1. */
  maxDiffPixelRatio?: number;
  /** Maximum number of different pixels. The stricter limit applies when a ratio is also supplied. */
  maxDiffPixels?: number;
  /** CSS files applied during the capture. */
  stylePath?: string | string[];
}

/** Page and locator matchers retry until they pass or time out. */
interface WebMatchers {
  toBeVisible(options?: Wait & { visible?: boolean }): Promise<void>;
  toBeHidden(options?: Wait): Promise<void>;
  toBeAttached(options?: Wait & { attached?: boolean }): Promise<void>;
  toBeChecked(options?: Wait & { checked?: boolean; indeterminate?: boolean }): Promise<void>;
  toBeEnabled(options?: Wait & { enabled?: boolean }): Promise<void>;
  toBeDisabled(options?: Wait): Promise<void>;
  toBeEditable(options?: Wait & { editable?: boolean }): Promise<void>;
  toBeFocused(options?: Wait): Promise<void>;
  toBeEmpty(options?: Wait): Promise<void>;
  toBeInViewport(options?: Wait & { ratio?: number }): Promise<void>;
  /** Compare a stable capture to a PNG or WebP reference. */
  toHaveScreenshot(name?: string | readonly string[], options?: ScreenshotAssertionOptions): Promise<void>;
  toHaveScreenshot(options: ScreenshotAssertionOptions & {name?: string | readonly string[]}): Promise<void>;
  toMatchAriaSnapshot(expected: string, options?: Wait): Promise<void>;
  /** Compare with a baseline file. The test title supplies a missing name. */
  toMatchAriaSnapshot(options?: Wait & {name?: string}): Promise<void>;
  toHaveText(expected: Texts, options?: TextOptions): Promise<void>;
  toContainText(expected: Texts, options?: TextOptions): Promise<void>;
  toHaveId(expected: Text, options?: Wait): Promise<void>;
  toHaveClass(expected: Texts, options?: Wait): Promise<void>;
  toContainClass(expected: string | readonly string[], options?: Wait): Promise<void>;
  toHaveValue(expected: Text, options?: Wait): Promise<void>;
  toHaveValues(expected: readonly Text[], options?: Wait): Promise<void>;
  toHaveRole(expected: string, options?: Wait): Promise<void>;
  toHaveAccessibleName(expected: Text, options?: TextOptions): Promise<void>;
  toHaveAccessibleDescription(expected: Text, options?: TextOptions): Promise<void>;
  toHaveAccessibleErrorMessage(expected: Text, options?: TextOptions): Promise<void>;
  toHaveTitle(expected: Text, options?: Wait): Promise<void>;
  toHaveURL(expected: Text | ((url: URL) => boolean) | Pattern, options?: Wait & { ignoreCase?: boolean }): Promise<void>;
  toHaveAttribute(name: string, options?: Wait): Promise<void>;
  toHaveAttribute(name: string, expected: Text, options?: Wait & { ignoreCase?: boolean }): Promise<void>;
  toHaveCSS(name: string, expected: Text, options?: Wait & { pseudo?: string }): Promise<void>;
  toHaveJSProperty(name: string, expected: unknown, options?: Wait): Promise<void>;
  toHaveCount(expected: number, options?: Wait): Promise<void>;
  toPass(options?: { timeout?: number; intervals?: number[] }): Promise<void>;
}

/** R is a promise after resolves, rejects and poll. */
interface ValueMatchers<R> {
  toBe(expected: unknown): R;
  toEqual(expected: unknown): R;
  toStrictEqual(expected: unknown): R;
  toMatchObject(expected: object): R;
  toBeTruthy(): R;
  toBeFalsy(): R;
  toBeDefined(): R;
  toBeUndefined(): R;
  toBeNull(): R;
  toBeNaN(): R;
  toHaveLength(expected: number): R;
  toBeInstanceOf(expected: Function): R;
  toBeGreaterThan(expected: number | bigint): R;
  toBeGreaterThanOrEqual(expected: number | bigint): R;
  toBeLessThan(expected: number | bigint): R;
  toBeLessThanOrEqual(expected: number | bigint): R;
  toBeCloseTo(expected: number, digits?: number): R;
  toMatch(expected: Text): R;
  toMatchSnapshot(name: string | readonly string[], options?: Pick<ScreenshotAssertionOptions, 'threshold' | 'maxDiffPixels' | 'maxDiffPixelRatio'>): R;
  toMatchSnapshot(options?: Pick<ScreenshotAssertionOptions, 'threshold' | 'maxDiffPixels' | 'maxDiffPixelRatio'> & {name?: string | readonly string[]}): R;
  toContain(expected: unknown): R;
  toContainEqual(expected: unknown): R;
  toHaveProperty(path: string | readonly string[], expected?: unknown): R;
  toThrow(expected?: unknown): R;
  toThrowError(expected?: unknown): R;
  toBeOK(): Promise<void>;
}

type Custom<M, R> = { [K in keyof M]: M[K] extends (value: any, ...args: infer A) => infer Result
  ? (...args: A) => Result extends Promise<any> ? Promise<void> : R : never };
type Matchers<R, M> = WebMatchers & ValueMatchers<R> & Custom<M, R> & { not: Matchers<R, M> };
type Assertion<M> = Matchers<void, M> & { not: Assertion<M>; resolves: Matchers<Promise<void>, M>; rejects: Matchers<Promise<void>, M> };
interface MatcherResult { pass: boolean; message?: () => string }
interface PollOptions { message?: string; timeout?: number; intervals?: number[] }
type PollMatchers<M> = Omit<ValueMatchers<Promise<void>>, 'toBeOK' | 'toMatchSnapshot'> &
  Custom<M, Promise<void>> & { not: PollMatchers<M> };
type Poll<M> = (actual: () => unknown, options?: string | PollOptions) => PollMatchers<M>;

export interface Expect<M = {}> {
  (actual: unknown, message?: string | { message?: string }): Assertion<M>;
  soft: {
    (actual: unknown, message?: string | { message?: string }): Assertion<M>;
    poll: Poll<M>;
  };
  poll: Poll<M>;
  configure(options: { timeout?: number; soft?: boolean; message?: string }): Expect<M>;
  extend<T extends Record<string, (value: any, ...args: any[]) => MatcherResult | Promise<MatcherResult>>>(matchers: T): Expect<M & T>;
  any(constructor: Function): any;
  anything(): any;
  objectContaining(expected: object): any;
  arrayContaining(expected: readonly unknown[]): any;
  arrayOf(expected: unknown): any;
  stringContaining(expected: string): any;
  stringMatching(expected: Text): any;
  closeTo(expected: number, digits?: number): any;
}
export const expect: Expect;

type CombinedMatchers<T extends readonly unknown[]> = T extends readonly [Expect<infer Head>, ...infer Tail]
  ? Head & CombinedMatchers<Tail> : {};
export function mergeExpects<T extends readonly Expect<any>[]>(...assertions: T): Expect<CombinedMatchers<T>>;
