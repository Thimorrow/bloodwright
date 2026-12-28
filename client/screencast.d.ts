import type { Disposable } from './index.js';

export interface ScreencastFrame {
  /** JPEG image. */
  data: Buffer;
  /** Same buffer as `data`. */
  buffer: Buffer;
  /** Wall clock time in milliseconds. */
  timestamp: number;
  viewportWidth: number;
  viewportHeight: number;
}

export interface ScreencastStartOptions {
  /**
   * Receives the frames one at a time. The next frame waits for the returned promise. While `path` records,
   * a slow callback misses frames instead of holding up the video.
   */
  onFrame?: (frame: ScreencastFrame) => unknown;
  /** Maximum size of the frames and the size of the video. Defaults to the viewport scaled to fit 800x800. */
  size?: { width: number; height: number };
  /** JPEG quality from 0 to 100. Defaults to 90. */
  quality?: number;
  /** Video frame rate. Defaults to 25. */
  fps?: number;
  /** Records a `.webm` video, or in Chromium with screen recording support an `.mp4` video. Saved on `stop()`. */
  path?: string;
}

export interface Screencast {
  /**
   * Starts frames and recording. Chromium uses its screencast. Firefox and WebKit poll screenshots.
   * Disposing the result stops it. Closing the page completes a video only in the artifacts directory.
   */
  start(options?: ScreencastStartOptions): Promise<Disposable>;
  /** Stops and saves the video to `path`. Does nothing if not started. */
  stop(): Promise<void>;
  /** Shows a chapter title above the page for `duration` milliseconds, 2000 by default. */
  showChapter(title: string, options?: { description?: string; duration?: number }): Promise<void>;
  /** Show a temporary label and optional pointer for page actions. */
  showActions(options?: {
    duration?: number;
    position?: 'top-left' | 'top' | 'top-right' | 'bottom-left' | 'bottom' | 'bottom-right';
    fontSize?: number;
    cursor?: 'pointer' | 'none';
    style?: { title?: string; point?: string; highlight?: string };
  }): Promise<Disposable>;
  hideActions(): Promise<void>;
  /**
   * Shows HTML above the page, including its dialogs and popovers. It stays across navigations until disposed.
   * Scripts and inline event handlers are removed. With `duration` in milliseconds the call removes the overlay
   * after that time and then resolves.
   */
  showOverlay(html: string, options?: { duration?: number }): Promise<Disposable>;
  /** Shows overlays hidden by `hideOverlays()`. */
  showOverlays(): Promise<void>;
  /** Hides the current overlays without removing them. */
  hideOverlays(): Promise<void>;
}
