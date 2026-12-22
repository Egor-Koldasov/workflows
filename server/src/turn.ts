import { AsyncLocalStorage } from "node:async_hooks";

// Bind retries to the initiating turn even when a new request is already
// running. The SDK's own timeout must continue to work too.
const current = new AsyncLocalStorage<AbortSignal>();
export const turnFetch: typeof fetch = (url, options) => {
  const signal = current.getStore();
  signal?.throwIfAborted();
  const signals = [
    ...(signal ? [signal] : []),
    ...(options?.signal ? [options.signal] : []),
  ];
  return fetch(url, { ...options, signal: AbortSignal.any(signals) });
};

export async function duringTurn<T>(
  signal: AbortSignal,
  request: () => Promise<T>,
) {
  signal.throwIfAborted();
  let abort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([stopped, current.run(signal, request)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
