/** PAN-7108: per-project status_owner endpoints (GET/POST) — who writes the ticket's status. */

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { httpHandler } from './http-handler.js';
import { jsonResponse } from '../http-helpers.js';
import { trackerConflict } from '../../../lib/project-tracker-type.js';
import { getProjectSync } from '../../../lib/projects.js';
import {
  projectStatusOwner,
  projectStatusOwnerTracker,
  setProjectStatusOwner,
  StatusOwnerUnsupportedError,
} from '../../../lib/tracker/status-owner.js';
import { readProjectJsonBody } from './projects.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';

// ─── Route: GET /api/projects/:projectKey/status-owner ────────────────
const getProjectStatusOwnerRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/status-owner',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const key = params['projectKey'] ?? '';
    const project = getProjectSync(key);
    if (!project) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    return jsonResponse({
      value: projectStatusOwner(key, project),
      tracker: projectStatusOwnerTracker(key, project),
      ...(trackerConflict(project) ? { issuesOnGitHub: project.github_repo } : {}), // PAN-7293
    });
  })),
);

// ─── Route: POST /api/projects/:projectKey/status-owner ────────────────
const postProjectStatusOwnerRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/status-owner',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const params = yield* HttpRouter.params;
    const key = params['projectKey'] ?? '';
    const project = getProjectSync(key);
    if (!project) return jsonResponse({ error: 'Project not found' }, { status: 404 });
    const body = (yield* readProjectJsonBody) as { value?: unknown } | null;
    const v = body?.value;
    if (v !== 'overdeck' && v !== 'tracker') {
      return jsonResponse({ error: "value must be 'overdeck' or 'tracker'" }, { status: 400 });
    }
    return yield* Effect.promise(async () => {
      try {
        await setProjectStatusOwner(key, v);
      } catch (error) {
        if (error instanceof StatusOwnerUnsupportedError) {
          return jsonResponse({ error: error.message }, { status: 409 });
        }
        throw error;
      }
      const saved = getProjectSync(key) ?? project;
      return jsonResponse({
        value: v,
        tracker: projectStatusOwnerTracker(key, saved),
        ...(trackerConflict(saved) ? { issuesOnGitHub: saved.github_repo } : {}),
      });
    });
  })),
);

export const projectsStatusOwnerRouteLayer = Layer.mergeAll(
  getProjectStatusOwnerRoute,
  postProjectStatusOwnerRoute,
);

export default projectsStatusOwnerRouteLayer;
