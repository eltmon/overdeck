/**
 * PAN-7396: the network calls of an operator's action run in the `foreground` lane.
 *
 * Every request but GET and HEAD is an action somebody waits for. A GET keeps
 * the caller's own lane: pages poll, and polling is not a person waiting.
 * Machines also POST: Overdeck's own processes (`/api/internal/`), GitHub's
 * webhooks, and the hooks and heartbeats of agents.
 *
 * An Effect fiber does not carry an `AsyncLocalStorage` value by itself: fibers
 * share the scheduler, so one could resume in another request's context. The
 * tracer's `context` hook runs around each step of this request's fibers only.
 */
import { Effect, Tracer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { withNetworkLane } from '../../lib/network/network-call.js';

const MACHINE_REQUEST = /^\/api\/(?:internal\/|webhooks\/|hooks\/|machines\/heartbeat$|agents\/[^/]+\/heartbeat$)/;

export function isOperatorAction(method: string, url: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !MACHINE_REQUEST.test(url.split('?')[0]!);
}

export const operatorLaneLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!isOperatorAction(request.method, request.url)) return yield* httpEffect;
      const tracer = yield* Effect.tracer;
      return yield* Effect.withTracer(httpEffect, Tracer.make({
        span: (options) => tracer.span(options),
        context: (primitive, fiber) => withNetworkLane('foreground', () => primitive['~effect/Effect/evaluate'](fiber)),
      }));
    }),
  { global: true },
);
