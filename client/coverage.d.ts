export interface CDPEvent { method: string; params?: any }

/** Raw Chromium protocol access. Results and events are untyped. */
export interface CDPSession {
  /** Without a timeout the call waits until the browser replies or the session closes. */
  send(method: string, params?: object, options?: {timeout?: number; signal?: AbortSignal}): Promise<any>;
  detach(): Promise<void>;
  on(event: 'close', handler: (session: CDPSession) => void): this;
  on(event: 'event', handler: (event: CDPEvent) => void): this;
  on(event: string, handler: (params: any) => void): this;
  once(event: 'close', handler: (session: CDPSession) => void): this;
  once(event: 'event', handler: (event: CDPEvent) => void): this;
  once(event: string, handler: (params: any) => void): this;
  addListener(event: string, handler: (value: any) => void): this;
  off(event: string, handler: (value: any) => void): this;
  removeListener(event: string, handler: (value: any) => void): this;
}

export interface JSCoverageEntry {
  url: string;
  scriptId: string;
  source?: string;
  functions: Array<{
    functionName: string;
    isBlockCoverage: boolean;
    ranges: Array<{count: number; startOffset: number; endOffset: number}>;
  }>;
}

export interface CSSCoverageEntry {
  url: string;
  text?: string;
  ranges: Array<{start: number; end: number}>;
}

/** Chromium only. */
export interface Coverage {
  startJSCoverage(options?: {resetOnNavigation?: boolean; reportAnonymousScripts?: boolean}): Promise<void>;
  stopJSCoverage(): Promise<JSCoverageEntry[]>;
  startCSSCoverage(options?: {resetOnNavigation?: boolean}): Promise<void>;
  stopCSSCoverage(): Promise<CSSCoverageEntry[]>;
}
