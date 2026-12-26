/** `GET /api/workspaces/:issueId/release`: the stored release set. Moved out of `review-pipeline.ts`. */
import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { parseIssueId, resolveIssueId } from '../../../../lib/issue-id.js';
import { getReleaseSet } from '../../../../lib/release-set.js';
import { jsonResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';

export const getReleaseSetRoute = HttpRouter.add(
  'GET',
  '/api/workspaces/:issueId/release',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const rawIssueId = params['issueId'] ?? '';
    if (!parseIssueId(rawIssueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const issueId = resolveIssueId(rawIssueId);

    const releaseSet = getReleaseSet(issueId);
    if (!releaseSet) {
      return jsonResponse({ error: 'Release set not found' }, { status: 404 });
    }

    return jsonResponse(releaseSet);
  }))
);
