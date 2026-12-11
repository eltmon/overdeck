/**
 * The browser host's partition bookkeeping (PAN-6047 WI-8, WI-9c, PRD §5.7). A partition is the
 * pair (profile, execution host): one Chromium process each. This module keeps the open context
 * of each partition and the reverse, the contexts the host closed on purpose (PAN-6044 D-4),
 * opens a partition with its profile's remembered permission grants, gates a cold partition's
 * launch on headroom (NFR-3), runs the idle-close lifecycle and handles a context's close.
 *
 * D-4: a close the host asked for, or an unexpected close of any partition but the local default
 * one, unloads only that partition's tabs. An unexpected close of the local default partition is an
 * engine loss (crash, kill): every other partition is closed and the next operation relaunches.
 *
 * Profile-level operations (`liveTabs`, `listedTabs`, `closePartition`) cover every partition of
 * the profile, local and linked. The lifecycle keys a local partition by its profile id and a
 * linked one by `<profile>\0<environment>`, so its rules (the local default never idle-closes,
 * incognito closes with its last tab) apply to the local partitions only.
 */
import { LOCAL_BROWSER_EXECUTION_HOST, type BrowserExecutionHost, type BrowserTabSnapshot } from '@overdeck/contracts';
import type { BrowserContext } from 'playwright-core';

import { assertLaunchHeadroom } from './engine.js';
import type { ServerTab } from './host-types.js';
import { createPartitionLifecycle } from './partition-lifecycle.js';
import type { BrowserContextsPool, ServerBrowserDeps } from './server-browser-deps.js';
import { applyPartitionPermissions, clearAllSessionDecisions, clearSessionDecisions } from './site-permissions.js';
import { DEFAULT_PROFILE_ID } from './tab-manager.js';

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

type HostOf = Pick<ServerTab, 'profileId' | 'executionHost'>;

/** The partition lifecycle's id: the profile id for a local partition, `<profile>\0<env>` for a linked one. */
export const partitionId = (profileId: string, host: BrowserExecutionHost = LOCAL_BROWSER_EXECUTION_HOST): string =>
  host.kind === 'local' ? profileId : `${profileId}\u0000${host.environmentId}`;

export interface PartitionContexts {
  readonly partitions: {
    readonly onTabLive: (tab: HostOf) => void;
    readonly onTabGone: (tab: HostOf, closedTab: boolean) => void;
    readonly creating: (profileId: string, host: BrowserExecutionHost) => () => void;
    /** PAN-6048 (D-16): resolves once the local partition's in-flight tab pages are registered. */
    readonly settled: (profileId: string) => Promise<void>;
    readonly dispose: () => void;
  };
  readonly openContext: (contexts: BrowserContextsPool, profileId: string, host?: BrowserExecutionHost) => Promise<BrowserContext>;
  /** `openContext` after the headroom gate: a cold partition is a Chromium launch (NFR-3). */
  readonly openPartition: (contexts: BrowserContextsPool, profileId: string, force: boolean, host?: BrowserExecutionHost) => Promise<BrowserContext>;
  /** The profile's open local partition context, or null. */
  readonly openedContext: (profileId: string) => BrowserContext | null;
  readonly liveTabs: (profileId: string) => ServerTab[];
  readonly listedTabs: (profileId: string) => Promise<BrowserTabSnapshot[]>;
  /** Closes every partition of the profile on purpose (D-4): their tabs unload, the engine keeps running. */
  readonly closePartition: (profileId: string) => Promise<void>;
  /** PAN-6047 §5.8: closes every partition that browses through a linked environment (unlink). */
  readonly closeEnvironment: (environmentId: string) => Promise<void>;
  readonly onContextClosed: (context: BrowserContext) => void;
}

interface Partition {
  readonly profileId: string;
  readonly host: BrowserExecutionHost;
}

