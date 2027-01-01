/**
 * Tests for GET /api/costs/stream (PAN-4544): a page of cost_events, never a
 * scan of events.jsonl. Runs the exported handler through a real temporary
 * overdeck.db.
 */
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Effect, Layer } from 'effect';
import { HttpServerResponse as HttpServerResponseModule } from 'effect/http';

import { httpHandler } from '../http-handler.js';
import { getCostsStreamHandler } from '../costs.js';
import { CostResolverLive, recentCostEventsQuery } from '../../../../lib/overdeck/cost.js';
import { closeOverdeckDatabase, Db, getOverdeckDatabase, makeDbLive } from '../../../../lib/overdeck/infra.js';
import { insertCostEvent } from '../../../../lib/overdeck/cost-sync.js';
import type { CostEvent } from '../../../../lib/costs/events.js';

type HttpServerResponse = HttpServerResponseModule.HttpServerResponse;

interface StreamRow { ts: string; issueId: string; agentId: string; model: string; provider: string; cost: number }
interface StreamBody {
  events: StreamRow[];
  byIssue: Record<string, Array<{ ts: string; model: string; provider: string; cost: number; tokens: number }>>;
  count: number;
}

const BASE = Date.parse('2026-12-01T00:00:00.000Z');
const at = (second: number): string => new Date(BASE + second * 1000).toISOString();

function costEvent(second: number, overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    ts: at(second),
    type: 'cost',
    sessionType: 'implementation',
    input: 100,
    output: 50,
    cacheRead: 20,
    cacheWrite: 10,
    cost: 1,
    provider: 'anthropic',
    model: 'claude-test',
    agentId: `agent-${second}`,
    issueId: 'PAN-4544',
    requestId: `req-${second}-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  };
}

describe('GET /api/costs/stream', () => {
  const originalHome = process.env.HOME;
  const originalOverdeckHome = process.env.OVERDECK_HOME;
  let tempHome: string;
  let dbPath: string;

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), 'pan-4544-costs-stream-'));
    process.env.HOME = tempHome;
    process.env.OVERDECK_HOME = join(tempHome, '.overdeck');
    mkdirSync(join(tempHome, '.overdeck', 'costs'), { recursive: true });
    dbPath = join(tempHome, '.overdeck', 'overdeck.db');
  });

  afterEach(() => {
    closeOverdeckDatabase();
    process.env.HOME = originalHome;
    if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalOverdeckHome;
    rmSync(tempHome, { recursive: true, force: true });
  });

  function seed(events: CostEvent[]): void {
    const db = getOverdeckDatabase(dbPath);
    for (const event of events) insertCostEvent(event, db);
    closeOverdeckDatabase();
  }

  async function get(since: string | null, limit: string | null): Promise<{ status: number; body: StreamBody }> {
    const layer = CostResolverLive.pipe(Layer.provide(makeDbLive(dbPath)));
    const response: HttpServerResponse = await Effect.runPromise(
      httpHandler(getCostsStreamHandler(since, limit).pipe(Effect.provide(layer))),
    );
    const raw = response.body as { body: Uint8Array };
    return { status: response.status, body: JSON.parse(new TextDecoder().decode(raw.body)) };
  }

  it('answers from the database while a multi-chunk log holds other events', async () => {
    const log = join(tempHome, '.overdeck', 'costs', 'events.jsonl');
    const lines = Array.from({ length: 400 }, (_, i) => JSON.stringify(costEvent(10_000 + i, { issueId: 'LOG-1' })));
    writeFileSync(log, `${lines.join('\n')}\n`);
    expect(statSync(log).size).toBeGreaterThan(64 * 1024);
    seed([costEvent(1), costEvent(2)]);

    const { status, body } = await get(null, '500');

    expect(status).toBe(200);
    expect(body.count).toBe(2);
    expect(Object.keys(body.byIssue)).toEqual(['PAN-4544']);
    expect(body.events.map((e) => e.ts)).toEqual([at(1), at(2)]);
    expect(body.byIssue['PAN-4544']![0]).toEqual({
      ts: at(1), model: 'claude-test', provider: 'anthropic', cost: 1, tokens: 180,
    });
  });

  it('pages oldest first after since and reaches every event', async () => {
    const seconds = [9, 2, 11, 4, 7, 1, 12, 3, 10, 5, 8, 6];
    seed(seconds.map((s) => costEvent(s)));

    const seen = new Set<string>();
    let since = at(0);
    for (let poll = 0; poll < seconds.length; poll++) {
      const { body } = await get(since, '5');
      const times = body.events.map((e) => e.ts);
      expect(times).toEqual([...times].sort());
      expect(times.every((ts) => ts >= since)).toBe(true);
      const before = seen.size;
      for (const ts of times) seen.add(ts);
      if (seen.size === before) break;
      since = times.at(-1)!;
    }

    expect([...seen].sort()).toEqual(seconds.map(at).sort());
  });

  it('returns the newest rows, oldest first, without since', async () => {
    seed([3, 1, 5, 2, 4].map((s) => costEvent(s)));

    const { body } = await get(null, '3');

    expect(body.events.map((e) => e.ts)).toEqual([at(3), at(4), at(5)]);
    expect(body.byIssue['PAN-4544']!.map((e) => e.ts)).toEqual([at(3), at(4), at(5)]);
    expect(body.count).toBe(3);
  });

  it('bounds limit', async () => {
    seed(Array.from({ length: 1001 }, (_, i) => costEvent(i)));

    for (const limit of ['0', '-1', 'abc', null]) {
      const { body } = await get(null, limit);
      expect(body.count, `limit=${limit}`).toBe(50);
    }
    const { body } = await get(null, '5000');
    expect(body.count).toBe(1000);
    expect(body.events).toHaveLength(50);
    expect(body.byIssue['PAN-4544']).toHaveLength(1000);
  });

  it('refuses a since that is not a time', async () => {
    const { status, body } = await get('yesterday-ish', null);

    expect(status).toBe(400);
    expect(body).toEqual({ error: 'since must be an ISO time' });
  });

  it('leaves memory-extraction rows out and files rows without an issue under UNKNOWN', async () => {
    seed([
      costEvent(1, { issueId: undefined as unknown as string, provider: undefined as unknown as string, model: undefined as unknown as string }),
      costEvent(2, { sessionType: 'memory-extraction', source: 'memory-extraction', cost: 0 }),
    ]);

    for (const since of [null, at(0)]) {
      const { body } = await get(since, null);
      expect(body.count).toBe(1);
      expect(Object.keys(body.byIssue)).toEqual(['UNKNOWN']);
      expect(body.events[0]).toMatchObject({ issueId: 'UNKNOWN', provider: 'unknown', model: 'unknown' });
    }
  });

  it('both orders walk cost_ts_idx without a sort', async () => {
    seed([costEvent(1)]);
    const q = await Effect.runPromise(
      Effect.scoped(Db.use((db) => Effect.succeed(db.q)).pipe(Effect.provide(makeDbLive(dbPath)))),
    );

    for (const since of [undefined, new Date(BASE)]) {
      const query = recentCostEventsQuery(q, 50, since).toSQL();
      const plan = getOverdeckDatabase(dbPath)
        .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
        .all(...(query.params as Array<string | number>)) as Array<{ detail: string }>;
      const details = plan.map((row) => row.detail).join('\n');
      expect(details).toContain('cost_ts_idx');
      expect(details).not.toContain('TEMP B-TREE');
    }
  });
});
