/**
 * `GET /api/page-status` (PAN-7177): the small status answers that every page
 * shows, in one read. `revision` is the one that a `page_status.changed` event
 * named. Each feed follows the access rule of its own route in
 * `route-scopes.ts`, so this read gives no caller more than those routes do.
 * `small=1` leaves out the large and the announced ones: a page asks for that first (PAN-7440).
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { requiredScopeFor } from '../route-scopes.js';
import { type PageStatusName, pageStatusRoute, readPageStatus, SMALL_PAGE_STATUS_NAMES } from '../services/page-status.js';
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
    const query = new URL(request.url, 'http://localhost').searchParams;
    const wanted = Number.parseInt(query.get('revision') ?? '', 10);
    const only = query.get('small') === '1' ? SMALL_PAGE_STATUS_NAMES : undefined;
    const answer = yield* Effect.promise(() => readPageStatus(Number.isNaN(wanted) ? undefined : wanted, undefined, only));
    const credential = resolveRequestCredential(request);
    return HttpServerResponse.setHeader(jsonResponse(pageStatusFor(answer, credential ? credentialScopes(credential) : [])), 'Cache-Control', 'no-store');
  }),
);
