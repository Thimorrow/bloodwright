/// <reference lib="esnext.disposable" />

export interface TracingSnapshotsOptions {
  /** Capture DOM snapshot on every action and record network activity. */
  dom?: boolean;
  /** Capture aria snapshot of the page on every action. */
  aria?: boolean;
  /** Capture a screenshot of the page on every action. */
  screen?: boolean;
}

export interface TracingStartOptions {
  /** Intermediate trace file prefix. */
  name?: string;
  /** Trace name shown in the Trace Viewer. */
  title?: string;
  /** Whether to capture screenshots during tracing for timeline previews. */
  screenshots?: boolean;
  /** Which snapshots to capture on every action. Passing `true` enables `{ dom: true }`. */
  snapshots?: boolean | TracingSnapshotsOptions;
  /** Whether to include source files for trace actions. */
  sources?: boolean;
  /** Whether to write an unarchived trace updated in real time. */
  live?: boolean;
}

export interface TracingStartChunkOptions {
  /** Intermediate trace file prefix. */
  name?: string;
  /** Trace name shown in the Trace Viewer. */
  title?: string;
}

export interface TracingStartHarOptions {
  content?: 'embed' | 'attach' | 'omit';
  mode?: 'full' | 'minimal';
  urlFilter?: string | RegExp;
  resourcesDir?: string;
}

export interface TracingStopOptions {
  /** Export trace into the file with the given path. */
  path?: string;
}

export interface TracingLocation {
  file: string;
  line?: number;
  column?: number;
}

export interface TracingGroupOptions {
  /** Custom location for the group shown in the Trace Viewer. */
  location?: TracingLocation;
}

export interface TracingDisposable extends Disposable, AsyncDisposable {
  /** Disposes the associated tracing operation. */
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  [Symbol.dispose](): void;
}

export type TraceRequest = (method: string, value: string) => Promise<string>;

export declare class Tracing {
  constructor(request: TraceRequest);
  /** Start tracing. Disposing the returned handle stops tracing without saving it. */
  start(options?: TracingStartOptions): Promise<TracingDisposable>;
  /** Start a new trace chunk. Disposing the returned handle stops the chunk without saving it. */
  startChunk(options?: TracingStartChunkOptions): Promise<TracingDisposable>;
  /** Stop the current trace chunk and optionally write it to `options.path`. */
  stopChunk(options?: TracingStopOptions): Promise<void>;
  /** Stop tracing and optionally write the active chunk to `options.path`. */
  stop(options?: TracingStopOptions): Promise<void>;
  /** Record a HAR of the context's pages until `stopHar()` or disposal. Not available on `context.request`. */
  startHar(path: string, options?: TracingStartHarOptions): Promise<TracingDisposable>;
  /** Stop the HAR recording and write its file. */
  stopHar(): Promise<void>;
  /** Create a named group in the trace until `groupEnd()` or disposal. */
  group(name: string, options?: TracingGroupOptions): Promise<TracingDisposable>;
  /** Close the last group created by `group()`. */
  groupEnd(): Promise<void>;
}

export declare function installTracing<T extends object>(
  context: T,
  request: TraceRequest,
): Tracing;
