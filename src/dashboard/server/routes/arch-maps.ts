/**
 * PAN-6711: architecture map routes (PAN-6658 maps, served to the dashboard).
 *
 * `GET /api/projects/:projectKey/maps` (scope `read:state`) answers
 * `ArchMapListResponse`: the summaries of the maps in the project's plan home
 * (`resolvePlanHome(project.path)`, D-3) and the default map name, computed by
 * PAN-6658's own default rule (`loadArchMap(planHome, null)`, D-4).
 *
 * `GET /api/projects/:projectKey/maps/:mapName` (scope `read:state`) answers
 * `ArchMapShowResponse`: one validated map (repo keys filled in) and its file.
 * The name is checked by `loadArchMap` before it becomes a path.
 *
 * Errors (D-7): `404 unknown-project` for an unregistered key;
 * `404 map-unavailable` with `errors` when a map cannot be loaded; `500
 * maps-list-failed` / `map-show-failed` for anything thrown.
 *
 * Each handler calls the per-route dashboard guard before any read, because
 * the remote request gate lets loopback peers through without a credential
 * (the PAN-6515 pattern). A failed read logs only `[arch-maps] <route> failed
 * for <projectKey>`, never the cause's message. Isolated agent tokens are
 * refused (the routes are not on the isolated GET allowlist, D-6).
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import type { ArchMapListResponse, ArchMapShowResponse } from '@overdeck/contracts';

import { listArchMaps, loadArchMap } from '../../../lib/arch-map/store.js';
import type { ArchMapContext } from '../../../lib/arch-map/validate.js';
import { resolvePlanHome } from '../../../lib/pan-dir/paths.js';
import { resolveConfiguredRepos } from '../../../lib/project-repos.js';
import { getProjectSync } from '../../../lib/projects.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export interface ArchMapsRouteDeps {
  /** The per-route dashboard guard, run before any read; the route passes the real one. */
  authorize(): HttpServerResponse.HttpServerResponse | null;
  project(projectKey: string): { path: string; config: ProjectConfig } | null;
  /** resolvePlanHome */
  planHome(projectPath: string): string;
  repoKeys(projectKey: string, projectPath: string, config: ProjectConfig): string[];
}

export const defaultArchMapsDeps: ArchMapsRouteDeps = {
  authorize: () => null,
  project: (projectKey) => {
    const config = getProjectSync(projectKey);
    return config ? { path: config.path, config } : null;
  },
  planHome: resolvePlanHome,
  repoKeys: (projectKey, projectPath, config) =>
    resolveConfiguredRepos(projectKey, projectPath, config, 'map-0').map((repo) => repo.repoKey),
};

export function unknownProject(): HttpServerResponse.HttpServerResponse {
  return jsonResponse({ error: 'unknown-project' }, { status: 404 });
}

export function routeFailed(route: string, projectKey: string): HttpServerResponse.HttpServerResponse {
  console.error(`[arch-maps] ${route} failed for ${projectKey}`);
  return jsonResponse({ error: `${route}-failed` }, { status: 500 });
}

export async function handleArchMapList(
  projectKey: string,
  overrides: Partial<ArchMapsRouteDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultArchMapsDeps, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  const project = deps.project(projectKey);
  if (!project) return unknownProject();
  try {
    const planHome = deps.planHome(project.path);
    const ctx: ArchMapContext = { repoKeys: deps.repoKeys(projectKey, project.path, project.config) };
    const maps = await listArchMaps(planHome, ctx);
    const fallback = await loadArchMap(planHome, null, ctx);
    const response: ArchMapListResponse = { projectKey, maps, defaultMap: fallback.ok ? fallback.map.name : null };
    return jsonResponse(response);
  } catch {
    return routeFailed('maps-list', projectKey);
  }
}

export async function handleArchMapShow(
  projectKey: string,
  mapName: string,
  overrides: Partial<ArchMapsRouteDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultArchMapsDeps, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  const project = deps.project(projectKey);
  if (!project) return unknownProject();
  try {
    const ctx: ArchMapContext = { repoKeys: deps.repoKeys(projectKey, project.path, project.config) };
    const loaded = await loadArchMap(deps.planHome(project.path), mapName, ctx);
    if (!loaded.ok) return jsonResponse({ error: 'map-unavailable', errors: loaded.errors }, { status: 404 });
    const response: ArchMapShowResponse = { projectKey, map: loaded.map, file: loaded.file };
    return jsonResponse(response);
  } catch {
    return routeFailed('map-show', projectKey);
  }
}

const archMapListRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/maps',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleArchMapList(params['projectKey'] ?? '', { authorize: () => rejectUnauthorizedDashboardRequest(request) }),
      );
    }),
  ),
);

const archMapShowRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/maps/:mapName',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      return yield* Effect.promise(() =>
        handleArchMapShow(params['projectKey'] ?? '', params['mapName'] ?? '', {
          authorize: () => rejectUnauthorizedDashboardRequest(request),
        }),
      );
    }),
  ),
);

export const archMapsRouteLayer = Layer.mergeAll(archMapListRoute, archMapShowRoute);
