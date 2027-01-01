/**
 * Time limits that hold even when the work never settles (PAN-7164).
 *
 * An abort signal alone is not a limit. On Node 22.22.0 (undici 6.23), when the
 * abort fires within about a millisecond of a gzip response finishing,
 * `response.json()` stays pending for ever: it neither resolves nor rejects,
 * and no socket is left. Measured on a loopback server: 11 of 1740 gzip reads
 * whose abort was timed near the end of the body, and none with a plain body.
 * On 2026-12-23 one lost answer was joined by every later reader of the same
 * project and took the dashboard's connections with it.
 *
 * So every limit here is a race with a timer that this module owns.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** When the limit of the request around the running code ends, in epoch milliseconds. */
const limitEndsAt = new AsyncLocalStorage<number>();

/** What is left of the limit of the request around the running code; undefined without one. A timer keeps the context after the request, so a limit that is over does not count. */
export function msUntilRequestLimit(): number | undefined {
  const left = (limitEndsAt.getStore() ?? 0) - Date.now();
  return left > 0 ? left : undefined;
}

/** `work`, or the rejection `onLimit` builds when `limitMs` passes first. A late answer is dropped. */
export function settleWithin<T>(work: Promise<T>, limitMs: number, onLimit: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onLimit()), limitMs);
    // A CLI process must not stay alive for the limit of a read it no longer needs.
    timer.unref?.();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** The outcome of `work`, or the reason of the signal when that comes first. The work itself is not stopped. */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** A request, its body included, did not finish within its limit. */
export class RequestTimeLimitError extends Error {
  constructor(readonly operation: string, readonly limitMs: number) {
    super(`${operation} did not finish within ${limitMs} ms`);
    this.name = 'RequestTimeLimitError';
  }
}

/**
 * Run one HTTP request under a limit that covers the response body. `run` gets
 * the signal for `fetch` and must read the body before it returns: a body read
 * after `run` has no limit. `scripts/lint-fetch-limit.mjs` refuses a new
 * server-side `fetch` that pairs a signal with a body read outside this helper.
 */
export async function withRequestLimit<T>(
  operation: string,
  limitMs: number,
  run: (signal: AbortSignal) => Promise<T>,
  limitError: () => Error = () => new RequestTimeLimitError(operation, limitMs),
): Promise<T> {
  const controller = new AbortController();
  try {
    return await settleWithin(limitEndsAt.run(Date.now() + limitMs, () => run(controller.signal)), limitMs, () => {
      const error = limitError();
      controller.abort(error);
      return error;
    });
  } catch (error) {
    // The request may reject with its own abort error first; callers see one error for the limit.
    throw controller.signal.aborted ? limitError() : error;
  }
}
