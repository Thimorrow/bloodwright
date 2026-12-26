import type { Disposable } from './index.js';

export interface Screencast {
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
