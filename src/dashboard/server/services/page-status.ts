/**
 * page-status (PAN-7177) — the small status answers that every open page shows,
 * checked once by the server instead of polled by each tab.
 *
 * Nearly all of them say the same thing for hours (no disk alert, not paused,
 * signed in), and they made 37 of an idle tab's 93 requests per minute. The set
 * is separate from `needs-you-state.ts` on purpose: some of these sources are
 * slow, and one that does not answer must never bring back the needs-you polls.
 *
 * The server checks only while a visible page holds `pan.subscribePageStatus`.
 * `everyMs` is at least the interval the page polled at while all was well. The
 * three dear ones are read once a minute (58 to 85 ms of the main thread each,
 * measured 2026-12-24), and the workspace list also after an event that can
 * change it. All of them together cost about 0.3 s a minute; the budget is 0.5 s
 * (PAN-7176). A page that polled faster during a problem (a blocked sign-in,
 * CLIProxy down) still does so itself. `changeKey` leaves out what moves on every
 * read. A view that shows such a number keeps its own poll while it is open.
 */
import { Effect } from 'effect';
import type { DiskAlertSnapshot, NetworkStatus } from '@overdeck/contracts';
import { getEventStore } from '../event-store.js';
import { setPageStatusWake } from './page-status-wake.js';
import { createWatchedReads, type WatchedSource } from './watched-reads.js';

const PAGE_STATUS_ROUTES = {
  diskAlert: '/api/disk-alert',
  ttsControl: '/api/tts/control',
  notificationPause: '/api/notifications/pause',
  strandedSessions: '/api/plan-usage/accounts/stranded',
  deaconPause: '/api/deacon/pause',
  linearMcpAuth: '/api/linear-mcp-auth',
  codexAuth: '/api/settings/codex-auth',
  deftIssues: '/api/deft/issues',
  cliproxy: '/api/cliproxy/status',
  syncStatus: '/api/sync-status',
  trackerStatus: '/api/tracker-status',
  harnessAutoUpdate: '/api/harness-auto-update',
  deployStaleness: '/api/deploy/staleness',
  workspaceRegistry: '/api/workspace-registry',
  network: '/api/network/status',
} as const;

export type PageStatusName = keyof typeof PAGE_STATUS_ROUTES;
export const PAGE_STATUS_NAMES = Object.keys(PAGE_STATUS_ROUTES) as PageStatusName[];

/** The route that answers with the same body. Its access rule is the feed's access rule. */
export const pageStatusRoute = (name: PageStatusName): string => PAGE_STATUS_ROUTES[name];

const withoutCheckedAt = ({ checkedAt: _, ...rest }: { checkedAt?: unknown }): unknown => rest;

/** Free space moves on every read. It is on screen only during an alert, in GiB with one decimal. */
export function diskAlertChangeKey({ checkedAt: _, availableBytes, ...rest }: DiskAlertSnapshot): unknown {
  return { ...rest, free: rest.level === 'ok' || availableBytes === null ? null : (availableBytes / 1024 ** 3).toFixed(1) };
}

/** The daemon's video memory moves on every read. Only the open sound menu shows it. */
export function ttsControlChangeKey({ daemon, ...rest }: { daemon: { gpuMemoryUsedMb?: unknown } }): unknown {
  const { gpuMemoryUsedMb: _, ...shown } = daemon;
  return { ...rest, daemon: shown };
}

/** These move with every read of GitHub, and the page shows none of them. */
export function networkChangeKey({ outages, gitHub, ...rest }: NetworkStatus): unknown {
  return { ...rest, outages: outages.map(({ host, since }) => ({ host, since })), gitHub: gitHub && { lastPulseAt: gitHub.lastPulseAt, failure: gitHub.failure } };
}

/** The routes are imported on first use: they import services that import this module's callers. */
export const pageStatusSources: Record<PageStatusName, WatchedSource> = {
  diskAlert: { everyMs: 10_000, changeKey: diskAlertChangeKey, read: async () => (await import('./disk-alert-service.js')).getDiskAlertSnapshot() },
  ttsControl: { everyMs: 10_000, changeKey: ttsControlChangeKey, read: async () => (await import('../routes/tts.js')).getTtsControlState() },
  notificationPause: { everyMs: 15_000, read: async () => (await import('../../../lib/notifications/pause.js')).readNotificationPause() },
  strandedSessions: { everyMs: 60_000, changeKey: withoutCheckedAt, read: async () => (await import('./claude-account-sessions.js')).listStrandedSessions() },
  deaconPause: { everyMs: 30_000, read: async () => ({ paused: (await import('../../../lib/overdeck/control-settings.js')).isDeaconGloballyPaused() }) },
  linearMcpAuth: { everyMs: 30_000, read: async () => (await import('../routes/linear-mcp-auth.js')).linearMcpAuthStatus() },
  codexAuth: { everyMs: 60_000, read: async () => Effect.runPromise((await import('../routes/codex-auth.js')).codexAuthStatus) },
  deftIssues: { everyMs: 30_000, read: async () => (await import('../routes/deft.js')).deftIssueList() },
  cliproxy: { everyMs: 60_000, changeKey: withoutCheckedAt, read: async () => (await import('../routes/cliproxy.js')).refreshStatus() },
  syncStatus: { everyMs: 60_000, read: async () => (await import('./sync-auto-service.js')).getSyncStatus() },
  trackerStatus: { everyMs: 60_000, read: async () => (await import('../routes/misc/trackers.js')).trackerStatus() },
  harnessAutoUpdate: { everyMs: 60_000, read: async () => (await import('./harness-auto-update-service.js')).getHarnessAutoUpdateSnapshot() },
  deployStaleness: { everyMs: 60_000, read: async () => (await import('./system-health-service.js')).getDeployStaleness() },
  network: { everyMs: 15_000, changeKey: networkChangeKey, read: async () => (await import('../routes/network.js')).networkStatus() },
  workspaceRegistry: { everyMs: 60_000, large: true, read: async () => (await import('../routes/workspace-registry.js')).workspaceRegistryList() },
};

/** What can change a row of the workspace list: a workspace, or the state its badge shows (branch, PR, agent). */
const WORKSPACE_LIST_EVENTS: ReadonlySet<string> = new Set([
  'issue_state.changed', 'workspace.created', 'workspace.wipe_started', 'workspace.destroyed', 'workspace.deleted', 'workspace.aborted',
]);

const listeners = new Set<(revision: number) => void>();
const state = createWatchedReads('page-status', pageStatusSources, (revision) => { for (const listener of listeners) listener(revision); });
setPageStatusWake(state.wake);
let hearsEvents = false;

const openedListeners = new Set<() => void>();

/** Whether a dashboard page is visible somewhere. */
export function isPageOpen(): boolean {
  return listeners.size > 0;
}

/** Called each time a page becomes visible. A listener must not throw. */
export function onPageOpened(listener: () => void): () => void {
  openedListeners.add(listener);
  return () => { openedListeners.delete(listener); };
}

/** Check the answers until the returned release is called. `listener` gets the current revision, then each new one. */
export function subscribePageStatus(listener: (revision: number) => void): () => void {
  if (!hearsEvents) {
    hearsEvents = true;
    // Kept for good: a change while no page is visible must be read when one is again.
    getEventStore().subscribe((event) => { if (WORKSPACE_LIST_EVENTS.has(event.type)) state.touch('workspaceRegistry'); });
  }
  listeners.add(listener);
  const release = state.retain();
  listener(state.revision());
  for (const opened of openedListeners) opened();
  return () => {
    listeners.delete(listener);
    release();
  };
}

export const readPageStatus = state.read;
