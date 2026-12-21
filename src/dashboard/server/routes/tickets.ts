/**
 * `GET /api/tickets/:key/work` (PAN-6984): every PR and branch across every
 * registered project's GitHub and GitLab repositories that names a ticket
 * key, from the key alone and without a tracker connection. Read-only.
 *
 * An isolated agent credential is refused (403) whether or not isolation is
 * switched on, before the key is even parsed, following `issue-members.ts`
 * (D-9). A malformed key is 400. Otherwise `findWork` answers 200 with the
 * full `TicketWorkResult`.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { isIsolatedAgentCredential } from '../../../lib/agent-isolation/config.js';
import { withGitHubCaller } from '../../../lib/github-quota/caller-context.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { buildTicketWorkSources } from '../../../lib/tickets/ticket-forge-sources.js';
import { parseTicketKey } from '../../../lib/tickets/ticket-key.js';
import { findTicketWork, type TicketWorkResult } from '../../../lib/tickets/ticket-work-search.js';
import { jsonResponse } from '../http-helpers.js';
import { resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface TicketWorkRouteDeps {
  credential: (request: HttpServerRequest.HttpServerRequest) => DashboardCredential | null;
  findWork: (key: string) => Promise<TicketWorkResult>;
}

async function defaultFindWork(key: string): Promise<TicketWorkResult> {
  return withGitHubCaller('ui', () =>
    findTicketWork(key, { sources: buildTicketWorkSources, projects: listProjectsAsync }),
  );
}

const defaultDeps: TicketWorkRouteDeps = {
  credential: resolveRequestCredential,
  findWork: defaultFindWork,
};

export function createTicketWorkRouteLayer(deps: TicketWorkRouteDeps = defaultDeps) {
  return HttpRouter.add(
    'GET',
    '/api/tickets/:key/work',
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const key = (yield* HttpRouter.params)['key'] ?? '';
        const credential = deps.credential(request);
        if (credential && isIsolatedAgentCredential(credential)) {
          return jsonResponse({ error: 'an isolated agent cannot search ticket work' }, { status: 403 });
        }
        const parsed = parseTicketKey(key);
        if (!parsed) return jsonResponse({ error: 'Invalid ticket key' }, { status: 400 });
        return yield* Effect.promise(() => deps.findWork(parsed.key).then((result) => jsonResponse(result)));
      }),
    ),
  );
}

export const ticketWorkRouteLayer = createTicketWorkRouteLayer();
