import { fileURLToPath } from 'node:url';

// V8 names ESM callers by URL. Only decode frame locations, never URLs
// embedded in the error message or in a browser's HTTP stack.
export function nativeStack(stack, windows = process.platform === 'win32') {
  if (!windows || typeof stack !== 'string') return stack;
  return stack.replace(/^([ \t]*at (?:async )?(?:[^\r\n]*? \()?)(file:\/\/[^\s]+?)(:\d+:\d+\)?)$/gm,
    (frame, prefix, url, position) => {
      try {
        const file = fileURLToPath(url, {windows:true});
        return /[\r\n]/.test(file) ? frame : prefix + file + position;
      } catch { return frame; }
    });
}

export function formatErrorStack(error) {
  if (process.platform !== 'win32') return error;
  // A binding or a custom matcher may throw an immutable error.
  try {
    if (error instanceof Error) {
      const original = error.stack;
      const stack = nativeStack(original);
      if (stack !== original) error.stack = stack;
    }
  } catch {}
  return error;
}

export class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TimeoutError';
  }
}
export const errors = {TimeoutError};
export function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = Error('Operation aborted', {cause:signal.reason});
  error.name = 'AbortError';
  throw error;
}
