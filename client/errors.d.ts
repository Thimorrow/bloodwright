export declare class TimeoutError extends Error {}
export declare const errors: { TimeoutError: typeof TimeoutError };
export declare function throwIfAborted(signal?: AbortSignal): void;