export function createPartitionContexts(deps: PartitionContextsDeps): PartitionContexts {
  /** The open context of each partition (by lifecycle id), and the reverse. */
  const partitionContexts = new Map<string, BrowserContext>();
  const contextPartitions = new WeakMap<BrowserContext, Partition>();
  const partitionsById = new Map<string, Partition>();
  /** Contexts the host closed on purpose (D-4). */
  const deliberate = new WeakSet<BrowserContext>();
  const warn = deps.host.warn;
  const idOf = (tab: HostOf) => partitionId(tab.profileId, tab.executionHost);

  const liveTabs = (profileId: string) => [...deps.tabs.values()].filter((tab) => tab.profileId === profileId);
  const listedTabs = async (profileId: string) => (await deps.listTabs()).filter((tab) => tab.profileId === profileId);

  /** Closes one partition on purpose. */
  const closeOne = async (id: string) => {
    const pool = deps.engine.pool();
    const context = partitionContexts.get(id);
    const partition = partitionsById.get(id);
    if (!pool || !context || !partition) return;
    deliberate.add(context);
    // Unload its tabs first: the context's own close event may come turns after its pages'.
    if (partition.host.kind === 'local') clearSessionDecisions(partition.profileId);
    lifecycle.onPartitionClosed(id);
    deps.onPartitionClosed(context);
    partitionContexts.delete(id);
    await pool.closeContext(partition.profileId, partition.host);
  };

  const closePartition = async (profileId: string) => {
    const ids = [...partitionsById].filter(([, partition]) => partition.profileId === profileId).map(([id]) => id);
    for (const id of ids) await closeOne(id);
  };

  const closeEnvironment = async (environmentId: string) => {
    const ids = [...partitionsById]
      .filter(([, partition]) => partition.host.kind === 'linked' && partition.host.environmentId === environmentId)
      .map(([id]) => id);
    for (const id of ids) await closeOne(id);
  };

  const lifecycle = createPartitionLifecycle({
    liveTabCount: (id) => [...deps.tabs.values()].filter((tab) => idOf(tab) === id).length,
    listedTabCount: async (id) => (await deps.listTabs()).filter((tab) => idOf(tab) === id).length,
    closePartition: closeOne,
    warn,
  });

  const openContext = async (contexts: BrowserContextsPool, profileId: string, host: BrowserExecutionHost = LOCAL_BROWSER_EXECUTION_HOST) => {
    const context = await contexts.contextFor(profileId, undefined, host);
    // §5.9: a new partition context gets the profile's remembered permission grants.
    if (!contextPartitions.has(context)) {
      await applyPartitionPermissions(context, profileId, deps.host.sitePermissions).catch((error: unknown) =>
        warn('[browser] could not apply site permissions:', error),
      );
    }
    const id = partitionId(profileId, host);
    const partition = { profileId, host };
    contextPartitions.set(context, partition);
    partitionContexts.set(id, context);
    partitionsById.set(id, partition);
    lifecycle.touch(id);
    return context;
  };

  const openPartition = async (
    contexts: BrowserContextsPool,
    profileId: string,
    force: boolean,
    host: BrowserExecutionHost = LOCAL_BROWSER_EXECUTION_HOST,
  ) => {
    if (!partitionContexts.has(partitionId(profileId, host))) {
      await assertLaunchHeadroom({ force }, deps.host.engineDeps(deps.host.readConfig()));
    }
    return openContext(contexts, profileId, host);
  };

  const onContextClosed = (context: BrowserContext) => {
    if (deps.engine.stopping()) return;
    const partition = contextPartitions.get(context);
    const id = partition ? partitionId(partition.profileId, partition.host) : undefined;
    if (id !== undefined && partitionContexts.get(id) === context) partitionContexts.delete(id);
    const engineDefault = partition?.profileId === DEFAULT_PROFILE_ID && partition.host.kind === 'local';
    if (partition && id !== undefined && (deliberate.has(context) || !engineDefault)) {
      if (partition.host.kind === 'local') clearSessionDecisions(partition.profileId);
      lifecycle.onPartitionClosed(id);
      deps.onPartitionClosed(context);
      return;
    }
    const lost = deps.engine.detach();
    clearAllSessionDecisions();
    // Other partitions run their own Chromium; close them so none outlives the lost engine.
    for (const [otherId, other] of partitionContexts) {
      if (other === context) continue;
      deliberate.add(other);
      lifecycle.onPartitionClosed(otherId);
      deps.onPartitionClosed(other);
    }
    partitionContexts.clear();
    deps.onEngineLost(context);
    void lost?.close().catch(() => undefined);
  };

  return {
    partitions: {
      onTabLive: (tab) => lifecycle.onTabLive({ profileId: idOf(tab) }),
      onTabGone: (tab, closedTab) => lifecycle.onTabGone({ profileId: idOf(tab) }, closedTab),
      creating: (profileId, host) => lifecycle.creating(partitionId(profileId, host)),
      settled: (profileId) => lifecycle.settled(partitionId(profileId)),
      dispose: () => lifecycle.dispose(),
    },
    openContext,
    openPartition,
    openedContext: (profileId) => (deps.engine.pool() ? (partitionContexts.get(partitionId(profileId)) ?? null) : null),
    liveTabs,
    listedTabs,
    closePartition,
    closeEnvironment,
    onContextClosed,
  };
}
