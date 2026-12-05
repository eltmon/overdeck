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
 * The host calls `onTabLive` and `onTabGone` on tab open, close, free and unload.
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
  /** The partition closed (on purpose or not); its idle timer is moot. */
  readonly onPartitionClosed: (profileId: string) => void;
  readonly dispose: () => void;
}

export function createPartitionLifecycle(options: PartitionLifecycleOptions): PartitionLifecycle {
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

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
      if (options.liveTabCount(profileId) === 0) close(profileId);
    }, PARTITION_IDLE_CLOSE_MS);
    timer.unref?.();
    idleTimers.set(profileId, timer);
  };

  return {
    onTabLive: (tab) => cancel(tab.profileId),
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
