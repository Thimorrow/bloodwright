export interface HandleWaitOptions {
  timeout?: number;
}

export interface JSHandle<T = unknown> {
  asElement(): ElementHandle | null;
  dispose(): Promise<void>;
  evaluate<R, A = undefined>(pageFunction: (arg: T, arg2: A) => R | Promise<R>, arg?: A): Promise<R>;
  evaluateHandle<R, A = undefined>(pageFunction: (arg: T, arg2: A) => R | Promise<R>, arg?: A): Promise<JSHandle<R>>;
  getProperties(): Promise<Map<string, JSHandle>>;
  getProperty(propertyName: string): Promise<JSHandle>;
  jsonValue(): Promise<T>;
  toString(): string;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface ElementHandle<T extends Element = Element> extends JSHandle<T> {
  asElement(): ElementHandle<T>;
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
  textContent(): Promise<string | null>;
}

export interface PageHandles {
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  evaluate<R = unknown>(expression: string): Promise<R>;
  evaluateHandle<R>(fn: () => R | Promise<R>): Promise<JSHandle<R>>;
  evaluateHandle<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<JSHandle<R>>;
  evaluateHandle<R = unknown>(expression: string): Promise<JSHandle<R>>;
  $(selector: string): Promise<ElementHandle | null>;
  $$(selector: string): Promise<ElementHandle[]>;
  $eval<R, A = undefined>(selector: string, fn: (node: Element, arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  $$eval<R, A = undefined>(selector: string, fn: (nodes: Element[], arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  _locatorEvaluate<R, A = undefined>(selector: string, fn: (node: Element, arg: A) => R | Promise<R>, arg?: A, options?: HandleWaitOptions): Promise<R>;
  _locatorEvaluateAll<R, A = undefined>(selector: string, fn: (nodes: Element[], arg: A) => R | Promise<R>, arg?: A): Promise<R>;
  _locatorEvaluateHandle<R, A = undefined>(selector: string, fn: (node: Element, arg: A) => R | Promise<R>, arg?: A, options?: HandleWaitOptions): Promise<JSHandle<R>>;
  _locatorElementHandle(selector: string, options?: HandleWaitOptions): Promise<ElementHandle>;
  _locatorElementHandles(selector: string): Promise<ElementHandle[]>;
  _releaseAllHandles(): Promise<void>;
}

export type HandleRequest = (method: string, selector: string, value: string) => Promise<string>;

export declare function installHandles<P extends object>(page: P, request: HandleRequest): P & PageHandles;
export declare function serializeArgument(value: unknown, page?: object): unknown;
export declare function parseResult(wire: unknown): unknown;
