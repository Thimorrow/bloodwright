import type { EvaluationOptions, Frame, Locator, Page } from './index.js';
export interface HandleWaitOptions {
  timeout?: number;
  signal?: AbortSignal;
}

export interface SelectorWaitOptions extends HandleWaitOptions {
  /** Defaults to visible. Hidden and detached waits also succeed when there is no match. */
  state?: 'visible' | 'hidden' | 'attached' | 'detached';
  /** Reject multiple matches immediately. By default the first match determines the result. */
  strict?: boolean;
}

export type ElementState = 'visible' | 'hidden' | 'stable' | 'enabled' | 'disabled' | 'editable';

type HandleFor<T> = [T] extends [Node] ? ElementHandle<T> : JSHandle<T>;
type ArgumentValue<T> = T extends JSHandle<infer V> ? V : T;

export interface JSHandle<T = unknown> {
  asElement(): ElementHandle<Node> | null;
  dispose(): Promise<void>;
  evaluate<R, A = undefined>(pageFunction: (arg: T, arg2: ArgumentValue<A>) => R | Promise<R>, arg?: A, options?: EvaluationOptions): Promise<R>;
  evaluateHandle<R, A = undefined>(pageFunction: (arg: T, arg2: ArgumentValue<A>) => R | Promise<R>, arg?: A, options?: EvaluationOptions): Promise<HandleFor<R>>;
  getProperties(): Promise<Map<string, JSHandle>>;
  getProperty(propertyName: string): Promise<JSHandle>;
  jsonValue(): Promise<T>;
  toString(): string;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface ElementHandle<T extends Node = Element> extends JSHandle<T> {
  asElement(): ElementHandle<T>;
  /** Returns the child browsing context of a frame or iframe element, or null. */
  contentFrame(): Promise<Frame | null>;
  /** Resolves the current owner document, including after adoption into a different page. */
  ownerFrame(): Promise<Frame | null>;
  press: Locator['press'];
  type: Locator['type'];
  fill: Locator['fill'];
  focus: Locator['focus'];
  click: Locator['click'];
  dblclick: Locator['dblclick'];
  tap: Locator['tap'];
  hover: Locator['hover'];
  check: Locator['check'];
  uncheck: Locator['uncheck'];
  setChecked: Locator['setChecked'];
  selectOption: Locator['selectOption'];
  selectText: Locator['selectText'];
  dispatchEvent: Locator['dispatchEvent'];
  screenshot: Locator['screenshot'];
  /** Search below this element while it remains attached to its original document. */
  waitForSelector: Page['waitForSelector'];
  setInputFiles(files: import('./uploads.js').InputFiles, options?: import('./uploads.js').SetInputFilesOptions & {signal?: AbortSignal}): Promise<void>;
  $(selector: string): Promise<ElementHandle | null>;
  $$(selector: string): Promise<ElementHandle[]>;
  $eval<R, A = undefined>(selector: string, pageFunction: (node: Element, arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  $$eval<R, A = undefined>(selector: string, pageFunction: (nodes: Element[], arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  getAttribute(name: string): Promise<string | null>;
  innerHTML(): Promise<string>;
  innerText(): Promise<string>;
  inputValue(): Promise<string>;
  isChecked(): Promise<boolean>;
  isDisabled(): Promise<boolean>;
  isEditable(): Promise<boolean>;
  isEnabled(): Promise<boolean>;
  isHidden(): Promise<boolean>;
  isVisible(): Promise<boolean>;
  scrollIntoViewIfNeeded(options?: HandleWaitOptions): Promise<void>;
  textContent(): Promise<string | null>;
  waitForElementState(state: ElementState, options?: HandleWaitOptions): Promise<void>;
}

export interface PageHandles {
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<A, R>(fn: (arg: ArgumentValue<A>) => R | Promise<R>, arg: A, options?: EvaluationOptions): Promise<R>;
  evaluate<R extends number | boolean | bigint>(expression: R): Promise<R extends boolean ? boolean : number>;
  evaluate<R = unknown>(expression: string): Promise<R>;
  evaluateHandle<R>(fn: () => R | Promise<R>): Promise<HandleFor<R>>;
  evaluateHandle<A, R>(fn: (arg: ArgumentValue<A>) => R | Promise<R>, arg: A, options?: EvaluationOptions): Promise<HandleFor<R>>;
  evaluateHandle<R extends number | boolean | bigint>(expression: R): Promise<JSHandle<R extends boolean ? boolean : number>>;
  evaluateHandle<R = unknown>(expression: string): Promise<HandleFor<R>>;
  $(selector: string, options?: { strict?: boolean }): Promise<ElementHandle | null>;
  $$(selector: string): Promise<ElementHandle[]>;
  $eval<R, A = undefined>(selector: string, fn: (node: Element, arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  $$eval<R, A = undefined>(selector: string, fn: (nodes: Element[], arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  _locatorEvaluate<R, A = undefined>(selector: string, fn: (node: Element, arg: A) => R | Promise<R>, arg?: A, options?: HandleWaitOptions): Promise<R>;
  _locatorEvaluateAll<R, A = undefined>(selector: string, fn: (nodes: Element[], arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  _locatorEvaluateHandle<R, A = undefined>(selector: string, fn: (node: Element, arg: A) => R | Promise<R>, arg?: A, options?: HandleWaitOptions): Promise<HandleFor<R>>;
  _locatorElementHandle(selector: string, options?: HandleWaitOptions): Promise<ElementHandle>;
  _locatorElementHandles(selector: string): Promise<ElementHandle[]>;
  _releaseAllHandles(): Promise<void>;
}

export type HandleRequest = (method: string, selector: string, value: string) => Promise<string>;

export declare function installHandles<P extends object>(page: P, request: HandleRequest): P & PageHandles;
export declare function serializeArgument(value: unknown, page?: object): unknown;
export declare function parseResult(wire: unknown): unknown;
