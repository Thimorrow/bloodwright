import type { Buffer } from 'node:buffer';
import type { BrowserContext, BrowserContextOptions, Page } from './index.js';

interface AndroidTransportOptions {
  adbHost?: string;
  adbPort?: number;
}

export interface Android {
  launchServer(options?: AndroidTransportOptions & {
    deviceSerialNumber?: string; host?: string; port?: number; wsPath?: string;
  }): Promise<AndroidServer>;
  connect(wsEndpoint: string, options?: AndroidTransportOptions & {timeout?: number; omitDriverInstall?: boolean}): Promise<AndroidDevice>;
  devices(options?: {host?: string; port?: number; omitDriverInstall?: boolean}): Promise<AndroidDevice[]>;
  setDefaultTimeout(timeout: number): void;
}

interface AndroidEvents<Events extends Record<string, unknown[]>> {
  on<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): this;
  once<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): this;
  off<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): this;
  addListener<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): this;
  removeListener<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): this;
  prependListener<K extends keyof Events>(event: K, listener: (...args: Events[K]) => void): this;
  removeAllListeners(event?: keyof Events, options?: {behavior?: 'default' | 'wait' | 'ignoreErrors'}): Promise<void>;
}

export interface AndroidServer extends NodeJS.EventEmitter {
  wsEndpoint(): string;
  close(): Promise<void>;
  kill(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export type AndroidBrowserOptions = Pick<BrowserContextOptions,
  'baseURL' | 'colorScheme' | 'geolocation' | 'permissions' | 'ignoreHTTPSErrors' | 'recordHar' |
  'locale' | 'timezoneId' | 'extraHTTPHeaders' | 'userAgent' | 'strictSelectors' | 'offline' | 'proxy'> & {
  args?: string[];
};

type DeviceEvents = {close: [AndroidDevice]; webview: [AndroidWebView]};
type Predicate<T> = (value: T) => boolean | Promise<boolean>;

type AndroidFlags = 'checkable' | 'checked' | 'clickable' | 'enabled' | 'focusable' | 'focused' |
  'longClickable' | 'scrollable' | 'selected';
type AndroidLabels = 'clazz' | 'pkg' | 'res' | 'desc' | 'text';
export type AndroidSelector = Partial<Record<AndroidFlags, boolean> & Record<AndroidLabels, string | RegExp>> & {
  depth?: number;
  hasChild?: {selector: AndroidSelector};
  hasDescendant?: {selector: AndroidSelector; maxDepth?: number};
};
export type AndroidElementInfo = Record<AndroidFlags, boolean> & Record<AndroidLabels, string> & {
  bounds: {x: number; y: number; width: number; height: number};
};

export type AndroidKey =
  "SoftLeft" | "SoftRight" | "Home" | "Back" | "Call" | "EndCall" | "0" |
  "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" |
  "9" | "Star" | "*" | "Pound" | "#" | "DialUp" | "DialDown" | "DialLeft" |
  "DialRight" | "DialCenter" | "VolumeUp" | "VolumeDown" | "Power" | "Camera" | "Clear" | "A" |
  "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" |
  "J" | "K" | "L" | "M" | "N" | "O" | "P" | "Q" |
  "R" | "S" | "T" | "U" | "V" | "W" | "X" | "Y" |
  "Z" | "Comma" | "," | "Period" | "." | "AltLeft" | "AltRight" | "ShiftLeft" |
  "ShiftRight" | "Tab" | "\t" | "Space" | " " | "Sym" | "Explorer" | "Envelop" |
  "Enter" | "Del" | "Grave" | "Minus" | "-" | "Equals" | "=" | "LeftBracket" |
  "(" | "RightBracket" | ")" | "Backslash" | "\\" | "Semicolon" | ";" | "Apostrophe" |
  "`" | "Slash" | "/" | "At" | "@" | "Num" | "HeadsetHook" | "Focus" |
  "Plus" | "Menu" | "Notification" | "Search" | "MediaPlayPause" | "MediaStop" | "MediaNext" | "MediaPrevious" |
  "MediaRewind" | "MediaFastForward" | "MediaPlay" | "MediaPause" | "MediaClose" | "MediaEject" | "MediaRecord" | "ChannelUp" |
  "ChannelDown" | "AppSwitch" | "Assist" | "MediaAudioTrack" | "MediaTopMenu" | "MediaSkipForward" | "MediaSkipBackward" | "MediaStepForward" |
  "MediaStepBackward" | "Cut" | "Copy" | "Paste" | "Backspace" | "Escape";

type Point = {x:number; y:number};
type Direction = 'up' | 'down' | 'left' | 'right';
type GestureOptions = {speed?:number; timeout?:number};
export interface AndroidInput {
  type(text: string): Promise<void>;
  press(key: AndroidKey): Promise<void>;
  tap(point: Point): Promise<void>;
  drag(from: Point, to: Point, steps: number): Promise<void>;
  swipe(from: Point, segments: Point[], steps: number): Promise<void>;
}

export interface AndroidDevice extends AndroidEvents<DeviceEvents> {
  launchBrowser(options?: AndroidBrowserOptions): Promise<BrowserContext>;
  serial(): string;
  model(): string;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
  setDefaultTimeout(timeout: number): void;
  readonly input: AndroidInput;
  tap(selector: AndroidSelector, options?: {duration?: number; timeout?: number}): Promise<void>;
  longTap(selector: AndroidSelector, options?: {timeout?: number}): Promise<void>;
  drag(selector: AndroidSelector, dest: Point, options?: GestureOptions): Promise<void>;
  fling(selector: AndroidSelector, direction: Direction, options?: GestureOptions): Promise<void>;
  pinchClose(selector: AndroidSelector, percent: number, options?: GestureOptions): Promise<void>;
  pinchOpen(selector: AndroidSelector, percent: number, options?: GestureOptions): Promise<void>;
  scroll(selector: AndroidSelector, direction: Direction, percent: number, options?: GestureOptions): Promise<void>;
  swipe(selector: AndroidSelector, direction: Direction, percent: number, options?: GestureOptions): Promise<void>;
  wait(selector: AndroidSelector, options?: {timeout?: number; state?: 'gone'}): Promise<void>;
  info(selector: AndroidSelector): Promise<AndroidElementInfo>;
  fill(selector: AndroidSelector, text: string, options?: {timeout?: number}): Promise<void>;
  press(selector: AndroidSelector, key: AndroidKey, options?: {timeout?: number}): Promise<void>;
  shell(command: string): Promise<Buffer>;
  open(command: string): Promise<AndroidSocket>;
  installApk(file: string | Buffer, options?: {args?: string[]}): Promise<void>;
  push(file: string | Buffer, path: string, options?: {mode?: number}): Promise<void>;
  screenshot(options?: {path?: string}): Promise<Buffer>;
  webViews(): AndroidWebView[];
  webView(selector: {pkg?: string; socketName?: string}, options?: {timeout?: number}): Promise<AndroidWebView>;
  waitForEvent<K extends keyof DeviceEvents>(event: K, optionsOrPredicate?: Predicate<DeviceEvents[K][0]> |
    {predicate?: Predicate<DeviceEvents[K][0]>; timeout?: number; signal?: AbortSignal}): Promise<DeviceEvents[K][0]>;
}

export interface AndroidWebView extends AndroidEvents<{close: []}> {
  pid(): number;
  pkg(): string;
  page(): Promise<Page>;
}

export interface AndroidSocket extends AndroidEvents<{data: [Buffer]; close: []}> {
  write(data: Buffer): Promise<void>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
