/**
 * `PATCH /api/conversations/:name/issue` (PAN-6985): links or unlinks a
 * conversation to a ticket after the fact.
 *
 * D-4: operator only. Every isolated agent credential gets 403 here, whether
 * or not agent isolation is switched on — an agent that links itself widens
 * its own reach, because the isolated fence lets a conversation reach the
 * agents of its own `issueId` (the `issue-members.ts` precedent).
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { isIsolatedAgentCredential } from '../../../lib/agent-isolation/config.js';
import { invalidateConversationListEnrichmentCache } from '../../../lib/overdeck/conversation-list.js';
import { linkConversationIssue } from '../../../lib/overdeck/conversation-issue-link.js';
import { jsonResponse } from '../http-helpers.js';
import { resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { validateOrigin } from './origin-validation.js';

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    return {} as Record<string, unknown>;
  }
});

export interface ConversationIssueLinkRouteDeps {
  credential(request: HttpServerRequest.HttpServerRequest): DashboardCredential | null;
}

const defaultDeps: ConversationIssueLinkRouteDeps = { credential: resolveRequestCredential };

export function createConversationIssueLinkRouteLayer(deps: ConversationIssueLinkRouteDeps = defaultDeps) {
  return HttpRouter.add(
    'PATCH',
    '/api/conversations/:name/issue',
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
      const credential = deps.credential(request);
      if (credential && isIsolatedAgentCredential(credential)) {
        return jsonResponse(
          { error: 'An agent token cannot link a conversation to a ticket; ask the operator', code: 'agent-token' },
          { status: 403 },
        );
      }
      const params = yield* HttpRouter.params;
      const name = decodeURIComponent(params['name'] ?? '');
      const body = yield* readJsonBody;
      const result = linkConversationIssue(name, body, { invalidateListEnrichmentCache: invalidateConversationListEnrichmentCache });
      return jsonResponse(result.body, { status: result.status });
    }),
  );
}

export const conversationIssueLinkRouteLayer = createConversationIssueLinkRouteLayer();
