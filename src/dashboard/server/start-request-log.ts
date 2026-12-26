/**
 * What the dashboard was asked for in the first minute of a start (PAN-7369).
 *
 * The main thread is busy after a start, so a request can wait for seconds
 * although its route is fast. The log shows which requests waited, and whether
 * a page or an agent sent them:
 *
 *   [start-requests] 60 s after listening: 412 requests (files 290, api 122), pages 398, others 14, still open 3
 *   [start-requests] GET /api/settings/codex-auth x1 longest 6579 ms sum 6579 ms first +2.3 s
 *
 * An API request is named by the pattern of the route that answered it, so no
 * issue or agent id gets into the log.
 */
import type { IncomingMessage, Server, ServerResponse } from 'node:http';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { whenDashboardListening } from './dashboard-listening.js';

const WINDOW_MS = 60_000;
const LOGGED_ROUTES = 15;

/** Requests of a running window; `route` is filled in once the router has matched one. */
interface RecordedRequest { route?: string }
const recorded = new WeakMap<object, RecordedRequest>();

interface RouteTimes { count: number; longestMs: number; sumMs: number; firstAt: number }

export interface StartRequestLogOptions {
  readonly windowMs?: number;
  readonly log?: (line: string) => void;
  readonly now?: () => number;
  readonly listening?: Promise<void>;
}

/**
 * Record every request of `server` until `windowMs` after it listens, then log
 * the sums once. Call it before `holdRequestsUntilServed`, which takes the next
 * `request` listener for the app.
 */
export function recordStartRequests(server: Server, options: StartRequestLogOptions = {}): void {
  const { windowMs = WINDOW_MS, log = (line) => console.log(line), now = () => performance.now(), listening = whenDashboardListening() } = options;
  const times = new Map<string, RouteTimes>();
  let files = 0;
  let api = 0;
  let pages = 0;
  let open = 0;
  let closed = false;

  const onRequest = (req: IncomingMessage, res: ServerResponse) => {
    const startedAt = now();
    const isApi = /^\/api(?:[/?]|$)/.test(req.url ?? '');
    if (isApi) api += 1;
    else files += 1;
    // Browsers send this header, agents and the CLI do not.
    if (req.headers['sec-fetch-site'] !== undefined) pages += 1;
    open += 1;
    const request: RecordedRequest = {};
    recorded.set(req, request);
    res.once('close', () => {
      if (closed) return;
      open -= 1;
      const name = isApi ? `${req.method} ${request.route ?? 'other'}` : 'files';
      const ms = now() - startedAt;
      const route = times.get(name) ?? { count: 0, longestMs: 0, sumMs: 0, firstAt: startedAt };
      times.set(name, {
        count: route.count + 1,
        longestMs: Math.max(route.longestMs, ms),
        sumMs: route.sumMs + ms,
        firstAt: Math.min(route.firstAt, startedAt),
      });
    });
  };
  server.on('request', onRequest);

  const finish = (listeningAt: number) => {
    closed = true;
    server.off('request', onRequest);
    // A bind that failed with EADDRINUSE leaves a server behind that never listened.
    if (!server.listening) return;
    log(`[start-requests] ${windowMs / 1000} s after listening: ${files + api} requests (files ${files}, api ${api}), pages ${pages}, others ${files + api - pages}, still open ${open}`);
    const line = (name: string, route: RouteTimes) => {
      const first = (route.firstAt - listeningAt) / 1000;
      log(`[start-requests] ${name} x${route.count} longest ${Math.round(route.longestMs)} ms sum ${Math.round(route.sumMs)} ms first ${first < 0 ? '' : '+'}${first.toFixed(1)} s`);
    };
    const fileTimes = times.get('files');
    if (fileTimes) line('files', fileTimes);
    times.delete('files');
    for (const [name, route] of [...times].sort(([, a], [, b]) => b.longestMs - a.longestMs).slice(0, LOGGED_ROUTES)) line(name, route);
  };
  void listening.then(() => {
    const listeningAt = now();
    setTimeout(finish, windowMs, listeningAt).unref();
  });
}

/**
 * Notes the pattern of the matched route (`/api/agents/:id/has-session`) for a
 * recorded request. The router writes it to the request's span as `http.route`.
 */
export const startRequestRouteLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const entry = recorded.get(request.source);
      if (!entry) return yield* httpEffect;
      const span = yield* Effect.option(Effect.currentSpan);
      return yield* Effect.ensuring(httpEffect, Effect.sync(() => {
        const route = Option.isSome(span) ? span.value.attributes.get('http.route') : undefined;
        if (typeof route === 'string') entry.route = route;
      }));
    }),
  { global: true },
);
