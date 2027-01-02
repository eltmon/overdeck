/**
 * PAN-4753: the merge-train lane routes (strike lane first).
 *
 * New `/api/merge-train/*` routes of the merge-train restoration epic live here,
 * so `merge-train.ts` stays wiring for its existing surface.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { getProjectSync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { getMergeTrainBoard } from '../services/merge-train-board.js';
import { isMergePolicyWrite, writeIssueMergePolicy } from '../services/merge-policy-write.js';
import { isPersonClick, postStrikeMergePayload } from '../services/strike-merge.js';
import { voidUatGeneration } from '../services/uat-generation-void.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { readJsonBody } from './misc/shared.js';
import { RALLY_ID } from '../../../lib/issue-id-pattern.js';

const ISSUE_ID = new RegExp(`^(?:${RALLY_ID}|[A-Z][A-Z0-9]*-\\d+)$`);

// POST /api/merge-train/strikes/:issueId/merge — PAN-4750: the operator's strike Merge button.
const postStrikeMergeRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/strikes/:issueId/merge',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const issueId = ((yield* HttpRouter.params)['issueId'] ?? '').trim().toUpperCase();
    if (!ISSUE_ID.test(issueId)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
    const byPerson = isPersonClick(resolveRequestCredential(request));
    const result = yield* Effect.promise(() => postStrikeMergePayload(issueId, {}, byPerson));
    return jsonResponse(result.body, { status: result.status });
  })),
);

// GET /api/merge-train/board[?project=<key>] — PAN-4753 WI-7: everything the MergeTrain component renders.
const getMergeTrainBoardRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/board',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const projectKey = new URL(request.url, 'http://localhost').searchParams.get('project')?.trim() || undefined;
    if (projectKey && !getProjectSync(projectKey)) {
      return jsonResponse({ error: `Unknown project: ${projectKey}` }, { status: 404 });
    }
    const board = yield* Effect.promise(() => getMergeTrainBoard({ projectKey }));
    return jsonResponse(board);
  })),
);

// POST /api/merge-train/policy/:issueId — PAN-4753 WI-8: set the issue policy
// (`auto` | `hold` | `default`) through its tracker labels. Operator only: the
// route keeps the `admin` default (no row in route-scopes.ts), which no agent token holds.
const postMergePolicyRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/policy/:issueId',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const issueId = ((yield* HttpRouter.params)['issueId'] ?? '').trim().toUpperCase();
    if (!ISSUE_ID.test(issueId)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
    const body = yield* readJsonBody;
    const policy = body && typeof body === 'object' ? (body as Record<string, unknown>)['policy'] : undefined;
    if (!isMergePolicyWrite(policy)) {
      return jsonResponse({ error: "body must be { policy: 'auto' | 'hold' | 'default' }" }, { status: 400 });
    }
    const result = yield* writeIssueMergePolicy(issueId, policy);
    return jsonResponse(result.body, { status: result.status });
  })),
);

// POST /api/merge-train/generations/:name/void — PAN-5966: the operator voids a
// batch so it can never merge; the next reconciler tick cleans up its uat-*
// worktree and uat/* branches. PAN-5995: `{ abandonPartial: true, reason }`
// abandons a partially promoted batch (landed repos keep their merges). Operator only: no row in route-scopes.ts, so the
// route keeps the `admin` default. Nothing in the system calls it on its own.
const postVoidGenerationRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/generations/:name/void',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    // Same reconstruction as the other generation routes: the param may omit `uat/`.
    const raw = (yield* HttpRouter.params)['name'] ?? '';
    let param: string;
    try {
      param = decodeURIComponent(raw).trim();
    } catch {
      return jsonResponse({ error: 'Invalid generation name' }, { status: 400 }); // a malformed % escape
    }
    const name = param.startsWith('uat/') ? param : `uat/${param}`;
    if (!/^uat\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return jsonResponse({ error: 'Invalid generation name' }, { status: 400 });
    // Strict: truncated JSON must 400, never read as "no reason" and void the batch.
    const text = yield* request.text;
    let body: unknown = {};
    try {
      if (text.trim()) body = JSON.parse(text) as unknown;
    } catch {
      return jsonResponse({ error: 'Request body must be valid JSON: { reason?: string, abandonPartial?: boolean }' }, { status: 400 });
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
      return jsonResponse({ error: 'body must be { reason?: string, abandonPartial?: boolean }' }, { status: 400 });
    }
    const fields = body as Record<string, unknown>;
    const rawReason = fields['reason'];
    const abandonPartial = fields['abandonPartial'];
    if ((rawReason !== undefined && typeof rawReason !== 'string') || (abandonPartial !== undefined && typeof abandonPartial !== 'boolean')) {
      return jsonResponse({ error: 'body must be { reason?: string, abandonPartial?: boolean }' }, { status: 400 });
    }
    // PAN-5995: `abandonPartial` is the operator's exit for a partially promoted batch.
    const result = yield* Effect.promise(() => (abandonPartial
      ? voidUatGeneration(name, rawReason ?? '', undefined, { abandonPartial: true })
      : voidUatGeneration(name, rawReason ?? '')));
    return jsonResponse(result.body, { status: result.status });
  })),
);

export const mergeTrainLanesRouteLayer = Layer.mergeAll(
  postStrikeMergeRoute, getMergeTrainBoardRoute, postMergePolicyRoute, postVoidGenerationRoute,
);
