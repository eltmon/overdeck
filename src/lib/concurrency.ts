import { settleWithin } from './time-limit.js';

export function withConcurrencyLimit<T>(
  tasks: Array<() => Promise<T>>,
  max: number,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const results = new Array<T>(tasks.length);
    let index = 0;
    let running = 0;
    let completed = 0;
    let rejected = false;

    function next() {
      if (rejected) return;
      if (completed === tasks.length) {
        resolve(results);
        return;
      }
      while (running < max && index < tasks.length) {
        const i = index++;
        running++;
        tasks[i]!()
          .then((val) => {
            results[i] = val;
            running--;
            completed++;
            next();
          })
          .catch((err) => {
            rejected = true;
            reject(err);
          });
      }
    }

    next();
  });
}

interface SettledTtlEntry<T> {
  promise: Promise<T>;
  settledAt: number | null;
  value?: T;
}

export interface SettledTtlPromiseCache<K, V> {
  (key: K, load: () => Promise<V>): Promise<V>;
  /**
   * Drop one key's settled value (or every key when omitted) so the next read reloads.
   * In-flight loads are untouched unless `includeInFlight` is set, in which case the
   * entry is dropped even while its load is pending — the next `get` starts a fresh
   * load, while the in-flight promise still resolves to its own value for callers
   * already awaiting it.
   */
  invalidate(key?: K, options?: { includeInFlight?: boolean }): void;
}

/**
 * PAN-7164: how long one shared load may run. It is a backstop for a load that
 * never settles, so it is longer than any real one, the three-minute wait for
 * GitLab's rate limit included.
 */
export const SHARED_LOAD_LIMIT_MS = 5 * 60_000;

/** A shared load ran past its limit and was given up; the next caller starts a new one. */
export class SharedLoadLimitError extends Error {
  constructor(readonly step: string, readonly key: string, readonly limitMs: number) {
    super(`${step} for ${key} did not answer within ${limitMs / 1000} s`);
    this.name = 'SharedLoadLimitError';
  }
}

export interface SharedLoadLimit<K, V> {
  /** What the load reads, for the log line and the error (`GitLab open MR listing`). */
  readonly step?: string;
  readonly limitMs?: number;
  /** The answer callers get when the limit passes. Without it they get a `SharedLoadLimitError`. */
  readonly onLimit?: (key: K, error: SharedLoadLimitError) => V;
}

/**
 * Cache settled values for a TTL while preserving single-flight for pending
 * work. `ttlFor`, when given, overrides `ttlMs` per settled value — e.g. a
 * longer TTL for an "idle" answer than a "busy" one — and is ignored for
 * rejected loads, which keep today's behavior (entry dropped).
 *
 * PAN-7164: a pending load is shared only until `limit.limitMs`. Then every
 * caller that joined it is answered, the entry is dropped and logged, and the
 * next call loads again.
 */
export function createSettledTtlPromiseCache<K, V>(
  ttlMs: number,
  now: () => number = () => Date.now(),
  ttlFor?: (value: V) => number,
  limit: SharedLoadLimit<K, V> = {},
): SettledTtlPromiseCache<K, V> {
  const { step = 'shared read', limitMs = SHARED_LOAD_LIMIT_MS, onLimit } = limit;
  const entries = new Map<K, SettledTtlEntry<V>>();
  const get = (key: K, load: () => Promise<V>): Promise<V> => {
    const cached = entries.get(key);
    if (cached) {
      if (cached.settledAt === null) return cached.promise;
      const ttl = ttlFor ? ttlFor(cached.value as V) : ttlMs;
      if (now() - cached.settledAt < ttl) return cached.promise;
    }

    const drop = (): void => { if (entries.get(key) === entry) entries.delete(key); };
    const loaded = settleWithin(load(), limitMs, () => {
      const error = new SharedLoadLimitError(step, String(key), limitMs);
      console.warn(`[shared-read] ${error.message}; the next caller starts a new read`);
      return error;
    });
    const entry: SettledTtlEntry<V> = {
      settledAt: null,
      promise: onLimit
        ? loaded.catch((error: unknown) => {
          if (!(error instanceof SharedLoadLimitError) || error.step !== step) throw error;
          drop();
          return onLimit(key, error);
        })
        : loaded,
    };
    entries.set(key, entry);
    entry.promise.then(
      (value) => { entry.settledAt = now(); entry.value = value; },
      drop,
    );
    return entry.promise;
  };
  get.invalidate = (key?: K, options: { includeInFlight?: boolean } = {}): void => {
    if (key === undefined) {
      for (const [k, entry] of entries) {
        if (options.includeInFlight || entry.settledAt !== null) entries.delete(k);
      }
      return;
    }
    if (options.includeInFlight || entries.get(key)?.settledAt !== null) entries.delete(key);
  };
  return get;
}

/** Schedule promise work through one limiter shared by every caller of the returned function. */
export function createPromiseConcurrencyLimiter(max: number) {
  let active = 0;
  const queue: Array<() => void> = [];
  const drain = () => {
    while (active < max && queue.length > 0) queue.shift()!();
  };
  return <T>(task: () => Promise<T>): Promise<T> => new Promise<T>((resolve, reject) => {
    queue.push(() => {
      active++;
      task().then(resolve, reject).finally(() => {
        active--;
        drain();
      });
    });
    drain();
  });
}
