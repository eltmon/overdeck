/**
 * PAN-6439 FR-13 — GET /api/activity/detailed serves the read model's
 * in-memory detailed activity (activity.detailed is emitOnly now), oldest-first
 * with the same fields as the persisted-row response it replaces.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it, vi } from 'vitest';

import metricsRouteLayer, { detailedActivityResponse } from '../metrics.js';
import { ReadModelService } from '../../read-model.js';
import { EventStoreService } from '../../services/domain-services.js';
import { INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';

const newestFirst = [
  { id: 'b', timestamp: '2026-12-12T00:00:02.000Z', source: 'plan', level: 'success', message: 'second', details: 'more', issueId: 'PAN-2', triggeringEvent: 'plan.items_unblocked' },
  { id: 'a', timestamp: '2026-12-12T00:00:01.000Z', source: 'cloister', level: 'info', message: 'first' },
];

describe('detailedActivityResponse', () => {
  it('returns entries oldest-first with absent optional fields as null', () => {
    expect(detailedActivityResponse(newestFirst)).toEqual([
      { id: 'a', timestamp: '2026-12-12T00:00:01.000Z', source: 'cloister', level: 'info', message: 'first', details: null, issueId: null, triggeringEvent: null },
      { id: 'b', timestamp: '2026-12-12T00:00:02.000Z', source: 'plan', level: 'success', message: 'second', details: 'more', issueId: 'PAN-2', triggeringEvent: 'plan.items_unblocked' },
    ]);
  });
});

describe('GET /api/activity/detailed', () => {
  it('serves the read model entries and never queries the event store', async () => {
    const queryByType = vi.fn(() => Effect.succeed([]));
    const readModel = Layer.succeed(ReadModelService, {
      getDetailedActivity: Effect.succeed(newestFirst),
    } as unknown as ReadModelService['Type']);
    const eventStore = Layer.succeed(EventStoreService, { queryByType } as unknown as EventStoreService['Type']);
    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/activity/detailed', {
      method: 'GET',
      headers: { [INTERNAL_TOKEN_HEADER]: 'test-token' },
    }));

    const response = await Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(metricsRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
      ).pipe(Effect.provide(Layer.mergeAll(readModel, eventStore))),
    ) as Effect.Effect<{ status: number; body: unknown }, never, never>);

    expect(response.status).toBe(200);
    const body = response.body as { body?: Uint8Array };
    const json = JSON.parse(new TextDecoder().decode(body.body)) as Array<{ id: string }>;
    expect(json.map((entry) => entry.id)).toEqual(['a', 'b']);
    expect(queryByType).not.toHaveBeenCalled();
  });
});
