/**
 * `GET /api/issues/:id` (PAN-5171): one dashboard-shaped issue for the issue
 * view headers (drawer, cockpit, phone sheet), so a header never waits on, or
 * depends on, the full issue list. Reads the shared issue service with
 * `cycle: 'all'` (the snapshot drops backlog and canceled rows), backfills
 * through the tracker door when the service lacks the issue, and answers 404
 * only when the tracker says the issue does not exist.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { ISSUE_STATES_PER_REQUEST } from '../../../lib/cloister/issue-state-index.js';
import { parseIssueId } from '../../../lib/issue-id.js';
import { jsonResponse } from '../http-helpers.js';
import { knownPipelineMembership } from '../services/known-pipeline-membership.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { missingIssueFailureKind } from '../services/issue-title-fallback.js';
import { httpHandler } from './http-handler.js';

function findIssueRow(key: string): unknown | null {
  const issues = getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true }) as Array<{ identifier?: unknown }>;
  return issues.find((issue) => typeof issue?.identifier === 'string' && issue.identifier.toUpperCase() === key) ?? null;
}

export async function readIssueRow(rawId: string): Promise<{ status: 200; issue: unknown } | { status: 404 | 503 }> {
  const key = rawId.toUpperCase();
  const listed = findIssueRow(key);
  // PAN-7396: a row read in a batch has no body yet.
  if (listed && !(listed as { descriptionOmitted?: boolean }).descriptionOmitted) return { status: 200, issue: listed };
  await getSharedIssueService().backfillIssue(key);
  const backfilled = findIssueRow(key);
  if (backfilled) return { status: 200, issue: backfilled };
  return { status: missingIssueFailureKind(key) === 'not-found' ? 404 : 503 };
}

const getIssueRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
    const result = yield* Effect.promise(() => readIssueRow(id));
    if (result.status === 200) return jsonResponse(result.issue);
    const issueId = id.toUpperCase();
    return result.status === 404
      ? jsonResponse({ error: 'Issue not found', issueId }, { status: 404 })
      : jsonResponse({ error: 'Issue tracker unavailable', issueId }, { status: 503 });
  })),
);

/**
 * PAN-7396: `ids` is a comma-separated list. Answers from the rows held now and never waits for a tracker.
 * PAN-7462: with `pipeline`, also whether each is in the pipeline; one that is not known is left out, and no tracker is asked for the next time either.
 */
export function readIssueStatesQuery(ids: string | null, pipeline = false): { status: 200; states: Record<string, string>; inPipeline?: Record<string, boolean> } | { status: 400; error: string } {
  const wanted = (ids ?? '').split(',').map((id) => id.trim()).filter(Boolean);
  if (wanted.length === 0) return { status: 400, error: 'ids is required' };
  if (wanted.length > ISSUE_STATES_PER_REQUEST) return { status: 400, error: `At most ${ISSUE_STATES_PER_REQUEST} ids` };
  // One odd ID must not cost the caller the answers about the others.
  const valid = wanted.filter((id) => parseIssueId(id)).map((id) => id.toUpperCase());
  const states = Object.fromEntries(getSharedIssueService().issueStates(valid, { heldOnly: pipeline }));
  if (!pipeline) return { status: 200, states };
  const known = valid.flatMap((id) => {
    const is = knownPipelineMembership(id, states[id]);
    return is === null ? [] : [[id, is] as const];
  });
  return { status: 200, states, inPipeline: Object.fromEntries(known) };
}

const getIssueStatesRoute = HttpRouter.add(
  'GET',
  '/api/issues/states',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { searchParams } = new URL(request.url, 'http://localhost');
    const answer = readIssueStatesQuery(searchParams.get('ids'), searchParams.get('pipeline') === '1');
    return answer.status === 200 ? jsonResponse({ states: answer.states, ...(answer.inPipeline ? { inPipeline: answer.inPipeline } : {}) }) : jsonResponse({ error: answer.error }, { status: 400 });
  })),
);

export const issueReadRouteLayer = Layer.mergeAll(getIssueRoute, getIssueStatesRoute);
