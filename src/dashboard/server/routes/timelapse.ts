/**
 * PAN-6669: the dashboard codebase timelapse routes (PRD D6, D7).
 *
 * `GET /api/projects/:projectKey/timelapse` (a registered project at its
 * default branch) and `GET /api/workspace-registry/:id/timelapse` (a
 * workspace checkout at its HEAD) answer from `services/timelapse-builds.ts`:
 * 200 `{ status: 'ready', headSha, forkT, data }` when the layers for the
 * current head exist, 202 `{ status: 'building', phase, startedAt }` while a
 * build runs (the client GETs again every second), 500 `{ status: 'failed' }`,
 * 404 `unknown-project` / `unknown-workspace` / `workspace-path-missing` and
 * 409 `not-a-git-repo`.
 *
 * Scope `read:costs`: the data carries daily spend. Each handler calls the
 * per-route dashboard guard first, because the remote request gate lets
 * loopback peers through without a credential (the PAN-6515 pattern).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import type { TimelapseBuildResponse } from '@overdeck/contracts';

import { getTimelapseBuildService, type TimelapseBuildResult, type TimelapseTarget } from '../services/timelapse-builds.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface TimelapseRouteDeps {
  /** The per-route dashboard guard, run before any read; the route passes the real one. */
  authorize(): HttpServerResponse.HttpServerResponse | null;
  get(target: TimelapseTarget): Promise<TimelapseBuildResult>;
}

const defaultDeps: TimelapseRouteDeps = {
  authorize: () => null,
  get: (target) => getTimelapseBuildService().get(target),
};

type NonReady = Exclude<TimelapseBuildResult, { status: 'ready' }>;

/** The HTTP answer for every result except ready. */
export function nonReadyResponse(result: NonReady): HttpServerResponse.HttpServerResponse {
  switch (result.status) {
    case 'building': {
      const body: TimelapseBuildResponse = { status: 'building', phase: result.phase, startedAt: result.startedAt };
      return jsonResponse(body, { status: 202 });
    }
    case 'failed': {
      const body: TimelapseBuildResponse = { status: 'failed', error: result.error };
      return jsonResponse(body, { status: 500 });
    }
    case 'not-found':
      return jsonResponse({ error: result.error }, { status: 404 });
    case 'not-git':
      return jsonResponse({ error: 'not-a-git-repo' }, { status: 409 });
  }
}

/** The build result for `target`; a thrown error reads as a failed build. */
export async function readTimelapse(deps: Pick<TimelapseRouteDeps, 'get'>, target: TimelapseTarget): Promise<TimelapseBuildResult> {
  try {
    return await deps.get(target);
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

export async function handleTimelapseRead(
  target: TimelapseTarget,
  overrides: Partial<TimelapseRouteDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultDeps, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  const result = await readTimelapse(deps, target);
  if (result.status !== 'ready') return nonReadyResponse(result);
  const body: TimelapseBuildResponse = { status: 'ready', headSha: result.headSha, forkT: result.forkT, data: result.data };
  return jsonResponse(body);
}

const projectTimelapseRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/timelapse',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleTimelapseRead(
          { kind: 'project', projectKey: params['projectKey'] ?? '' },
          { authorize: () => rejectUnauthorizedDashboardRequest(request) },
        ),
      );
    }),
  ),
);

const workspaceTimelapseRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry/:id/timelapse',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleTimelapseRead(
          { kind: 'workspace', workspaceId: params['id'] ?? '' },
          { authorize: () => rejectUnauthorizedDashboardRequest(request) },
        ),
      );
    }),
  ),
);

export const timelapseRouteLayer = Layer.mergeAll(projectTimelapseRoute, workspaceTimelapseRoute);
