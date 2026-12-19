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
 * `GET …/timelapse/export.html` on either target answers the same data as a
 * self-contained HTML page (PRD D15): `renderStandalonePage` with the player
 * bundle inlined, as an attachment. The export drops the hidden click-through
 * attribute keys (`sessionId`, `conversation`) and every track `href`, which
 * would be dead links on `file://`. A target that is still building answers
 * 202 like the data route.
 *
 * Scope `read:costs`: the data carries daily spend. Each handler calls the
 * per-route dashboard guard first, because the remote request gate lets
 * loopback peers through without a credential (the PAN-6515 pattern).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import type { TimelapseBuildResponse } from '@overdeck/contracts';
import type { PackedTimelapseData } from '@overdeck/timelapse';
import { renderStandalonePage } from '@overdeck/timelapse/node';

import { readTimelapsePlayer } from '../../../lib/timelapse/player-asset.js';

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

export interface TimelapseExportDeps extends TimelapseRouteDeps {
  readPlayer(): Promise<string>;
}

/** Attribute keys that only drive dashboard click-through. */
const HIDDEN_ATTRIBUTE_KEYS = ['sessionId', 'conversation'];

/** A copy of `data` without the hidden attribute keys and without track links. */
export function exportableData(data: PackedTimelapseData): PackedTimelapseData {
  const copy: PackedTimelapseData = { ...data };
  if (data.attributes) {
    copy.attributes = Object.fromEntries(
      Object.entries(data.attributes).map(([sha, values]) => [
        sha,
        Object.fromEntries(Object.entries(values).filter(([key]) => !HIDDEN_ATTRIBUTE_KEYS.includes(key))),
      ]),
    );
  }
  if (data.tracks) {
    copy.tracks = data.tracks.map((track) => ({
      ...track,
      points: track.points.map(({ href: _href, ...point }) => point),
    }));
  }
  return copy;
}

function exportFileName(target: TimelapseTarget): string {
  const name = target.kind === 'project' ? target.projectKey : target.workspaceId;
  return `${name.replace(/[^A-Za-z0-9._-]+/g, '-') || 'codebase'}-timelapse.html`;
}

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

export async function handleTimelapseExport(
  target: TimelapseTarget,
  overrides: Partial<TimelapseExportDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps: TimelapseExportDeps = { ...defaultDeps, readPlayer: readTimelapsePlayer, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  const result = await readTimelapse(deps, target);
  if (result.status !== 'ready') return nonReadyResponse(result);
  let playerJs: string;
  try {
    playerJs = await deps.readPlayer();
  } catch (error) {
    return jsonResponse({ status: 'failed', error: error instanceof Error ? error.message : String(error) }, { status: 500 });
  }
  const data = exportableData(result.data);
  const html = renderStandalonePage({ data, playerJs, title: data.meta?.title ? `${data.meta.title} timelapse` : undefined });
  return HttpServerResponse.text(html, {
    status: 200,
    contentType: 'text/html; charset=utf-8',
    headers: { 'Content-Disposition': `attachment; filename="${exportFileName(target)}"` },
  });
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

const projectTimelapseExportRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/timelapse/export.html',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleTimelapseExport(
          { kind: 'project', projectKey: params['projectKey'] ?? '' },
          { authorize: () => rejectUnauthorizedDashboardRequest(request) },
        ),
      );
    }),
  ),
);

const workspaceTimelapseExportRoute = HttpRouter.add(
  'GET',
  '/api/workspace-registry/:id/timelapse/export.html',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleTimelapseExport(
          { kind: 'workspace', workspaceId: params['id'] ?? '' },
          { authorize: () => rejectUnauthorizedDashboardRequest(request) },
        ),
      );
    }),
  ),
);

export const timelapseRouteLayer = Layer.mergeAll(
  projectTimelapseRoute,
  workspaceTimelapseRoute,
  projectTimelapseExportRoute,
  workspaceTimelapseExportRoute,
);
