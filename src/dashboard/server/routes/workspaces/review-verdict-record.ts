/**
 * PAN-5786: `POST /api/review/:issueId/verdict-record` — the server's record
 * of a polyrepo review verdict (`recordReviewVerdict`).
 *
 * `pan admin specialists done review` calls it before it posts the verdict on
 * the forge. The body names the run and the verdict only; the server reads
 * the workspace heads itself and records them only against the newest review
 * run it dispatched. The route has no `route-scopes.ts` row, so it needs
 * `admin` and no agent MCP token can call it.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { parseIssueId } from '../../../../lib/issue-id.js';
import { recordReviewVerdict } from '../../../../lib/cloister/reviewed-heads-record.js';
import { jsonResponse } from '../../http-helpers.js';
import { rejectUnsafeDashboardMutationRequest } from '../dashboard-auth.js';
import { httpHandler } from '../http-handler.js';

export const postReviewVerdictRecordRoute = HttpRouter.add(
  'POST',
  '/api/review/:issueId/verdict-record',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
    const text = yield* request.text;
    let parsed: unknown = {};
    try {
      parsed = text ? JSON.parse(text) as unknown : {};
    } catch {
      return jsonResponse({ error: 'Body is not JSON' }, { status: 400 });
    }
    const body: { runId?: unknown; verdict?: unknown } = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    const runId = typeof body.runId === 'string' ? body.runId.trim() : '';
    const verdict = body.verdict === 'APPROVED' || body.verdict === 'CHANGES_REQUESTED' ? body.verdict : null;
    if (!runId || !verdict) {
      return jsonResponse({ error: 'Body needs runId and verdict (APPROVED or CHANGES_REQUESTED)' }, { status: 400 });
    }
    const result = yield* Effect.promise(() => recordReviewVerdict({ issueId, runId, verdict }));
    return jsonResponse(result, { status: result.recorded ? 200 : 409 });
  })),
);
