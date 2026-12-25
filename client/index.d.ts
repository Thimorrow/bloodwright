import type { Buffer } from 'node:buffer';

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

export interface Browser {
  newContext(): Promise<BrowserContext>;
  newPage(): Promise<Page>;
  contexts(): BrowserContext[];
  isConnected(): boolean;
  isClosed(): boolean;
  close(): Promise<void>;
}

export interface BrowserContext {
  browser(): Browser;
  newPage(): Promise<Page>;
  pages(): Page[];
  isClosed(): boolean;
  close(): Promise<void>;
}

interface Queries {
  getByText(text: string, options?: { exact?: boolean }): Locator;
  getByLabel(text: string, options?: { exact?: boolean }): Locator;
  getByTitle(text: string, options?: { exact?: boolean }): Locator;
  getByAltText(text: string, options?: { exact?: boolean }): Locator;
  getByPlaceholder(text: string, options?: { exact?: boolean }): Locator;
  getByRole(role: string, options?: { name?: string; exact?: boolean; includeHidden?: boolean }): Locator;
}

export interface Request {
  url(): string;
  method(): string;
  resourceType(): string;
  postData(): string | null;
}
export interface Route {
  request(): Request;
  fulfill(options?: {status?: number; json?: unknown; body?: string | Buffer; contentType?: string; headers?: Record<string,string>}): Promise<void>;
  abort(): Promise<void>;
  continue(): Promise<void>;
}
export type RouteHandler = (route: Route, request: Request) => void | Promise<void>;
export interface Page extends Queries {
  route(pattern: string, handler: RouteHandler): Promise<void>;
  unroute(pattern: string, handler?: RouteHandler): Promise<void>;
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
  context(): BrowserContext;
  isClosed(): boolean;
  close(): Promise<void>;
  /** Returns the final URL after navigation. */
  snapshot(): Promise<{ title: string; truncated: boolean; elements: { ref: string; role: string; name: string; disabled?: boolean; checked?: boolean }[] }>;
  goto(url: string): Promise<string>;
  setContent(html: string): Promise<void>;
  title(): Promise<string>;
  urlAsync(): Promise<string>;
  content(): Promise<string>;
  press(selector: string, key: string): Promise<void>;
  $eval<R, A = undefined>(selector: string, fn: (node: Element, arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  $$eval<R, A = undefined>(selector: string, fn: (nodes: Element[], arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  dblclick(selector: string): Promise<void>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  textContent(selector: string): Promise<string>;
  inputValue(selector: string): Promise<string>;
  count(selector: string): Promise<number>;
  isVisible(selector: string): Promise<boolean>;
  expectText(selector: string, value: string): Promise<void>;
  screenshot(options: { path: string }): Promise<Buffer>;
  locator(css: string): Locator;
  getByTestId(id: string): Locator;
}

export interface Locator extends Queries {
  page(): Page;
  isHidden(): Promise<boolean>;
  clear(): Promise<void>;
  setChecked(value: boolean): Promise<void>;
  first(): Locator;
  last(): Locator;
  nth(index: number): Locator;
  all(): Promise<Locator[]>;
  filter(options: {hasText: string}): Locator;
  locator(css: string): Locator;
  getByTestId(id: string): Locator;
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
  press(key: string): Promise<void>;
  evaluate<R, A = undefined>(fn: (node: Element, arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  evaluateAll<R, A = undefined>(fn: (nodes: Element[], arg:A) => R | Promise<R>, arg?: A): Promise<R>;
  dblclick(): Promise<void>;
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  textContent(): Promise<string>;
  inputValue(): Promise<string>;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  expectText(value: string): Promise<void>;
}
