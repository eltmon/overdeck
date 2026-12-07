/**
 * The browser host's partition bookkeeping (PAN-6047 WI-8, PRD §5.7), moved out of
 * `server-browser.ts` with no behaviour change: the open context of each profile's partition and
 * the reverse, the contexts the host closed on purpose (PAN-6044 D-4), opening a partition with
 * its remembered permission grants, the launch-headroom gate for a cold partition (NFR-3), the
 * idle-close lifecycle, and what happens when a context closes.
 *
 * D-4: a close the host asked for, or an unexpected close of any partition but the default one,
 * unloads only that partition's tabs. An unexpected close of the default partition is an engine
 * loss (crash, kill): every other partition is closed and the next operation relaunches.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import type { BrowserContext } from 'playwright-core';

import { assertLaunchHeadroom } from './engine.js';
import type { ServerTab } from './host-types.js';
import { createPartitionLifecycle, type PartitionLifecycle } from './partition-lifecycle.js';
import { DEFAULT_PROFILE_ID } from './tab-manager.js';
import type { BrowserContextsPool, ServerBrowserDeps } from './server-browser-deps.js';
import { applyPartitionPermissions, clearAllSessionDecisions, clearSessionDecisions } from './site-permissions.js';

export interface PartitionContextsDeps {
  readonly host: Pick<ServerBrowserDeps, 'sitePermissions' | 'engineDeps' | 'readConfig' | 'warn'>;
  readonly tabs: ReadonlyMap<string, ServerTab>;
  /** Every listed tab, hidden ones included. */
  readonly listTabs: () => Promise<readonly BrowserTabSnapshot[]>;
  readonly engine: {
    /** The running engine's context pool, or null. */
    readonly pool: () => BrowserContextsPool | null;
    readonly stopping: () => boolean;
    /** Forgets the engine and answers the pool that was running. */
    readonly detach: () => BrowserContextsPool | null;
  };
  /** Read when a partition closes (the recovery module is built after this one). */
  readonly onPartitionClosed: (context: BrowserContext) => void;
  /** The engine was lost through `context`; the lost pool is closed after this runs. */
  readonly onEngineLost: (context: BrowserContext) => void;
}

export interface PartitionContexts {
  readonly partitions: PartitionLifecycle;
  readonly openContext: (contexts: BrowserContextsPool, profileId: string) => Promise<BrowserContext>;
  /** `openContext` after the headroom gate: a cold partition is a Chromium launch (NFR-3). */
  readonly openPartition: (contexts: BrowserContextsPool, profileId: string, force: boolean) => Promise<BrowserContext>;
  /** The profile's open partition context, or null. */
  readonly openedContext: (profileId: string) => BrowserContext | null;
  readonly liveTabs: (profileId: string) => ServerTab[];
  readonly listedTabs: (profileId: string) => Promise<BrowserTabSnapshot[]>;
  /** Closes a partition on purpose (D-4): its tabs unload, the engine keeps running. */
  readonly closePartition: (profileId: string) => Promise<void>;
  readonly onContextClosed: (context: BrowserContext) => void;
}

export function createPartitionContexts(deps: PartitionContextsDeps): PartitionContexts {
  /** PAN-6044: the open context of each profile's partition, and the reverse. */
  const profileContexts = new Map<string, BrowserContext>();
  const contextProfiles = new WeakMap<BrowserContext, string>();
  /** Contexts the host closed on purpose (D-4). */
  const deliberate = new WeakSet<BrowserContext>();

  const liveTabs = (profileId: string) => [...deps.tabs.values()].filter((tab) => tab.profileId === profileId);
  const listedTabs = async (profileId: string) => (await deps.listTabs()).filter((tab) => tab.profileId === profileId);

  const warn = deps.host.warn;
  const closePartition = async (profileId: string) => {
    const pool = deps.engine.pool();
    const context = profileContexts.get(profileId);
    if (!pool || !context) return;
    deliberate.add(context);
    // Unload its tabs first: the context's own close event may come turns after its pages'.
    clearSessionDecisions(profileId);
    partitions.onPartitionClosed(profileId);
    deps.onPartitionClosed(context);
    profileContexts.delete(profileId);
    await pool.closeContext(profileId);
  };

  const partitions = createPartitionLifecycle({
    liveTabCount: (profileId) => liveTabs(profileId).length,
    listedTabCount: async (profileId) => (await listedTabs(profileId)).length,
    closePartition,
    warn,
  });

  const openContext = async (contexts: BrowserContextsPool, profileId: string) => {
    const context = await contexts.contextFor(profileId);
    // §5.9: a new partition context gets the profile's remembered permission grants.
    if (!contextProfiles.has(context)) {
      await applyPartitionPermissions(context, profileId, deps.host.sitePermissions).catch((error: unknown) =>
        warn('[browser] could not apply site permissions:', error),
      );
    }
    contextProfiles.set(context, profileId);
    profileContexts.set(profileId, context);
    partitions.touch(profileId);
    return context;
  };

  const openPartition = async (contexts: BrowserContextsPool, profileId: string, force: boolean) => {
    if (!profileContexts.has(profileId)) await assertLaunchHeadroom({ force }, deps.host.engineDeps(deps.host.readConfig()));
    return openContext(contexts, profileId);
  };

  const onContextClosed = (context: BrowserContext) => {
    if (deps.engine.stopping()) return;
    const profileId = contextProfiles.get(context);
    if (profileId !== undefined && profileContexts.get(profileId) === context) profileContexts.delete(profileId);
    if (profileId !== undefined && (deliberate.has(context) || profileId !== DEFAULT_PROFILE_ID)) {
      clearSessionDecisions(profileId);
      partitions.onPartitionClosed(profileId);
      deps.onPartitionClosed(context);
      return;
    }
    const lost = deps.engine.detach();
    clearAllSessionDecisions();
    // Other partitions run their own Chromium; close them so none outlives the lost engine.
    for (const [otherProfileId, other] of profileContexts) {
      if (other === context) continue;
      deliberate.add(other);
      partitions.onPartitionClosed(otherProfileId);
      deps.onPartitionClosed(other);
    }
    profileContexts.clear();
    deps.onEngineLost(context);
    void lost?.close().catch(() => undefined);
  };

  return {
    partitions,
    openContext,
    openPartition,
    openedContext: (profileId) => (deps.engine.pool() ? (profileContexts.get(profileId) ?? null) : null),
    liveTabs,
    listedTabs,
    closePartition,
    onContextClosed,
  };
}
