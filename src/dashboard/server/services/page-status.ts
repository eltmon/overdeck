/**
 * page-status (PAN-7177) — the small status answers that every open page shows,
 * checked once by the server instead of polled by each tab.
 *
 * Nearly all of them say the same thing for hours (no disk alert, not paused,
 * signed in), and they made 37 of an idle tab's 93 requests per minute. The set
 * is separate from `needs-you-state.ts` on purpose: some of these sources are
 * slow, and one that does not answer must never bring back the needs-you polls.
 *
 * `everyMs` is the interval the page polled at while all was well, so the server
 * never works harder for one visible page than it did. A page that polled faster
 * during a problem (a blocked sign-in, CLIProxy down) still does so itself. `changeKey` leaves out what moves on every
 * read. A view that shows such a number keeps its own poll while it is open.
 */
import { Effect } from 'effect';
import type { DiskAlertSnapshot } from '@overdeck/contracts';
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

/** The routes are imported on first use: they import services that import this module's callers. */
export const pageStatusSources: Record<PageStatusName, WatchedSource> = {
  diskAlert: { everyMs: 10_000, changeKey: diskAlertChangeKey, read: async () => (await import('./disk-alert-service.js')).getDiskAlertSnapshot() },
  ttsControl: { everyMs: 10_000, changeKey: ttsControlChangeKey, read: async () => (await import('../routes/tts.js')).getTtsControlState() },
  notificationPause: { everyMs: 15_000, read: async () => (await import('../../../lib/notifications/pause.js')).readNotificationPause() },
  strandedSessions: { everyMs: 15_000, changeKey: withoutCheckedAt, read: async () => (await import('./claude-account-sessions.js')).listStrandedSessions() },
  deaconPause: { everyMs: 30_000, read: async () => ({ paused: (await import('../../../lib/overdeck/control-settings.js')).isDeaconGloballyPaused() }) },
  linearMcpAuth: { everyMs: 30_000, read: async () => (await import('../routes/linear-mcp-auth.js')).linearMcpAuthStatus() },
  codexAuth: { everyMs: 30_000, read: async () => Effect.runPromise((await import('../routes/codex-auth.js')).codexAuthStatus) },
  deftIssues: { everyMs: 30_000, read: async () => (await import('../routes/deft.js')).deftIssueList() },
  cliproxy: { everyMs: 60_000, changeKey: withoutCheckedAt, read: async () => (await import('../routes/cliproxy.js')).refreshStatus() },
  syncStatus: { everyMs: 60_000, read: async () => (await import('./sync-auto-service.js')).getSyncStatus() },
  trackerStatus: { everyMs: 60_000, read: async () => (await import('../routes/misc/trackers.js')).trackerStatus() },
  harnessAutoUpdate: { everyMs: 60_000, read: async () => (await import('./harness-auto-update-service.js')).getHarnessAutoUpdateSnapshot() },
  deployStaleness: { everyMs: 60_000, read: async () => (await import('./system-health-service.js')).getDeployStaleness() },
  workspaceRegistry: { everyMs: 10_000, large: true, read: async () => (await import('../routes/workspace-registry.js')).workspaceRegistryList() },
};

const state = createWatchedReads('page-status', pageStatusSources, (revision) => {
  try {
    getEventStore().emitOnly({ type: 'page_status.changed', timestamp: new Date().toISOString(), payload: { revision } });
  } catch (error) {
    console.warn('[page-status] change event not sent:', error instanceof Error ? error.message : error);
  }
});
setPageStatusWake(state.wake);

export const readPageStatus = state.read;
export const retainPageStatusWatch = state.retain;
