/**
 * PAN-5687: defense in depth for request input that names a path, behind the request gate.
 */
import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it, vi } from 'vitest';

import { normalizeAgentId } from '../../../../../src/lib/agents/identity.js';
import { containedChildPath } from '../../../../../src/dashboard/server/routes/command-deck-planning-guard.js';
import { handleWorkerStatus, handleWorkerStop, type WorkerFollowDeps } from '../../../../../src/dashboard/server/routes/workers.js';
import { specialistsLegacyRouteLayer } from '../../../../../src/dashboard/server/routes/specialists/legacy-routes.js';
import { EventStoreService } from '../../../../../src/dashboard/server/services/domain-services.js';

const eventStoreLayer = Layer.succeed(EventStoreService, {
  append: () => Effect.succeed(1),
  appendAsync: () => Effect.succeed(1),
  readFrom: () => Effect.succeed([]),
  queryByType: () => Effect.succeed([]),
  getLatestSequence: Effect.succeed(0),
  streamEvents: Stream.empty,
} as unknown as EventStoreService['Type']);

describe('path input guards (PAN-5687)', () => {
  it('normalizeAgentId refuses an id that would leave agents/', () => {
    expect(normalizeAgentId('PAN-1')).toBe('agent-pan-1');
    for (const id of ['../x', 'a/b', 'a\\b', '..', '.', '', 'x\0y']) expect(() => normalizeAgentId(id), id).toThrow('Invalid agent id');
  });

  it('containedChildPath keeps a child strictly inside its parent', () => {
    expect(containedChildPath('/a/workspaces', 'feature-pan-1')).toBe('/a/workspaces/feature-pan-1');
    expect(containedChildPath('/a/workspaces', '../../etc')).toBeNull();
    expect(containedChildPath('/a/agents', '..')).toBeNull();
    expect(containedChildPath('/a/agents', '.')).toBeNull();
  });

  it('worker routes answer an unknown worker for a non-worker id without reading anything', async () => {
    const readFacts = vi.fn(async () => null);
    const deps = { readFacts, stop: vi.fn() } as unknown as WorkerFollowDeps;
    expect((await handleWorkerStatus('../agents/x', 0, deps)).status).toBe(404);
    expect((await handleWorkerStop('../agents/x', null, deps)).status).toBe(404);
    expect(readFacts).not.toHaveBeenCalled();
  });

  it('report-status refuses a specialist name or issue id that is not one', async () => {
    const post = async (name: string, issueId: string) => {
      const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/specialists/${name}/report-status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ issueId, status: 'passed' }),
      }));
      const response = await Effect.runPromise(Effect.scoped(
        Effect.flatMap(HttpRouter.toHttpEffect(specialistsLegacyRouteLayer), (app) =>
          Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
        ).pipe(Effect.provide(eventStoreLayer)),
      ) as Effect.Effect<{ status: number }, never, never>);
      return response.status;
    };
    expect(await post('..%2F..%2Ftmp', 'PAN-1')).toBe(400);
    expect(await post('review-agent', '../../x')).toBe(400);
  });
});
