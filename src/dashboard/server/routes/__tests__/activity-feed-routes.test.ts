/** PAN-6732 WI-5 — the feed, the issue timeline and the filters of GET /api/activity. */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActivityFeedResponse, FeedRow, IssueActivityResponse } from '@overdeck/contracts';

const mocks = vi.hoisted(() => ({ rows: [] as unknown[], routeReaderError: null as Error | null }));
vi.mock('../../services/activity-feed-projection.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/activity-feed-projection.js')>()),
  activityFeedRows: async () => mocks.rows,
}));

vi.mock('../../../../lib/cloister/review-route-records.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/cloister/review-route-records.js')>();
  return {
    ...actual,
    listReviewRoutes: (issueId: string) => {
      if (mocks.routeReaderError) throw mocks.routeReaderError;
      return actual.listReviewRoutes(issueId);
    },
  };
});

import { openDatabase } from '../../../../lib/database/driver.js';
import { INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { createEventStore, type DbAdapter, type EventStore } from '../../event-store.js';
import { ReadModelService } from '../../read-model.js';
import { EventStoreService } from '../../services/domain-services.js';
import metricsRouteLayer from '../metrics.js';

const NOW = Date.now();
const iso = (minutesAgo: number): string => new Date(NOW - minutesAgo * 60_000).toISOString();
let store: EventStore;

function append(type: string, minutesAgo: number, payload: object): void {
  store.append({ type, timestamp: iso(minutesAgo), payload } as unknown as Parameters<EventStore['append']>[0]);
}
const activity = (id: string, minutesAgo: number, payload: object): void =>
  append('activity.entry', minutesAgo, { id, source: 'dashboard', level: 'info', message: id, ...payload });

async function get<T>(path: string): Promise<{ status: number; body: T }> {
  const eventStore = Layer.succeed(EventStoreService, {
    queryByType: (type: string, limit?: number) => Effect.sync(() => store.queryByType(type, limit)),
    queryByTypeSince: (...args: Parameters<EventStore['queryByTypeSince']>) => Effect.sync(() => store.queryByTypeSince(...args)),
  } as unknown as EventStoreService['Type']);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { headers: { [INTERNAL_TOKEN_HEADER]: 'test-token' } }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(metricsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ).pipe(Effect.provide(Layer.mergeAll(Layer.succeed(ReadModelService, {} as ReadModelService['Type']), eventStore))),
  ) as Effect.Effect<{ status: number; body: { body: Uint8Array } }, never, never>);
  return { status: response.status, body: JSON.parse(new TextDecoder().decode(response.body.body)) as T };
}
const ids = async (path: string): Promise<string[]> => (await get<Array<{ id: string }>>(path)).body.map((row) => row.id);

