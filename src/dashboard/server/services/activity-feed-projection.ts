/**
 * Activity feed projection (PAN-6732 D-4).
 *
 * Folds the stored events (7 days) into feed rows, keeps the current ones in memory, and broadcasts each
 * changed row as an emit-only `activity.feed_row`. Nothing here is stored: a restart folds again.
 * `pipeline.journal` is server-only, so the client cannot do this fold itself.
 *
 * Events are applied by sequence, the order the live path sees. Titles resolve when a row is read,
 * because the issue cache loads after boot. The projects config is read asynchronously and held, so
 * folding an event never touches a file.
 */
import { Effect } from 'effect';
import {
  ACTIVITY_FEED_EVENT_TYPES,
  ACTIVITY_FEED_RETENTION_MS,
  createActivityFeedFold,
  type DomainEvent,
  type FeedRow,
} from '@overdeck/contracts';

import { loadProjectsConfig, resolveProjectFromIssueSync, type ProjectsConfig } from '../../../lib/projects.js';
import { subscribeProjectsConfigInvalidation } from '../../../lib/projects-cache-events.js';
import { initEventStore, type EventStore, type StoredEvent } from '../event-store.js';
import { cachedIssueTitle } from './cached-issue-title.js';

export const FEED_PRUNE_INTERVAL_MS = 5 * 60 * 1000;
/** SQLite reads a negative LIMIT as "no limit"; `queryByTypeSince` defaults to 1000 rows. */
export const ALL_ROWS = -1;

const FEED_TYPES: ReadonlySet<string> = new Set(ACTIVITY_FEED_EVENT_TYPES);

/** Lets requests run between two synchronous SQLite reads. */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export interface ActivityFeedProjection {
  /** Current rows, newest first. */
  rows(): Promise<FeedRow[]>;
  stop(): void;
}

export interface ActivityFeedProjectionDeps {
  readonly store: Pick<EventStore, 'queryByTypeSince' | 'subscribe' | 'emitOnly'>;
  readonly loadProjects?: () => Promise<ProjectsConfig>;
  readonly resolveTitle?: (issueId: string) => string | null | undefined;
}

/** Fold the stored window, then follow live events. Resolves once the window is folded. */
export async function createActivityFeedProjection(deps: ActivityFeedProjectionDeps): Promise<ActivityFeedProjection> {
  const { store } = deps;
  const loadProjects = deps.loadProjects ?? (() => Effect.runPromise(loadProjectsConfig()));
  let projects: ProjectsConfig = { projects: {} };
  const refreshProjects = async (): Promise<void> => {
    try {
      projects = await loadProjects();
    } catch (err) {
      console.warn('[activity-feed] projects config not loaded:', err instanceof Error ? err.message : err);
    }
  };

  const fold = createActivityFeedFold({
    resolveTitle: deps.resolveTitle ?? cachedIssueTitle,
    resolveProject: (issueId) => resolveProjectFromIssueSync(issueId, [], projects)?.projectKey,
  });

  const emitRow = (key: string, row: FeedRow | null): void => {
    store.emitOnly({
      type: 'activity.feed_row',
      timestamp: new Date().toISOString(),
      payload: { key, row },
    } as Omit<DomainEvent, 'sequence'>);
  };
  const applyLive = (event: StoredEvent): void => {
    // Subscribers run inside the append that published the event, so a throw here would fail it.
    try {
      const key = fold.apply(event);
      if (key) emitRow(key, fold.row(key));
    } catch (err) {
      console.error(`[activity-feed] could not fold ${event.type}:`, err);
    }
  };

  // Subscribed before the first read: an event that lands during the fold waits its turn. A later
  // read may return it too, so the stored copy is skipped below and it is applied once.
  let queued: StoredEvent[] | null = [];
  const unsubscribe = store.subscribe((event) => {
    if (!FEED_TYPES.has(event.type)) return;
    if (queued) queued.push(event);
    else applyLive(event);
  });

  try {
    await refreshProjects();
    const since = Date.now() - ACTIVITY_FEED_RETENTION_MS;
    const stored: StoredEvent[] = [];
    for (const type of ACTIVITY_FEED_EVENT_TYPES) {
      for (const event of store.queryByTypeSince(type, since, { limit: ALL_ROWS })) stored.push(event);
      await yieldToEventLoop();
    }
    const waiting = queued;
    queued = null;
    const waitingSequences = new Set(waiting.map((event) => event.sequence));
    stored.sort((a, b) => a.sequence - b.sequence);
    for (const event of stored) if (!waitingSequences.has(event.sequence)) fold.apply(event);
    fold.prune(Date.now());
    for (const event of waiting) applyLive(event);
  } catch (err) {
    unsubscribe();
    throw err;
  }

  const pruneTimer = setInterval(() => {
    for (const key of fold.prune(Date.now())) emitRow(key, null);
    void refreshProjects();
  }, FEED_PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();
  const unsubscribeProjects = subscribeProjectsConfigInvalidation(() => void refreshProjects());

  return {
    async rows() {
      await refreshProjects();
      return fold.rows();
    },
    stop() {
      clearInterval(pruneTimer);
      unsubscribeProjects();
      unsubscribe();
    },
  };
}

let running: Promise<ActivityFeedProjection> | null = null;

/** Start the process-wide projection; later calls share it. A failed start is retried on the next call. */
export function startActivityFeedProjection(): Promise<ActivityFeedProjection> {
  running ??= initEventStore()
    .then((store) => createActivityFeedProjection({ store }))
    .catch((err) => {
      running = null;
      throw err;
    });
  return running;
}

export function stopActivityFeedProjection(): void {
  const stopping = running;
  running = null;
  void stopping?.then((projection) => projection.stop(), () => {});
}

/** The feed rows, newest first; waits for the boot fold. */
export async function activityFeedRows(): Promise<FeedRow[]> {
  return (await startActivityFeedProjection()).rows();
}
