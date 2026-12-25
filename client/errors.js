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
