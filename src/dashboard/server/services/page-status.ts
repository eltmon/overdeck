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
 *
 * Whether Overdeck speaks goes to the page as a value, because two reads for each
 * announcement were most of what a speaking tab sent (PAN-7355). Only the sound
 * daemon knows it, so the server asks it every second while it speaks, and for
 * `TTS_BURST_MS` after an announcement.
 */
import { Effect } from 'effect';
import type { DiskAlertSnapshot, NetworkStatus } from '@overdeck/contracts';
import { getEventStore } from '../event-store.js';
import type { TtsControlState } from '../routes/tts.js';
import { notePageOpen } from './page-open.js';
import { ANNOUNCED_ROUTES, announcedSources } from './page-status-announced.js';
import { setPageStatusWake, setServedPageAnswer } from './page-status-wake.js';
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
  homeView: '/api/home-view',
  waitingStart: '/api/waiting-start',
  ...ANNOUNCED_ROUTES,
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

/** The daemon's queue and video memory move with each announcement. Only the open sound menu shows them. `speaking` is sent as a value. */
export function ttsControlChangeKey({ speaking: _, daemon, ...rest }: { speaking?: unknown; daemon: { gpuMemoryUsedMb?: unknown; queueDepth?: unknown } }): unknown {
  const { gpuMemoryUsedMb: _memory, queueDepth: _queue, ...shown } = daemon;
  return { ...rest, daemon: shown };
}

/** The page says that a read is late when it is 5 minutes late, so a smaller move of the next one is no news (PAN-7683). */
const NEXT_READ_STEP_MS = 5 * 60_000;

/** These move with every read of GitHub. The page shows none of them but the numbers of the start and of an hour, and those are news when it is over, or when a look was missing for more than a minute. */
export function networkChangeKey({ outages, gitHub, gitHubStart, gitHubHour, ...rest }: NetworkStatus): unknown {
  return { ...rest, gitHubHour: gitHubHour && { startedAt: gitHubHour.startedAt, isOver: gitHubHour.endedAt !== null, isLate: gitHubHour.longestGapMs > 60_000 }, gitHubStart: gitHubStart && { startedAt: gitHubStart.startedAt, isOver: gitHubStart.endedAt !== null }, outages: outages.map(({ host, since }) => ({ host, since })), gitHub: gitHub && { lastPulseAt: gitHub.lastPulseAt, nextPulse: gitHub.nextPulseAt && Math.ceil(gitHub.nextPulseAt / NEXT_READ_STEP_MS), failure: gitHub.failure } };
}

/** After an announcement, or a change of the sound control, the daemon is asked every second for this long. */
export const TTS_BURST_MS = 10_000;
const TTS_ACTIVE_MS = 1_000;
let ttsBurstUntil = 0;

const ttsControlAgainMs = ({ speaking, daemon }: TtsControlState): number | null =>
  (speaking || (daemon.queueDepth ?? 0) > 0 || Date.now() < ttsBurstUntil ? TTS_ACTIVE_MS : null);

/** The last answer of the daemon. Null: not known, for example because no page watches. */
let speaking: boolean | null = null;

async function readTtsControl(): Promise<TtsControlState> {
  const control = await (await import('../routes/tts.js')).getTtsControlState();
  if (control.speaking !== speaking) {
    speaking = control.speaking;
    for (const listener of listeners) listener({ revision: state.revision(), changed: [], speaking });
  }
  return control;
}

/** The routes are imported on first use: they import services that import this module's callers. */
export const pageStatusSources: Record<PageStatusName, WatchedSource> = {
  diskAlert: { everyMs: 10_000, changeKey: diskAlertChangeKey, read: async () => (await import('./disk-alert-service.js')).getDiskAlertSnapshot() },
  ttsControl: { everyMs: 10_000, changeKey: ttsControlChangeKey, againMs: ttsControlAgainMs, read: readTtsControl },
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
  homeView: { everyMs: 5_000, read: async () => (await import('../../../lib/overdeck/home-view.js')).readHomeViewState() },
  waitingStart: { everyMs: 5_000, read: async () => (await import('../../../lib/overdeck/waiting-start.js')).readWaitingStart() },
  workspaceRegistry: { everyMs: 60_000, large: true, read: async () => (await import('../routes/workspace-registry.js')).workspaceRegistryList() },
  ...announcedSources,
};

/**
 * The answers that a page start asks for in one read (PAN-7440). Without the large ones and what is only
 * announced, which includes the Docker listing of `workspaceStacks`, nothing slow holds up the small ones.
 */
export const SMALL_PAGE_STATUS_NAMES: readonly PageStatusName[] = PAGE_STATUS_NAMES.filter((name) => !(name in ANNOUNCED_ROUTES) && !pageStatusSources[name].large);

/** What can change a row of the workspace list: a workspace, or the state its badge shows (branch, PR, agent). */
const WORKSPACE_LIST_EVENTS: ReadonlySet<string> = new Set([
  'issue_state.changed', 'workspace.created', 'workspace.wipe_started', 'workspace.destroyed', 'workspace.deleted', 'workspace.aborted',
]);

/** One message of `pan.subscribePageStatus`. */
export interface PageStatusChange {
  revision: number;
  /** The answers that changed. Absent: read all of them. */
  changed?: readonly PageStatusName[];
  /** Whether Overdeck speaks now. Absent: as before. */
  speaking?: boolean;
}

const listeners = new Set<(change: PageStatusChange) => void>();
const state = createWatchedReads('page-status', pageStatusSources, (revision, changed) => {
  for (const listener of listeners) listener(changed ? { revision, changed } : { revision });
});
setPageStatusWake((name) => {
  if (name === 'ttsControl') ttsBurstUntil = Date.now() + TTS_BURST_MS;
  state.wake(name);
});
setServedPageAnswer(state.served);
let hearsEvents = false;

/** Check the answers until the returned release is called. `listener` gets the current revision, then each change. */
export function subscribePageStatus(listener: (change: PageStatusChange) => void): () => void {
  if (!hearsEvents) {
    hearsEvents = true;
    // Kept for good: a change while no page is visible must be read when one is again.
    getEventStore().subscribe((event) => {
      if (WORKSPACE_LIST_EVENTS.has(event.type)) state.touch('workspaceRegistry');
      if (event.type === 'system.health_severity_changed') state.wake('systemHealth');
    });
  }
  listeners.add(listener);
  const release = state.retain();
  listener({ revision: state.revision(), ...(speaking === null ? {} : { speaking }) });
  // The read that found it may have come before anyone watched, and then nothing asks for the end.
  if (speaking) state.wake('ttsControl');
  const closePage = notePageOpen();
  return () => {
    closePage();
    listeners.delete(listener);
    release();
    if (listeners.size === 0) speaking = null;
  };
}

export const readPageStatus = state.read;
