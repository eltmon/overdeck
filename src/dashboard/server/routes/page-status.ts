/**
 * `GET /api/page-status` (PAN-7177): the small status answers that every page
 * shows, in one read. `revision` is the one that a `page_status.changed` event
 * named. Each feed follows the access rule of its own route in
 * `route-scopes.ts`, so this read gives no caller more than those routes do.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { requiredScopeFor } from '../route-scopes.js';
import { type PageStatusName, pageStatusRoute, readPageStatus } from '../services/page-status.js';
import type { WatchedAnswers } from '../services/watched-reads.js';
import { credentialScopes, rejectUnauthorizedDashboardRequest, resolveRequestCredential } from './dashboard-auth.js';

/** Only the feeds whose own route these scopes may read. */
export function pageStatusFor(answer: WatchedAnswers<PageStatusName>, scopes: readonly string[]): WatchedAnswers<PageStatusName> {
  const mayRead = (name: string): boolean =>
    scopes.includes('admin') || scopes.includes(requiredScopeFor('GET', pageStatusRoute(name as PageStatusName)));
  const allowed = <T>(rows: Partial<Record<PageStatusName, T>>) => Object.fromEntries(Object.entries(rows).filter(([name]) => mayRead(name)));
  return { revision: answer.revision, feeds: allowed(answer.feeds), ages: allowed(answer.ages), unanswered: answer.unanswered.filter(mayRead) };
}

export const pageStatusRouteLayer = HttpRouter.add(
  'GET',
  '/api/page-status',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;
    const wanted = Number.parseInt(new URL(request.url, 'http://localhost').searchParams.get('revision') ?? '', 10);
    const answer = yield* Effect.promise(() => readPageStatus(Number.isNaN(wanted) ? undefined : wanted));
    const credential = resolveRequestCredential(request);
    return HttpServerResponse.setHeader(jsonResponse(pageStatusFor(answer, credential ? credentialScopes(credential) : [])), 'Cache-Control', 'no-store');
  }),
);
