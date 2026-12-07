/**
 * Partition lifecycle for the browser host (PAN-6044, PRD §5.6, D-3).
 *
 * - Idle close: a non-default persistent partition with no live tab for
 *   `PARTITION_IDLE_CLOSE_MS` (60 s) is closed on purpose, so its Chromium process exits. Its
 *   unloaded tabs stay listed and relaunch the partition on next use.
 * - Incognito: when the last incognito tab closes, the incognito context closes too, so its
 *   cookies are gone.
 * - The default partition stays open while the engine runs (it is the engine-start probe).
 *
 * The host calls `onTabLive` and `onTabGone` on tab open, close, free and unload, `touch` when
 * it opens a partition context (so a partition opened without a tab, such as for clearing
 * cookies, still idles out), and `creating` around a tab's page creation (so the idle close
 * never closes a context under a page being made).
 */
import type { ServerTab } from './host-types.js';
import { INCOGNITO_BROWSER_PROFILE_ID } from './server-browser-contexts.js';
import { DEFAULT_PROFILE_ID } from './tab-manager.js';

export const PARTITION_IDLE_CLOSE_MS = 60_000;

export interface PartitionLifecycleOptions {
  /** Live tabs (tabs with a page) of a profile. */
  readonly liveTabCount: (profileId: string) => number;
  /** Every listed tab of a profile, live or not. */
  readonly listedTabCount: (profileId: string) => Promise<number>;
  /** Closes the profile's partition on purpose (D-4: not an engine loss). */
  readonly closePartition: (profileId: string) => Promise<void>;
  readonly warn: (message: string, error?: unknown) => void;
}

export interface PartitionLifecycle {
  readonly onTabLive: (tab: Pick<ServerTab, 'profileId'>) => void;
  readonly onTabGone: (tab: Pick<ServerTab, 'profileId'>, closedTab: boolean) => void;
  /** A partition context was opened or reused: re-arm the idle close when it has no live tab. */
  readonly touch: (profileId: string) => void;
  /** A page is being created in the partition; the returned release ends that. */
  readonly creating: (profileId: string) => () => void;
  /** PAN-6048: resolves once no page is being created in the partition (D-16 page adoption waits for it). */
  readonly settled: (profileId: string) => Promise<void>;
  /** The partition closed (on purpose or not); its idle timer is moot. */
  readonly onPartitionClosed: (profileId: string) => void;
  readonly dispose: () => void;
}

export function createPartitionLifecycle(options: PartitionLifecycleOptions): PartitionLifecycle {
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Map<string, number>();
  const waiters = new Map<string, Array<() => void>>();
  const idleCloses = (profileId: string) => profileId !== DEFAULT_PROFILE_ID && profileId !== INCOGNITO_BROWSER_PROFILE_ID;

  const cancel = (profileId: string) => {
    clearTimeout(idleTimers.get(profileId));
    idleTimers.delete(profileId);
  };

  const close = (profileId: string) =>
    void options.closePartition(profileId).catch((error: unknown) => options.warn(`[browser] could not close partition ${profileId}:`, error));

  const scheduleIdleClose = (profileId: string) => {
    cancel(profileId);
    const timer = setTimeout(() => {
      idleTimers.delete(profileId);
      if (options.liveTabCount(profileId) > 0) return;
      // A page is being made in this partition: wait another period.
      if ((inFlight.get(profileId) ?? 0) > 0) return scheduleIdleClose(profileId);
      close(profileId);
    }, PARTITION_IDLE_CLOSE_MS);
    timer.unref?.();
    idleTimers.set(profileId, timer);
  };

  const touch = (profileId: string) => {
    if (!idleCloses(profileId) || options.liveTabCount(profileId) > 0) return cancel(profileId);
    scheduleIdleClose(profileId);
  };

  return {
    onTabLive: (tab) => cancel(tab.profileId),
    touch,
    creating: (profileId) => {
      inFlight.set(profileId, (inFlight.get(profileId) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (inFlight.get(profileId) ?? 1) - 1;
        if (left > 0) inFlight.set(profileId, left);
        else {
          inFlight.delete(profileId);
          for (const wake of waiters.get(profileId)?.splice(0) ?? []) wake();
        }
        touch(profileId);
      };
    },
    settled: (profileId) =>
      (inFlight.get(profileId) ?? 0) === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiters.set(profileId, [...(waiters.get(profileId) ?? []), resolve]);
          }),
    onTabGone: (tab, closedTab) => {
      const { profileId } = tab;
      if (profileId === DEFAULT_PROFILE_ID || options.liveTabCount(profileId) > 0) return;
      if (profileId === INCOGNITO_BROWSER_PROFILE_ID) {
        if (!closedTab) return;
        // One turn later, so the closing tab has left the tab list.
        setTimeout(() => {
          void options.listedTabCount(profileId).then((listed) => {
            if (listed === 0 && options.liveTabCount(profileId) === 0) close(profileId);
          });
        }, 0).unref?.();
        return;
      }
      scheduleIdleClose(profileId);
    },
    onPartitionClosed: cancel,
    dispose: () => {
      for (const timer of idleTimers.values()) clearTimeout(timer);
      idleTimers.clear();
    },
  };
}
