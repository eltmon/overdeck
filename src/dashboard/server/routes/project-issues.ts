/**
 * PAN-6887: the routes behind the Start an issue dialog.
 *
 * `POST /api/projects/:projectKey/issues` with JSON `{ title, description? }`
 * (scope `approve`) creates one issue in the project's own tracker and answers
 * `{ issueId, url }`. Paired phones hold `approve` and act for a person, so they
 * may use it. Of the agents, only the one of a conversation holds `approve`, and
 * the route takes its token as well.
 *
 * Errors: 400 `invalid-body`, `invalid-title` or `invalid-description`; 404
 * `unknown-project`; 409 with the reason the tracker is not usable; 502
 * `create-failed` when the tracker refused, so nothing was created; 504
 * `create-uncertain` when the issue may exist. The client must not repeat a 504
 * by itself.
 *
 * `GET /api/projects/:projectKey/issue-tracker` (scope `read:state`) answers a
 * `ProjectIssueTrackerView`, or 404 `unknown-project`. It never writes.
 *
 * `POST /api/projects/:projectKey/issue-tracker` with JSON `{ githubRepo }`
 * (scope `approve`) accepts the GitHub offer of that view, saves `github_repo`
 * and answers the new view. The server reads the repository from the origin
 * again: 409 `origin-changed` when it is not the one the person saw, and 409
 * `not-offered` when the project no longer qualifies.
 *
 * Each handler runs the dashboard guard itself, because the remote request gate
 * lets loopback peers through without a credential (the PAN-6515 pattern).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/http';
import { PROJECT_ISSUE_DESCRIPTION_MAX_CHARS, PROJECT_ISSUE_TITLE_MAX_CHARS } from '@overdeck/contracts';

import { jsonResponse } from '../http-helpers.js';
import { connectProjectToGithub, createProjectIssue, readProjectIssueTracker } from '../services/project-issues.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

type CreateInput = { title: string; description?: string };

/** The create request in its stored form, or the error code of the first bad field. */
function parseCreateInput(body: unknown): CreateInput | 'invalid-body' | 'invalid-title' | 'invalid-description' {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return 'invalid-body';
  const { title: rawTitle, description } = body as Record<string, unknown>;
  const title = typeof rawTitle === 'string' ? rawTitle.trim().replace(/\s+/g, ' ') : '';
  if (title.length < 1 || title.length > PROJECT_ISSUE_TITLE_MAX_CHARS) return 'invalid-title';
  if (description === undefined || description === '') return { title };
  if (typeof description !== 'string' || description.length > PROJECT_ISSUE_DESCRIPTION_MAX_CHARS) return 'invalid-description';
  return { title, description };
}

export async function handleCreateProjectIssue(
  projectKey: string,
  body: unknown,
  create: (projectKey: string, input: CreateInput) => ReturnType<typeof createProjectIssue> = createProjectIssue,
): Promise<HttpServerResponse.HttpServerResponse> {
  const input = parseCreateInput(body);
  if (typeof input === 'string') return jsonResponse({ error: input }, { status: 400 });
  const result = await create(projectKey, input);
  switch (result.kind) {
    case 'created':
      return jsonResponse(result.response);
    case 'unknown-project':
      return jsonResponse({ error: 'unknown-project' }, { status: 404 });
    case 'unusable-tracker':
      return jsonResponse({ error: result.reason }, { status: 409 });
    case 'failed':
      return result.definitive
        ? jsonResponse({ error: 'create-failed', message: result.message }, { status: 502 })
        : jsonResponse({ error: 'create-uncertain', message: result.message }, { status: 504 });
  }
}

/** The JSON body, or null when it is missing or not JSON. */
const readJsonBody = (request: HttpServerRequest.HttpServerRequest) =>
  request.text.pipe(
    Effect.orElseSucceed(() => ''),
    Effect.map((text): unknown => {
      try {
        return JSON.parse(text);
      } catch {
        return null;
      }
    }),
  );

const createProjectIssueRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/issues',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      const body = yield* readJsonBody(request);
      return yield* Effect.promise(() => handleCreateProjectIssue(params['projectKey'] ?? '', body));
    }),
  ),
);

const readIssueTrackerRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/issue-tracker',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return authError;
      const view = yield* Effect.promise(() => readProjectIssueTracker(params['projectKey'] ?? ''));
      return view ? jsonResponse(view) : jsonResponse({ error: 'unknown-project' }, { status: 404 });
    }),
  ),
);

async function handleConnectIssueTracker(projectKey: string, body: unknown): Promise<HttpServerResponse.HttpServerResponse> {
  const githubRepo = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)['githubRepo'] : undefined;
  if (typeof githubRepo !== 'string') return jsonResponse({ error: 'invalid-body' }, { status: 400 });
  const result = await connectProjectToGithub(projectKey, githubRepo);
  if (result.kind === 'connected') return jsonResponse(result.view);
  return jsonResponse({ error: result.kind }, { status: result.kind === 'unknown-project' ? 404 : 409 });
}

const connectIssueTrackerRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/issue-tracker',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      const body = yield* readJsonBody(request);
      return yield* Effect.promise(() => handleConnectIssueTracker(params['projectKey'] ?? '', body));
    }),
  ),
);

export const projectIssuesRouteLayer = Layer.mergeAll(createProjectIssueRoute, readIssueTrackerRoute, connectIssueTrackerRoute);
