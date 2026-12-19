/**
 * `GET /api/issues/:id/workspace` (PAN-6709 D5, `read:state`): the issue's
 * non-archived workspace registry row, so the phone can open its timelapse
 * without the admin-only workspace list. A missing row is 200 `{ workspace: null }`,
 * never 404, so the phone's request-failure telemetry does not count a normal
 * "no workspace". The body carries only the id, name and git flag, never the path.
 */
import type { IssueWorkspaceResponse } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { getWorkspaceForIssue } from '../../../lib/workspaces/resolver.js';
import type { WorkspaceRow } from '../../../lib/workspaces/types.js';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';

/** Issue ids are stored upper case, so a lower-case id from a URL still finds its row. */
export function issueWorkspaceBody(
  issueId: string,
  lookup: (id: string) => WorkspaceRow | null = getWorkspaceForIssue,
): IssueWorkspaceResponse {
  const row = lookup(issueId.toUpperCase());
  return { workspace: row ? { id: row.id, name: row.name, isGitRepository: row.isGitRepository } : null };
}

const getIssueWorkspaceRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/workspace',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    return jsonResponse(issueWorkspaceBody(params['id'] ?? ''));
  })),
);

export const issueWorkspaceRouteLayer = Layer.mergeAll(getIssueWorkspaceRoute);
