/** PAN-8091: the tickets repository of a project (GET/POST). The rules and texts are in `lib/projects/issues-repo-setup.ts`. */

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { httpHandler } from './http-handler.js';
import { jsonResponse } from '../http-helpers.js';
import { getProjectSync } from '../../../lib/projects.js';
import { IssuesRepoRefusedError, issuesRepoView, setIssuesRepo } from '../../../lib/projects/issues-repo-setup.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { getProjectPipelineMembership } from '../services/pipeline-membership.js';
import { readProjectJsonBody } from './project-body.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';

// ─── Route: GET /api/projects/:projectKey/issues-repo ────────────────
const getProjectIssuesRepoRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/issues-repo',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const key = params['projectKey'] ?? '';
    const project = getProjectSync(key);
    if (!project) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    return jsonResponse(issuesRepoView(key, project));
  })),
);

// ─── Route: POST /api/projects/:projectKey/issues-repo ────────────────
const postProjectIssuesRepoRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/issues-repo',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const key = params['projectKey'] ?? '';
    const project = getProjectSync(key);
    if (!project) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    const value = ((yield* readProjectJsonBody) as { value?: unknown } | null)?.value;
    if (value !== null && typeof value !== 'string') {
      return jsonResponse({ error: 'value must be owner/repo or null' }, { status: 400 });
    }
    return yield* Effect.promise(async () => {
      try {
        const { view, warning } = await setIssuesRepo(key, value);
        if (view.value !== (project.issues_repo ?? null)) {
          getProjectPipelineMembership.invalidate(project.path);
          // A full read of every repository: the answer does not wait for it.
          void getSharedIssueService().invalidateTracker('github').catch((error: unknown) => {
            console.warn(`[projects-issues-repo] GitHub poll after a change of ${key} failed:`, error instanceof Error ? error.message : String(error));
          });
        }
        return jsonResponse({ ...view, warning });
      } catch (error) {
        if (error instanceof IssuesRepoRefusedError) return jsonResponse({ error: error.message }, { status: 409 });
        throw error;
      }
    });
  })),
);

export const projectsIssuesRepoRouteLayer = Layer.mergeAll(getProjectIssuesRepoRoute, postProjectIssuesRepoRoute);

export default projectsIssuesRepoRouteLayer;
