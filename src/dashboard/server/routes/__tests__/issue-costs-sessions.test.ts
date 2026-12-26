/**
 * PAN-7320 WI-1: `GET /api/issues/:id/costs` lists the issue's sessions from the
 * ledger. The fault was between the library and the route, so this drives the
 * real route layer over a real ledger.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

vi.mock('../../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [] }),
}));

// The route asks the terminal backend for running agents; this test has none.
vi.mock('../../services/running-agents-cache.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/running-agents-cache.js')>();
  return { ...actual, getCachedRunningAgents: async () => [] };
});

vi.mock('../../services/issue-daily-limit.js', () => ({
  resolveIssueDailyLimit: async () => null,
}));

import { issuesRouteLayer } from '../issues.js';
import { EventStoreService } from '../../services/domain-services.js';
import { insertCostEvent } from '../../../../lib/overdeck/cost-sync.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import type { CostEvent } from '../../../../lib/costs/events.js';

const eventStoreLayer = Layer.succeed(EventStoreService, {
  append: () => Effect.succeed(0),
  appendAsync: () => Effect.succeed(0),
  readFrom: () => Effect.succeed([]),
  queryByType: () => Effect.succeed([]),
  getLatestSequence: Effect.succeed(0),
  streamEvents: Stream.empty,
} as never);

interface CostsBody {
  totalCost: number;
  sessions: Array<{ sessionId: string; agentId: string | null; cost: number; tokenCount: number }>;
}

async function getCosts(issueId: string): Promise<{ status: number; body: CostsBody }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/issues/${issueId}/costs`));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(issuesRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)
      ).pipe(Effect.provide(eventStoreLayer)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

const WORK_FIRST = '0f4c1a52-1d7e-4a52-9a1c-6f2b7d9e0a11';
const WORK_SECOND = '7b9d2c30-5e6f-4b0a-8c3d-2a1f9e8d7c22';
const PLANNING = 'c3a1e8f4-9b2d-4e7a-a5c6-1d8f3b4a6e33';
const EXTRACTION = 'e5d7b9a1-3c4f-4a8b-9e2d-7f6c5b4a3d44';

function costEvent(overrides: Partial<CostEvent>): CostEvent {
  return {
    ts: '2026-12-01T12:00:00.000Z',
    type: 'cost',
    agentId: 'agent-pan-1',
    issueId: 'PAN-1',
    sessionType: 'work',
    input: 100,
    output: 50,
    cacheRead: 20,
    cacheWrite: 10,
    cost: 0.25,
    provider: 'anthropic',
    model: 'claude-test',
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  };
}

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-7320-issue-costs-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalOverdeckHome;
  rmSync(testHome, { recursive: true, force: true });
});

describe('GET /api/issues/:id/costs sessions (PAN-7320)', () => {
  it('returns one row per session with its agent, summed cost and tokens', async () => {
    insertCostEvent(costEvent({ sessionId: WORK_FIRST, cost: 1 }));
    insertCostEvent(costEvent({ sessionId: WORK_FIRST, cost: 0.5 }));
    insertCostEvent(costEvent({ sessionId: WORK_SECOND, cost: 0.25 }));
    insertCostEvent(costEvent({ sessionId: PLANNING, agentId: 'planning-pan-1', sessionType: 'planning', cost: 0.75 }));

    const { status, body } = await getCosts('PAN-1');

    expect(status).toBe(200);
    expect(body.sessions).toEqual([
      { sessionId: WORK_FIRST, agentId: 'agent-pan-1', cost: 1.5, tokenCount: 360 },
      { sessionId: PLANNING, agentId: 'planning-pan-1', cost: 0.75, tokenCount: 180 },
      { sessionId: WORK_SECOND, agentId: 'agent-pan-1', cost: 0.25, tokenCount: 180 },
    ]);
  });

  it('lists no memory-extraction or sessionless row, and keeps their cost in the total', async () => {
    insertCostEvent(costEvent({ sessionId: WORK_FIRST, cost: 1 }));
    insertCostEvent(costEvent({ sessionId: EXTRACTION, agentId: EXTRACTION, cost: 0.5 }));
    insertCostEvent(costEvent({ cost: 0.25 }));

    const { body } = await getCosts('PAN-1');

    expect(body.sessions.map((row) => row.sessionId)).toEqual([WORK_FIRST]);
    expect(body.totalCost).toBe(1.75);
  });

  it('returns no sessions for an issue without ledger events', async () => {
    const { status, body } = await getCosts('PAN-1');

    expect(status).toBe(200);
    expect(body.sessions).toEqual([]);
  });
});
