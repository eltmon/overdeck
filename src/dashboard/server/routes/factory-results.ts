/**
 * PAN-6515: the acceptance results routes the Work UI reads.
 *
 * `GET /api/projects/:projectKey/acceptance?issues=A,B` (scope `read:state`,
 * PRD D-1) answers one project-scoped read for every surface: the issue drawer
 * asks for one issue, Loop asks for up to 25 PR-row issues of one project in one
 * request, and ProjectHome and the conversation menu ask with no `issues` to
 * learn `enabled`. The view itself is built by
 * `src/lib/cloister/factory-results.ts` (the D-2 join and D-3 head); a disabled
 * project is answered before any plan, git or receipt-store read (D-9).
 *
 * Each handler calls the per-route dashboard guard before any read (D-7),
 * because the remote request gate lets loopback peers through without a
 * credential and the route-scope table alone would not stop them.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import type { AcceptanceOutcome } from '../../../lib/cloister/factory-receipts.js';
import {
  MAX_ACCEPTANCE_ISSUES,
  buildProjectAcceptanceView,
  type AcceptanceIssueView,
  type AcceptanceViewDeps,
} from '../../../lib/cloister/factory-results.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const ISSUE_ID_PATTERN = /^[A-Z0-9][A-Z0-9_-]{0,63}$/;

/** One replay started from the UI (D-6). */
export interface AcceptanceReplayJob {
  replayOf: string;
  issueId: string;
  criterion: { itemId: string; subItemId: string };
  /** `receiptKey` of the replayed receipt. */
  key: string;
  status: 'running' | 'recorded' | 'refused' | 'error';
  startedAt: string;
  finishedAt: string | null;
  evaluationId: string | null;
  outcome: AcceptanceOutcome | null;
  reason: string | null;
  detail: string | null;
}

/** A `ready` issue view as the route serves it: the model's view plus its replay jobs. */
export type AcceptanceRouteIssueView =
  | (Extract<AcceptanceIssueView, { status: 'ready' }> & { replays: AcceptanceReplayJob[] })
  | Extract<AcceptanceIssueView, { status: 'unavailable' }>;

export type FactoryResultsRouteDeps = AcceptanceViewDeps;

/** Split, trim, upper-case and de-duplicate `issues`; null when an ID is invalid or there are too many. */
export function parseIssuesParam(issuesParam: string | null): string[] | null {
  const ids = [
    ...new Set(
      (issuesParam ?? '')
        .split(',')
        .map((id) => id.trim().toUpperCase())
        .filter((id) => id.length > 0),
    ),
  ];
  if (ids.length > MAX_ACCEPTANCE_ISSUES) return null;
  return ids.every((id) => ISSUE_ID_PATTERN.test(id)) ? ids : null;
}

export async function handleAcceptanceRead(
  projectKey: string,
  issuesParam: string | null,
  deps?: Partial<FactoryResultsRouteDeps>,
): Promise<HttpServerResponse.HttpServerResponse> {
  const ids = parseIssuesParam(issuesParam);
  if (!ids) return jsonResponse({ error: 'invalid-issues' }, { status: 400 });
  try {
    const view = await buildProjectAcceptanceView(projectKey, ids, deps);
    if (!view) return jsonResponse({ error: 'unknown-project' }, { status: 404 });
    const issues: Record<string, AcceptanceRouteIssueView> = {};
    for (const [id, issue] of Object.entries(view.issues)) {
      issues[id] = issue.status === 'ready' ? { ...issue, replays: [] } : issue;
    }
    return jsonResponse({ projectKey: view.projectKey, enabled: view.enabled, issues });
  } catch {
    // Never log the error: it may carry plan or receipt content (NFR-4).
    console.error('[factory-results] acceptance read failed');
    return jsonResponse({ error: 'acceptance-read-failed' }, { status: 500 });
  }
}

const acceptanceReadRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/acceptance',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return authError;
      const params = yield* HttpRouter.params;
      const issues = new URL(request.url, 'http://local').searchParams.get('issues');
      return yield* Effect.promise(() => handleAcceptanceRead(params['projectKey'] ?? '', issues));
    }),
  ),
);

export const factoryResultsRouteLayer = Layer.mergeAll(acceptanceReadRoute);
