/** PAN-6151/PAN-6177: per-phase timing and bounds for one system-health collection. */
import { performance } from 'node:perf_hooks';

/** PAN-6151: a collection still running this long logs which phase it waits on. */
export const SLOW_HEALTH_COLLECTION_MS = 5_000;
/** PAN-6177: a phase still pending this long settles with its fallback; the collection stops waiting. */
export const HEALTH_PHASE_TIMEOUT_MS = 10_000;
/** PAN-6177: the sampler's backstop for a whole collection (twice the phase bound). */
export const HEALTH_COLLECTION_TIMEOUT_MS = 20_000;

/** One collection's phases: a duration in ms, `'pending'` while it runs, `'timed-out'` once it fell back. */
export type CollectionPhases = Map<string, number | 'pending' | 'timed-out'>;

export function formatCollectionPhases(phases: CollectionPhases): string {
  return [...phases].map(([name, value]) => `${name}=${typeof value === 'string' ? value : `${Math.round(value)}ms`}`).join(' ');
}

/** Marks `name` pending, then records its duration since `startedAt` when `work` settles. */
export function trackCollectionPhase<T>(
  phases: CollectionPhases,
  name: string,
  work: Promise<T>,
  startedAt: number,
  now: () => number = () => performance.now(),
): Promise<T> {
  phases.set(name, 'pending');
  return work.finally(() => { phases.set(name, now() - startedAt); });
}

export interface BoundPhaseOptions<T> {
  /** The value the phase reports when `work` has not settled in time. */
  readonly onTimeout: () => T;
  /** Defaults to HEALTH_PHASE_TIMEOUT_MS. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

/**
 * Settles with `work`'s value, or with `onTimeout()` when `work` is still pending after
 * `timeoutMs`. Records the duration, or `'timed-out'`, in `phases`. A rejection before the
 * deadline propagates unchanged (PAN-6177 D-7). A settle after the deadline changes nothing,
 * and a rejection after the deadline is swallowed, so it is never unhandled.
 */
export function boundCollectionPhase<T>(
  phases: CollectionPhases,
  name: string,
  work: Promise<T>,
  startedAt: number,
  options: BoundPhaseOptions<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? HEALTH_PHASE_TIMEOUT_MS;
  const now = options.now ?? (() => performance.now());
  const warn = options.warn ?? ((message: string) => console.warn(message));
  phases.set(name, 'pending');
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      phases.set(name, 'timed-out');
      warn(`[system-health] ${name} phase did not finish within ${timeoutMs}ms; reporting it as unknown`);
      try {
        resolve(options.onTimeout());
      } catch (error) {
        reject(error);
      }
    }, timeoutMs);
    timer.unref?.();
    work.then((value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      phases.set(name, now() - startedAt);
      resolve(value);
    }, (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      phases.set(name, now() - startedAt);
      reject(error);
    });
  });
}

export interface SlowCollectionWatchDeps {
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/**
 * PAN-6151: at SLOW_HEALTH_COLLECTION_MS, warn once with the phases still pending,
 * so a hung collection names its phase. The returned finish() clears the timer and,
 * when the collection took SLOW_HEALTH_COLLECTION_MS or longer, warns with every duration.
 */
export function watchSlowCollection(
  phases: CollectionPhases,
  startedAt: number,
  deps: SlowCollectionWatchDeps = {},
): () => void {
  const now = deps.now ?? (() => performance.now());
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const schedule = deps.setTimeout ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  });
  const cancel = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let finished = false;
  const handle = schedule(() => {
    if (finished) return;
    warn(`[system-health] collection still running after ${SLOW_HEALTH_COLLECTION_MS}ms: ${formatCollectionPhases(phases)}`);
  }, SLOW_HEALTH_COLLECTION_MS);
  return () => {
    if (finished) return;
    finished = true;
    cancel(handle);
    const total = now() - startedAt;
    if (total >= SLOW_HEALTH_COLLECTION_MS) {
      warn(`[system-health] slow collection ${Math.round(total)}ms: ${formatCollectionPhases(phases)}`);
    }
  };
}
