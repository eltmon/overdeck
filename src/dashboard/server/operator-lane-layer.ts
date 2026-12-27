/**
 * PAN-7396: the network calls of an operator's action run in the `foreground` lane,
 * and count as deliberate for the GitHub budget (PAN-7438).
 *
 * Every request but GET and HEAD is an action somebody waits for. A GET keeps
 * the caller's own lane: pages poll, and polling is not a person waiting.
 * The one exception is a page that a person opens (PAN-7600): its first requests carry `x-overdeck-opened`, and what they
 * ask of GitHub counts as asked for. They keep their lane, and the mark gives no right. It counts only from a session of a
 * person: a program that sends it changes nothing.
 * Machines also POST: Overdeck's own processes (`/api/internal/`), GitHub's
 * webhooks, and the hooks and heartbeats of agents.
 *
 * An Effect fiber does not carry an `AsyncLocalStorage` value by itself: fibers
 * share the scheduler, so one could resume in another request's context. The
 * tracer's `context` hook runs around each step of this request's fibers only.
 */
import { Effect, Tracer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { asAsked, withDeliberateLane } from '../../lib/network/network-call.js';
import { resolveRequestCredential, type DashboardCredential } from './routes/dashboard-auth.js';

const MACHINE_REQUEST = /^\/api\/(?:internal\/|webhooks\/|hooks\/|machines\/heartbeat$|agents\/[^/]+\/heartbeat$)/;

export function isOperatorAction(method: string, url: string): boolean {
  return method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && !MACHINE_REQUEST.test(url.split('?')[0]!);
}

const OPENED_HEADER = 'x-overdeck-opened';
const PERSONS: ReadonlySet<DashboardCredential['kind']> = new Set(['root-session', 'device', 'member', 'phone']);

function isOpenedByPerson(request: HttpServerRequest.HttpServerRequest): boolean {
  if (request.method !== 'GET' || (request.headers as Record<string, string | undefined>)[OPENED_HEADER] !== '1') return false;
  const credential = resolveRequestCredential(request);
  return credential !== null && PERSONS.has(credential.kind);
}

export const operatorLaneLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const isAction = isOperatorAction(request.method, request.url);
      if (!isAction && !isOpenedByPerson(request)) return yield* httpEffect;
      const tracer = yield* Effect.tracer;
      // One time for all steps: a fiber that outlives the request must not renew it.
      const askedAt = Date.now();
      return yield* Effect.withTracer(httpEffect, Tracer.make({
        span: (options) => tracer.span(options),
        context: (primitive, fiber) => {
          const step = () => primitive['~effect/Effect/evaluate'](fiber);
          return isAction ? withDeliberateLane(step, askedAt) : asAsked(step, askedAt);
        },
      }));
    }),
  { global: true },
);