beforeEach(() => {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL DEFAULT '{}'
  )`);
  store = createEventStore(db as unknown as DbAdapter, { resolveWorkspaceId: () => undefined, resolveIssueTitle: () => undefined });
  mocks.rows = [];
});

describe('GET /api/activity/feed', () => {
  const issue = (key: string, projectKey: string | null) => ({ kind: 'issue', key, projectKey }) as unknown as FeedRow;

  it('project filter keeps that project\'s issues and drops system rows', async () => {
    mocks.rows = [issue('issue:PAN-1', 'overdeck'), issue('issue:MIN-1', 'myn'), issue('issue:X-1', null), { kind: 'entry', key: 'entry:disk-alert:/' }];
    const keys = async (path: string) => (await get<ActivityFeedResponse>(path)).body.rows.map((row) => row.key);

    expect(await keys('/api/activity/feed?project=overdeck')).toEqual(['issue:PAN-1']);
    expect(await keys('/api/activity/feed?project=unknown')).toEqual([]);
    expect(await keys('/api/activity/feed')).toEqual(['issue:PAN-1', 'issue:MIN-1', 'issue:X-1', 'entry:disk-alert:/']);
  });
});

describe('GET /api/issues/:id/activity', () => {
  it('issue timeline returns journal and timeline rows older than the 50-row cache', async () => {
    const days = 24 * 60;
    append('planning.started', 5 * days, { issueId: 'PAN-1' });
    append('pipeline.journal', 3 * days, { issueId: 'PAN-1', entry: { type: 'merge.completed', at: iso(3 * days), data: { prNumber: 12 } } });
    activity('old-timeline', 3 * days - 1, { issueId: 'PAN-1', message: 'PAN-1 removed its stack', audience: 'timeline' });
    activity('old-diagnostic', 3 * days - 2, { issueId: 'PAN-1', audience: 'diagnostic' });
    append('pipeline.journal', 60, { issueId: 'PAN-2', entry: { type: 'merge.completed', at: iso(60), data: {} } });
    for (let i = 0; i < 1100; i++) activity(`noise-${i}`, 30, { issueId: 'PAN-2', audience: 'timeline' });

    const { status, body } = await get<IssueActivityResponse>('/api/issues/pan-1/activity');

    expect(status).toBe(200);
    expect(body.issueId).toBe('PAN-1');
    expect(body.trail.map((step) => step.stage)).toEqual(['planning', 'merged']);
    expect(body.items.map((item) => item.text)).toEqual(['Removed its stack.', 'PR #12 merged.', 'Planning started.']);
  });

  describe('review routes (PAN-7867)', () => {
    const DAY = 24 * 60;
    const at = (minutesAgo: number): number => NOW - minutesAgo * 60_000;

    beforeEach(() => {
      mocks.routeReaderError = null;
      const db = getOverdeckDatabase();
      db.exec('DELETE FROM review_route_outcomes; DELETE FROM review_route_decisions;');
      const { lastInsertRowid } = db.prepare(`INSERT INTO review_route_decisions (issue_id, run_id, commit_ref, mode, rule, policy_version, chosen_roles, skipped_roles, plan_items, workspace_path, decided_at)
        VALUES ('PAN-1', 'run', ?, 'quick', 'global-config', 1, '["combined"]', '[]', '["item-a"]', '/gone', ?)`).run('1a2b3c4d'.repeat(5), at(10 * DAY));
      db.prepare("INSERT INTO review_route_outcomes (decision_id, verdict, reviewer_done_at, verdict_at, reports) VALUES (?, 'CHANGES_REQUESTED', ?, ?, '[]')")
        .run(Number(lastInsertRowid), at(10 * DAY - 12), at(10 * DAY - 30));
    });

    it('shows a review of 10 days ago although the event store has nothing of the issue', async () => {
      const { body } = await get<IssueActivityResponse>('/api/issues/PAN-1/activity');
      expect(body.trail).toEqual([]);
      expect(body.items).toEqual([
        { id: expect.stringMatching(/^review-route:\d+:outcome$/), at: iso(10 * DAY - 30), kind: 'activity', stage: null, level: 'info', source: 'review', details: null, link: null,
          text: 'Quick review: changes requested after 12 min. Cost: not known (no usage recorded for the reviewers).' },
        { id: expect.stringMatching(/^review-route:\d+$/), at: iso(10 * DAY), kind: 'activity', stage: null, level: 'info', source: 'review', details: null, link: null,
          text: 'Review route: quick, one reviewer for correctness, security, performance and requirements, at 1a2b3c4d. Why: config.yaml sets roles.review.mode. Skipped: the four separate reviewers and the synthesis. Policy 1. Plan items: item-a.' },
      ]);
    });

    it('puts them among the other lines, newest first', async () => {
      append('planning.started', 11 * DAY, { issueId: 'PAN-1' });
      append('pipeline.journal', 60, { issueId: 'PAN-1', entry: { type: 'merge.completed', at: iso(60), data: { prNumber: 12 } } });
      const { body } = await get<IssueActivityResponse>('/api/issues/PAN-1/activity');
      expect(body.items.map((item) => item.text.slice(0, 12))).toEqual(['PR #12 merge', 'Quick review', 'Review route', 'Planning sta']);
    });

    it('answers with the other lines when the records cannot be read', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mocks.routeReaderError = new Error('SQLITE_BUSY');
      append('planning.started', 5, { issueId: 'PAN-1' });
      const { status, body } = await get<IssueActivityResponse>('/api/issues/PAN-1/activity');
      expect(status).toBe(200);
      expect(body.items.map((item) => item.text)).toEqual(['Planning started.']);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it('refuses a value that is not an issue id', async () => {
    expect((await get('/api/issues/not%20an%20issue/activity')).status).toBe(400);
  });
});

describe('GET /api/activity', () => {
  it('keeps the default response: the newest 100 rows of every audience', async () => {
    for (let i = 0; i < 120; i++) activity(`a${i}`, 120 - i, { audience: i % 2 ? 'feed' : 'diagnostic' });
    const rows = await ids('/api/activity');
    expect(rows).toHaveLength(100);
    expect(rows[0]).toBe('a119');
  });

  it('filters by audience, issue and text, past the newest rows', async () => {
    activity('wanted', 600, { issueId: 'PAN-1', source: 'ship', message: 'Merge completed', audience: 'timeline' });
    activity('changed', 590, { issueId: 'PAN-1', message: 'Start failed', audience: 'feed' });
    activity('changed', 580, { issueId: 'PAN-1', message: 'Started', audience: 'timeline' });
    for (let i = 0; i < 400; i++) activity(`noise-${i}`, 10, { audience: 'diagnostic' });

    expect(await ids('/api/activity?audience=timeline')).toEqual(['changed', 'wanted']);
    // A row is filtered by its newest transition, so a recovered failure is not a feed row.
    expect(await ids('/api/activity?audience=feed')).toEqual([]);
    expect(await ids('/api/activity?issueId=pan-1')).toEqual(['changed', 'wanted']);
    expect(await ids('/api/activity?issueId=PAN-1&q=MERGE')).toEqual(['wanted']);
    expect(await ids('/api/activity?q=ship')).toEqual(['wanted']);
    expect(await ids('/api/activity?audience=diagnostic&limit=2')).toEqual(['noise-399', 'noise-398']);
  });

  it('takes several audiences in one read, and reads no further back than it needs (PAN-6848)', async () => {
    // One row in four is news, about the share in a real store.
    for (let i = 0; i < 4000; i++) activity(`a${i}`, 5000 - i, { audience: i % 4 ? 'diagnostic' : i % 8 ? 'timeline' : 'feed' });
    const read = vi.spyOn(store, 'queryByType');

    const rows = await ids('/api/activity?audience=feed,timeline');
    expect(rows).toHaveLength(100);
    expect(rows.slice(0, 3)).toEqual(['a3996', 'a3992', 'a3988']);
    expect(read.mock.calls.map(([, limit]) => limit)).toEqual([300, 1200]);

    // A rare match still searches everything the store keeps.
    activity('wanted', 6000, { message: 'needle' });
    for (let i = 0; i < 1500; i++) activity(`late-${i}`, 1, { audience: 'diagnostic' });
    expect(await ids('/api/activity?q=needle')).toEqual(['wanted']);
  });

  it('caps limit at 1000 and refuses bad values', async () => {
    for (let i = 0; i < 1010; i++) activity(`a${i}`, 10, {});
    expect(await ids('/api/activity?limit=5000')).toHaveLength(1000);
    for (const query of ['audience=loud', 'audience=feed,loud', 'issueId=1%20OR%201', 'limit=0', 'limit=-1', 'limit=ten', `q=${'x'.repeat(201)}`]) {
      expect((await get(`/api/activity?${query}`)).status, query).toBe(400);
    }
  });
});
