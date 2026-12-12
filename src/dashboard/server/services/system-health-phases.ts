/** PAN-6151/PAN-6177: per-phase timing and bounds for one system-health collection. */
import { performance } from 'node:perf_hooks';

/** PAN-6151: a collection still running this long logs which phase it waits on. */
export const SLOW_HEALTH_COLLECTION_MS = 5_000;
/** One collection's phases: a duration in ms, or `'pending'` while it runs. */
export type CollectionPhases = Map<string, number | 'pending'>;

export function formatCollectionPhases(phases: CollectionPhases): string {
  return [...phases].map(([name, value]) => `${name}=${value === 'pending' ? 'pending' : `${Math.round(value)}ms`}`).join(' ');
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
