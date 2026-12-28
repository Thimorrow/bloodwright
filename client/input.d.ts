export type MouseButton = 'left' | 'right' | 'middle';

export interface PointerOptions {
  signal?: AbortSignal;
  timeout?: number;
  force?: boolean;
  /** Coordinates relative to the top left of the padding box. */
  position?: {x: number; y: number};
  scroll?: 'auto' | 'none';
  /** Check actionability without dispatching mouse input. */
  trial?: boolean;
}

export function pointerOptions(options: PointerOptions, method: string): Omit<PointerOptions, 'timeout'>;

export interface DragOptions {
  signal?: AbortSignal;
  /** Bypass visibility, stability and hit testing. A point in the viewport is still required. */
  force?: boolean;
  /** @deprecated Accepted for compatibility. Has no effect. */
  noWaitAfter?: boolean;
  scroll?: 'auto' | 'none';
  /** Coordinates relative to the top left of the source padding box. */
  sourcePosition?: { x: number; y: number };
  /** Coordinates relative to the top left of the target padding box. */
  targetPosition?: { x: number; y: number };
  /** Number of moves with the left button held, defaulting to one. */
  steps?: number;
  /** Milliseconds for the gesture, including both endpoints. Zero disables the timeout. */
  timeout?: number;
  /** Check both endpoints without sending any mouse input. */
  trial?: boolean;
}

export interface DragAndDropOptions extends DragOptions {
  strict?: boolean;
}

export interface Keyboard {
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
  insertText(text: string): Promise<void>;
  type(text: string, options?: { delay?: number }): Promise<void>;
  press(key: string, options?: { delay?: number }): Promise<void>;
}

export interface Mouse {
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(options?: { button?: MouseButton; clickCount?: number }): Promise<void>;
  up(options?: { button?: MouseButton; clickCount?: number }): Promise<void>;
  click(
    x: number,
    y: number,
    options?: {
      button?: MouseButton;
      clickCount?: number;
      delay?: number;
      steps?: number;
    },
  ): Promise<void>;
  dblclick(
    x: number,
    y: number,
    options?: {
      button?: MouseButton;
      delay?: number;
      steps?: number;
    },
  ): Promise<void>;
  wheel(deltaX: number, deltaY: number): Promise<void>;
}

export interface Touchscreen {
  tap(x: number, y: number): Promise<void>;
}

export type InputRequest = (method: string, selector: string, value: string) => Promise<string>;

export function installInput<T extends object>(
  page: T,
  request: InputRequest,
): T & {
  keyboard: Keyboard;
  mouse: Mouse;
  touchscreen: Touchscreen;
  dragAndDrop(source: string, target: string, options?: DragAndDropOptions): Promise<void>;
};
