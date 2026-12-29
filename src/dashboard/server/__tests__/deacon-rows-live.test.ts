/**
 * PAN-7974 — a row that the Deacon raises or clears after it has opened an event store of its own
 * still reaches the dashboard. Two stores on purpose: the server's (in memory), which the internal
 * route writes and the projection folds, and the Deacon's, which initEventStore() opens in the test's home.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { composeFeed, type DomainEvent } from '@overdeck/contracts';

import { emitActivityEntryDurable, emitActivityEntryOnce, setActivityEventStoreProvider } from '../../../lib/activity-logger.js';
import { createDeaconEventClient } from '../../../lib/cloister/deacon-event-client.js';
import { openDatabase } from '../../../lib/database/driver.js';
import { createEventStore, initEventStore, stopEventStoreCompaction, type DbAdapter, type EventStore } from '../event-store.js';
import { internalEventsRouteLayer } from '../routes/internal-events.js';
import { createActivityFeedProjection, type ActivityFeedProjection } from '../services/activity-feed-projection.js';
import { EventStoreService } from '../services/domain-services.js';
import { createNeedsYouList, type NeedsYouInputName, type NeedsYouReader } from '../services/needs-you-list.js';
import type { WatchedSource } from '../services/watched-reads.js';

const TOKEN = 'test-token';
const DASHBOARD_URL = 'http://127.0.0.1:3011';
const activityOnly: NeedsYouReader = { feed: () => false, input: (name) => name === 'activity' };

let server: EventStore;
let projection: ActivityFeedProjection;
let list: ReturnType<typeof createNeedsYouList>;
let release: () => void;
let changed: ReturnType<typeof vi.fn>;
/** The paths the Deacon's client called. */
let called: string[];

/** The dashboard's side of the Deacon's client: the real internal route on the server's store. */
async function dashboard(input: URL, init: RequestInit): Promise<Response> {
  called.push(input.pathname);
  // The append-once route writes getEventStore(), which in this process is the Deacon's store.
  if (input.pathname === '/api/internal/events/append-once') return Response.json({ outcome: 'appended' });
  const eventStore = Layer.succeed(EventStoreService, {
    append: (event: Parameters<EventStore['append']>[0]) => Effect.sync(() => server.append(event)),
  } as unknown as EventStoreService['Type']);
  const request = HttpServerRequest.fromWeb(new Request(input, init));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(internalEventsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ).pipe(Effect.provide(eventStore)),
  ) as Effect.Effect<{ status: number; body: { body: Uint8Array } }, never, never>);
  return new Response(response.body.body, { status: response.status });
}

const client = createDeaconEventClient({ dashboardUrl: DASHBOARD_URL, token: TOKEN, fetchImpl: dashboard as unknown as typeof fetch });

/** As deacon-main.ts does it, and then the Linear sign-in wake, which opens the store. Never install the client again. */
beforeAll(async () => {
  vi.stubEnv('OVERDECK_INTERNAL_TOKEN', TOKEN);
  setActivityEventStoreProvider(() => client);
  await initEventStore();
});
afterAll(() => {
  stopEventStoreCompaction();
  setActivityEventStoreProvider(null);
  vi.unstubAllEnvs();
});

beforeEach(async () => {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL DEFAULT '{}'
  )`);
  server = createEventStore(db as unknown as DbAdapter, { resolveWorkspaceId: () => undefined, resolveIssueTitle: () => undefined });
  called = [];
  // The route needs a real setImmediate, so only these are faked.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  projection = await createActivityFeedProjection({ store: server, loadProjects: async () => ({ projects: {} }), resolveTitle: () => null });
  changed = vi.fn();
  const quiet: WatchedSource = { read: () => undefined };
  list = createNeedsYouList({
    sources: {
      ...Object.fromEntries(['waiting', 'issues', 'flywheel', 'diskAlert', 'harnessAutoUpdate', 'planHomeDrift', 'githubApp', 'planUsage']
        .map((name) => [name, quiet])) as Record<Exclude<NeedsYouInputName, 'activity'>, WatchedSource>,
      activity: { read: async () => [...composeFeed(await projection.rows(), { now: Date.now() }).needsYou] },
    },
    readFeeds: async () => ({ revision: 0, feeds: {}, ages: {}, unanswered: [] }),
    changed,
    titleOf: () => undefined,
    projects: () => ({ issue: () => undefined, conversation: () => undefined }),
  });
  server.subscribe((event) => {
    if ((event.type as DomainEvent['type']) === 'activity.feed_row') list.wake('activity');
  });
  release = list.retain();
});
afterEach(() => {
  release();
  projection.stop();
  vi.useRealTimers();
});

const ROW = 'feedback-undelivered:PAN-1';

/** What the Deacon does with a row, then long enough for a watching page to be told, but less than the 5 s check. */
async function emit(audience: 'feed' | 'diagnostic'): Promise<void> {
  const sent = emitActivityEntryDurable({
    id: ROW,
    source: 'cloister',
    level: audience === 'feed' ? 'error' : 'success',
    audience,
    needsYou: audience === 'feed',
    message: audience === 'feed' ? 'Feedback reached no agent' : 'Feedback was delivered',
  });
  await client.flushNow();
  await vi.advanceTimersByTimeAsync(1_000);
  await sent;
}

const listed = async (): Promise<string> => JSON.stringify((await list.read(activityOnly)).items);

describe('rows of the Deacon after it opened an event store', () => {
  it('a needs-you row that the Deacon raises after its start is listed at once, and leaves when it is cleared', async () => {
    await emit('feed');
    expect(called).toEqual(['/api/internal/events']);
    expect(await listed()).toContain('Feedback reached no agent');

    await emit('diagnostic');
    expect(called).toEqual(['/api/internal/events', '/api/internal/events']);
    expect((await list.read(activityOnly)).items).toEqual([]);
  });

  it('a watching page is told about both', async () => {
    // The first answer is what the page holds; only a change of it is news.
    await list.read(activityOnly);

    await emit('feed');
    expect(changed).toHaveBeenCalledTimes(1);
    await emit('diagnostic');
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('a row that is sent once goes to the server too', async () => {
    const outcome = await emitActivityEntryOnce({ id: ROW, source: 'cloister', level: 'warn', audience: 'feed', message: 'once' });

    expect(called).toEqual(['/api/internal/events/append-once']);
    expect(outcome).toBe('appended');
  });
});
