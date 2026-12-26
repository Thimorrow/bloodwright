import type { Buffer } from 'node:buffer';
import type { Locator } from './index.js';

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ClipRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureLocatorRef {
  _selector: string;
  page?(): unknown;
}

export interface ScreenshotOptions extends LocatorScreenshotOptions {
  fullPage?: boolean;
  clip?: ClipRect;
}

export interface LocatorScreenshotOptions {
  path?: string;
  type?: 'png' | 'jpeg' | 'webp';
  quality?: number;
  omitBackground?: boolean;
  animations?: 'allow' | 'disabled';
  caret?: 'hide' | 'initial';
  scale?: 'css' | 'device';
  /** Temporary stylesheet applied to the page, same-origin frames and open shadow roots. */
  style?: string;
  /** Masks are painted in each target's document, including nested same-origin frames. */
  mask?: readonly (Locator | CaptureLocatorRef)[];
  maskColor?: string;
  /** Milliseconds to wait for a visible, stable element when capturing a locator or handle. */
  timeout?: number;
}

export interface PdfMargin {
  top?: string | number;
  right?: string | number;
  bottom?: string | number;
  left?: string | number;
}

export interface PdfOptions {
  path?: string;
  scale?: number;
  displayHeaderFooter?: boolean;
  headerTemplate?: string;
  footerTemplate?: string;
  printBackground?: boolean;
  landscape?: boolean;
  pageRanges?: string;
  format?: string;
  width?: string | number;
  height?: string | number;
  margin?: PdfMargin;
  preferCSSPageSize?: boolean;
  outline?: boolean;
  tagged?: boolean;
}

export interface EmulateMediaOptions {
  media?: 'screen' | 'print' | null;
  colorScheme?: 'light' | 'dark' | 'no-preference' | null;
  reducedMotion?: 'reduce' | 'no-preference' | null;
  forcedColors?: 'active' | 'none' | null;
  contrast?: 'no-preference' | 'more' | null;
}

export interface CaptureMethods {
  screenshot(options?: ScreenshotOptions): Promise<Buffer>;
  _locatorScreenshot(selector: string, options?: LocatorScreenshotOptions): Promise<Buffer>;
  pdf(options?: PdfOptions): Promise<Buffer>;
  setViewportSize(viewportSize: ViewportSize): Promise<void>;
  viewportSize(): ViewportSize | null;
  emulateMedia(options?: EmulateMediaOptions): Promise<void>;
}

export type CaptureRequest = (method: string, selector: string, value: string) => Promise<string>;

export function normalizeViewportSize(viewportSize: ViewportSize): ViewportSize;
export function installCapture<T extends object>(page: T, request: CaptureRequest, viewport?: ViewportSize | null): T & CaptureMethods;
