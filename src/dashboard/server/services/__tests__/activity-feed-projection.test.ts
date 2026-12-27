/** PAN-6732 WI-5 — the server feed projection over a real in-memory event store. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedRow } from '@overdeck/contracts';

import { openDatabase } from '../../../../lib/database/driver.js';
import type { ProjectsConfig } from '../../../../lib/projects.js';
import { createEventStore, type DbAdapter, type EventStore, type StoredEvent } from '../../event-store.js';
import {
  createActivityFeedProjection,
  FEED_PRUNE_INTERVAL_MS,
  type ActivityFeedProjection,
} from '../activity-feed-projection.js';

type SampleEvent = { type: string; timestamp: string; payload: unknown };
const sample = JSON.parse(readFileSync(
  fileURLToPath(new URL('../../../../../packages/contracts/src/__tests__/fixtures/activity-24h-sample.json', import.meta.url)),
  'utf8',
)) as SampleEvent[];
const NOW = Date.parse(sample[sample.length - 1]!.timestamp);
const HOUR = 60 * 60 * 1000;
const projects = { projects: { overdeck: { name: 'Overdeck', path: '/workspace', issue_prefix: 'PAN' } } } as unknown as ProjectsConfig;

const open: ActivityFeedProjection[] = [];

function makeStore(): EventStore {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, timestamp INTEGER NOT NULL, payload TEXT NOT NULL DEFAULT '{}'
  )`);
  return createEventStore(db as unknown as DbAdapter, { resolveWorkspaceId: () => undefined, resolveIssueTitle: () => undefined });
}
function append(store: EventStore, event: SampleEvent): void {
  store.append(event as Parameters<EventStore['append']>[0]);
}
async function start(store: EventStore, resolveTitle?: (id: string) => string | null): Promise<ActivityFeedProjection> {
  const projection = await createActivityFeedProjection({ store, loadProjects: async () => projects, resolveTitle: resolveTitle ?? (() => null) });
  open.push(projection);
  return projection;
}
function feedRowEvents(store: EventStore): Array<{ sequence: number; key: string; row: FeedRow | null }> {
  const seen: Array<{ sequence: number; key: string; row: FeedRow | null }> = [];
  store.subscribe((event: StoredEvent) => {
    if (event.type === 'activity.feed_row') seen.push({ sequence: event.sequence, ...(event.payload as { key: string; row: FeedRow | null }) });
  });
  return seen;
}
const iso = (ms: number): string => new Date(ms).toISOString();
const journal = (issueId: string, type: string, ms = NOW, data: object = {}): SampleEvent => ({
  type: 'pipeline.journal',
  timestamp: iso(ms),
  payload: { issueId, entry: { type, at: iso(ms), data } },
});

beforeEach(() => {
  // setImmediate stays real: the boot fold yields on it between reads.
  vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  for (const projection of open.splice(0)) projection.stop();
  vi.useRealTimers();
});

describe('activity feed projection', () => {
  it('boot fold equals incremental fold for the sample', async () => {
    const booted = makeStore();
    for (const event of sample) append(booted, event);
    const live = makeStore();
    const incremental = await start(live);
    for (const event of sample) append(live, event);

    const rows = await (await start(booted)).rows();
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.filter((row) => row.kind === 'issue').every((row) => row.projectKey === 'overdeck')).toBe(true);
    expect(await incremental.rows()).toEqual(rows);
  });

  it('a client that applies every feed_row holds the same rows as the server', async () => {
    const store = makeStore();
    const changes = feedRowEvents(store);
    const projection = await start(store);
    for (const event of sample) append(store, event);

    const held = new Map<string, FeedRow>();
    for (const { key, row } of changes) row ? held.set(key, row) : held.delete(key);
    const byKey = (a: FeedRow, b: FeedRow) => a.key.localeCompare(b.key);
    expect([...held.values()].sort(byKey)).toEqual((await projection.rows()).sort(byKey));
  });

  it('a new merge.completed emits one feed_row for that issue, in memory only', async () => {
    const store = makeStore();
    append(store, journal('PAN-1', 'review.requested', NOW - HOUR, { note: 'PR #12 opened' }));
    append(store, journal('PAN-2', 'review.requested', NOW - HOUR));
    const changes = feedRowEvents(store);
    await start(store);
    expect(changes).toEqual([]);

    append(store, journal('PAN-1', 'merge.completed'));

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      sequence: -1,
      key: 'issue:PAN-1',
      row: { stage: 'merged', summary: 'PR #12 merged.', projectKey: 'overdeck' },
    });
    expect(store.queryByType('activity.feed_row')).toEqual([]);
  });

  const question = { questionId: 'q1', question: 'Which one?', options: ['Yes', 'No'] };

  it('a question that was stuck before the change is gone after a start', async () => {
    const store = makeStore();
    append(store, journal('PAN-1', 'operator.decision-requested', NOW - 2 * HOUR, question));
    append(store, journal('PAN-1', 'verification.started', NOW - HOUR));

    const rows = await (await start(store)).rows();

    expect(rows).toMatchObject([{ key: 'issue:PAN-1', stage: 'in-review', needsYou: false }]);
  });

  it('a verification that ends a question sends the row', async () => {
    const store = makeStore();
    append(store, journal('PAN-1', 'review.requested', NOW - 2 * HOUR));
    append(store, journal('PAN-1', 'operator.decision-requested', NOW - HOUR, question));
    const changes = feedRowEvents(store);
    await start(store);

    append(store, journal('PAN-1', 'verification.started'));

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ key: 'issue:PAN-1', row: { stage: 'in-review', needsYou: false } });
  });

  it('folds more stored rows of one type than the query default returns', async () => {
    const store = makeStore();
    append(store, { type: 'activity.entry', timestamp: iso(NOW - HOUR), payload: { id: 'disk-alert:/', source: 'cloister', level: 'warn', message: 'Disk is low', audience: 'feed' } });
    for (let i = 0; i < 1200; i++) {
      append(store, { type: 'activity.entry', timestamp: iso(NOW - HOUR + i), payload: { id: `d${i}`, source: 'start-agent', level: 'info', message: 'start-agent.phase=spawn', audience: 'diagnostic' } });
    }
    expect((await (await start(store)).rows()).map((row) => row.key)).toEqual(['entry:disk-alert:/']);
  });

  it('applies an event that lands during the boot fold once, after the stored events', async () => {
    const store = makeStore();
    append(store, journal('PAN-1', 'planning.finalized', NOW - HOUR));
    const changes = feedRowEvents(store);
    const starting = start(store);
    append(store, journal('PAN-1', 'handoff.started'));
    const [row] = await (await starting).rows();

    expect(row).toMatchObject({ key: 'issue:PAN-1', stage: 'working' });
    expect(row).toHaveProperty('trail', [{ stage: 'planned', at: iso(NOW - HOUR) }, { stage: 'working', at: iso(NOW) }]);
    expect(changes.map((change) => change.key)).toEqual(['issue:PAN-1']);
  });

  it('emits a removal when a row clears and when it ages out', async () => {
    const store = makeStore();
    const changes = feedRowEvents(store);
    const projection = await start(store);
    const disk = (audience: string): SampleEvent => ({ type: 'activity.entry', timestamp: iso(Date.now()), payload: { id: 'disk-alert:/', source: 'cloister', level: 'warn', message: 'Disk is low', audience } });

    append(store, disk('feed'));
    append(store, disk('timeline'));
    expect(changes.map((change) => change.row === null)).toEqual([false, true]);

    append(store, journal('PAN-1', 'merge.completed'));
    changes.length = 0;
    await vi.advanceTimersByTimeAsync(24 * HOUR - FEED_PRUNE_INTERVAL_MS);
    expect(changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * FEED_PRUNE_INTERVAL_MS);
    expect(changes).toEqual([{ sequence: -1, key: 'issue:PAN-1', row: null }]);
    expect(await projection.rows()).toEqual([]);
  });

  it('resolves a title that loads after boot', async () => {
    const store = makeStore();
    append(store, journal('PAN-1', 'merge.completed'));
    let title: string | null = null;
    const projection = await start(store, () => title);
    expect(await projection.rows()).toMatchObject([{ title: null }]);
    title = 'Example issue';
    expect(await projection.rows()).toMatchObject([{ title: 'Example issue' }]);
  });

  it('stop ends the live fold and the prune timer', async () => {
    const store = makeStore();
    const changes = feedRowEvents(store);
    const projection = await start(store);
    append(store, journal('PAN-1', 'merge.completed'));
    projection.stop();
    append(store, journal('PAN-2', 'merge.completed'));
    await vi.advanceTimersByTimeAsync(25 * HOUR);
    expect(changes.map((change) => change.key)).toEqual(['issue:PAN-1']);
  });
});
