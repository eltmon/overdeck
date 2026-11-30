/**
 * PAN-5721: every Command Deck route that builds a path from `:issueId` refuses an id that is
 * not an issue id with 400, through the real route layer (the #5694 tests cover only the helper).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it, vi } from 'vitest';

import { commandDeckRouteLayer } from '../../../../../src/dashboard/server/routes/command-deck.js';
import { ReadModelService } from '../../../../../src/dashboard/server/read-model.js';
import { LinearClient } from '../../../../../src/dashboard/server/services/linear-client.js';
import { INTERNAL_TOKEN_HEADER } from '../../../../../src/lib/internal-token.js';

const readModel = Layer.succeed(ReadModelService, {
  getSnapshot: Effect.succeed({ agents: [] }),
} as unknown as ReadModelService['Type']);
const linear = Layer.succeed(LinearClient, { getIssue: vi.fn(), getComments: vi.fn() } as unknown as LinearClient['Type']);

async function call(method: string, path: string): Promise<number> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', [INTERNAL_TOKEN_HEADER]: 'test-token' },
    ...(method === 'GET' ? {} : { body: '{}' }),
  }));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(commandDeckRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ).pipe(Effect.provide(Layer.mergeAll(readModel, linear))),
  ) as Effect.Effect<{ status: number }, never, never>);
  return response.status;
}

// A bare '..' (or %2E%2E) segment is normalised away by the URL parser before routing.
const HOSTILE = ['..%2F..%2Fetc', 'pan-1%24(id)', 'pan-1%2F..%2Fx', '%2E%2E%2Fx'];

describe('Command Deck :issueId guard (PAN-5721)', () => {
  for (const id of HOSTILE) {
    it(`refuses ${decodeURIComponent(id)} on activity, planning, upload and init`, async () => {
      expect(await call('GET', `/api/command-deck/activity/${id}`)).toBe(400);
      expect(await call('GET', `/api/command-deck/activity/${id}?summary=1`)).toBe(400);
      expect(await call('GET', `/api/command-deck/planning/${id}`)).toBe(400);
      expect(await call('POST', `/api/command-deck/planning/${id}/upload`)).toBe(400);
      expect(await call('POST', `/api/command-deck/planning/${id}/init`)).toBe(400);
    });
  }
});
