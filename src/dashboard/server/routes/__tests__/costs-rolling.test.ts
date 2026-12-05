/**
 * Tests for GET /api/costs/rolling (PAN-6098) — backs the Pipeline page Spend tile.
 *
 * Runs the exported handler through a real temporary overdeck.db, never a copy
 * of its logic.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { Effect, Layer } from 'effect';
import { HttpServerResponse as HttpServerResponseModule } from 'effect/unstable/http';

import { httpHandler } from '../http-handler.js';
import { getCostsRollingHandler } from '../costs.js';
import { CostResolverLive } from '../../../../lib/overdeck/cost.js';
import { closeOverdeckDatabase, getOverdeckDatabase, makeDbLive } from '../../../../lib/overdeck/infra.js';
import { insertCostEvent } from '../../../../lib/overdeck/cost-sync.js';
import type { CostEvent } from '../../../../lib/costs/events.js';

type HttpServerResponse = HttpServerResponseModule.HttpServerResponse;

async function runRoute(
  effect: Effect.Effect<HttpServerResponse, unknown, never>,
): Promise<{ status: number; body: unknown }> {
  const response = await Effect.runPromise(httpHandler(effect));
  const rawBody = response.body as { body: Uint8Array } | null;
  const text = rawBody?.body ? new TextDecoder().decode(rawBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

function costEvent(overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    ts: new Date().toISOString(),
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 1,
    provider: 'anthropic',
    model: 'claude-test',
    agentId: 'agent-pan-6098',
    issueId: 'PAN-6098',
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  };
}

describe('GET /api/costs/rolling', () => {
  let tempHome: string | undefined;

  afterEach(() => {
    closeOverdeckDatabase();
    if (tempHome) rmSync(tempHome, { recursive: true, force: true });
    tempHome = undefined;
  });

  function runHandler(windowParam: string | null) {
    tempHome = mkdtempSync(join(tmpdir(), 'pan-6098-costs-rolling-'));
    const dbPath = join(tempHome, 'overdeck.db');
    return (seed: (db: ReturnType<typeof getOverdeckDatabase>) => void) => {
      const db = getOverdeckDatabase(dbPath);
      seed(db);
      closeOverdeckDatabase();

      const dbLayer = makeDbLive(dbPath);
      const layer = CostResolverLive.pipe(Layer.provide(dbLayer));

      return runRoute(
        getCostsRollingHandler(windowParam).pipe(Effect.provide(layer)),
      );
    };
  }

  it('sums rows from the last 24 hours and excludes older rows', async () => {
    const now = Date.now();
    const { status, body } = await runHandler('day')((db) => {
      insertCostEvent(costEvent({ ts: new Date(now - 1 * 3600_000).toISOString(), cost: 1 }), db);
      insertCostEvent(costEvent({ ts: new Date(now - (23 * 3600_000 + 59 * 60_000)).toISOString(), cost: 2 }), db);
      insertCostEvent(costEvent({ ts: new Date(now - 25 * 3600_000).toISOString(), cost: 4 }), db);
    });

    expect(status).toBe(200);
    const result = body as { totalCost: number; entryCount: number; window: string };
    expect(result.totalCost).toBe(3);
    expect(result.entryCount).toBe(2);
    expect(result.window).toBe('day');
  });

  it('defaults to the day window when window is absent', async () => {
    const { status, body } = await runHandler(null)(() => {});

    expect(status).toBe(200);
    expect((body as { window: string }).window).toBe('day');
  });

  it("includes rows without an issue id", async () => {
    const now = Date.now();
    const { status, body } = await runHandler('day')((db) => {
      insertCostEvent(costEvent({ ts: new Date(now - 3600_000).toISOString(), cost: 5, issueId: undefined as unknown as string }), db);
    });

    expect(status).toBe(200);
    expect((body as { totalCost: number }).totalCost).toBe(5);
  });

  it('rejects an unknown window with 400', async () => {
    const { status, body } = await runHandler('year')(() => {});

    expect(status).toBe(400);
    expect(body).toEqual({ error: 'window must be day, week or month' });
  });
});
