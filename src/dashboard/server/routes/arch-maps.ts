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
 * `GET /api/projects/:projectKey/map-impact?map=&issue=&plan=&range=&repo=&since=`
 * (scope `read:state`) answers `MapImpactResponse`: the impact result with an
 * `open` target on every change (D-5, `open-targets.ts`). `issue`, `plan` and
 * `range` repeat; `map`, `repo` and `since` are single; an empty value is
 * absent (D-8). At most 10 issues, 5 plans and 5 ranges, each value at most
 * 1024 characters (NFR-3). A `plan` must resolve, after symlinks, to a regular
 * file of at most 2 MiB inside the project directory (FR-6). The inputs go
 * through `buildImpactRequest`, the same builder `pan map impact` uses, so the
 * route's boxes match the CLI's for the same map and inputs (FR-9). Nothing is
 * cached, polled or fetched ahead (NFR-2).
 *
 * Errors (D-7): `404 unknown-project` for an unregistered key; `400
 * invalid-input` with `errors` for every query problem; `404 map-unavailable`
 * with `errors` when a map cannot be loaded; `500 maps-list-failed` /
 * `map-show-failed` / `map-impact-failed` for anything thrown.
 *
 * Each handler calls the per-route dashboard guard before any read, because
 * the remote request gate lets loopback peers through without a credential
 * (the PAN-6515 pattern). A failed read logs only `[arch-maps] <route> failed
 * for <projectKey>`, never the cause's message. Isolated agent tokens are
 * refused (the routes are not on the isolated GET allowlist, D-6).
 */
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import type { ArchMapListResponse, ArchMapShowResponse, ImpactResult } from '@overdeck/contracts';

import { computeImpact } from '../../../lib/arch-map/impact.js';
import type { ImpactRequest } from '../../../lib/arch-map/impact.js';
import { attachOpenTargets } from '../../../lib/arch-map/open-targets.js';
import type { OpenRoots } from '../../../lib/arch-map/open-targets.js';
import { buildImpactRequest } from '../../../lib/arch-map/request.js';
import type { ImpactQuery } from '../../../lib/arch-map/request.js';
import { listArchMaps, loadArchMap } from '../../../lib/arch-map/store.js';
import type { ArchMapContext } from '../../../lib/arch-map/validate.js';
import { resolvePlanHome } from '../../../lib/pan-dir/paths.js';
import { computeWorkspaceRepoRoots, resolveConfiguredRepos } from '../../../lib/project-repos.js';
import { getProjectSync } from '../../../lib/projects.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import { canonicalPathAsync, isWithin } from '../../../lib/projects/path-containment.js';
import { jsonResponse } from '../http-helpers.js';
import { resolveExplorerRoot } from '../services/explorer/roots.js';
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

export const MAP_IMPACT_LIMITS = { issue: 10, plan: 5, range: 5, valueLength: 1024 } as const;
export const MAX_PLAN_BYTES = 2 * 1024 * 1024;

/** FR-6: the canonical path of a plan parameter inside the project, or an error string. */
export async function resolvePlanParam(projectPath: string, raw: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> {
  const label = `plan ${JSON.stringify(raw)}`;
  if (raw === '') return { ok: false, error: 'plan value is empty' };
  const projectCanonical = await canonicalPathAsync(projectPath);
  const planCanonical = await canonicalPathAsync(isAbsolute(raw) ? raw : resolve(projectPath, raw));
  if (!isWithin(projectCanonical, planCanonical)) return { ok: false, error: `${label} is outside the project directory` };
  let size: number;
  try {
    const info = await stat(planCanonical);
    if (!info.isFile()) return { ok: false, error: `${label} is not a file` };
    size = info.size;
  } catch {
    return { ok: false, error: `${label} is not a file` };
  }
  if (size > MAX_PLAN_BYTES) return { ok: false, error: `${label} is larger than 2 MiB` };
  return { ok: true, path: planCanonical };
}

export interface MapImpactRouteDeps extends ArchMapsRouteDeps {
  build(query: ImpactQuery): ReturnType<typeof buildImpactRequest>;
  compute(request: ImpactRequest): Promise<ImpactResult>;
  /** resolveExplorerRoot(id).absPath, or null when it throws. */
  rootDir(rootId: string): Promise<string | null>;
}

const defaultImpactDeps: MapImpactRouteDeps = {
  ...defaultArchMapsDeps,
  build: buildImpactRequest,
  compute: computeImpact,
  rootDir: async (rootId) => {
    try {
      return (await resolveExplorerRoot(rootId)).absPath;
    } catch {
      return null;
    }
  },
};

function invalidInput(errors: string[]): HttpServerResponse.HttpServerResponse {
  return jsonResponse({ error: 'invalid-input', errors }, { status: 400 });
}

/** D-8: repeated parameters drop empty values; a single parameter's empty value is null. */
function readImpactParams(params: URLSearchParams) {
  const many = (name: string): string[] => params.getAll(name).filter((value) => value !== '');
  const one = (name: string): string | null => params.get(name) || null;
  return { issues: many('issue'), plans: many('plan'), ranges: many('range'), map: one('map'), repo: one('repo'), since: one('since') };
}

/** NFR-3: one error per parameter over its count cap or with a value over the length cap. */
function capErrors(values: { issue: string[]; plan: string[]; range: string[]; single: Record<string, string | null> }): string[] {
  const errors: string[] = [];
  for (const name of ['issue', 'plan', 'range'] as const) {
    const list = values[name];
    if (list.length > MAP_IMPACT_LIMITS[name]) errors.push(`${name} takes at most ${MAP_IMPACT_LIMITS[name]} values`);
    if (list.some((value) => value.length > MAP_IMPACT_LIMITS.valueLength)) {
      errors.push(`${name} values are at most ${MAP_IMPACT_LIMITS.valueLength} characters`);
    }
  }
  for (const [name, value] of Object.entries(values.single)) {
    if (value !== null && value.length > MAP_IMPACT_LIMITS.valueLength) {
      errors.push(`${name} is at most ${MAP_IMPACT_LIMITS.valueLength} characters`);
    }
  }
  return errors;
}

/** D-5 roots: the project's explorer root, and each requested issue's workspace root with its canonical repo directories. */
async function openRootsFor(
  projectKey: string,
  project: { path: string; config: ProjectConfig },
  issues: readonly string[],
  rootDir: MapImpactRouteDeps['rootDir'],
): Promise<OpenRoots> {
  const issueRoots = new Map<string, { root: string; repoDirs: ReadonlyMap<string, string> }>();
  for (const issueId of issues) {
    const root = await rootDir(`issue:${issueId}`);
    if (root === null) continue;
    const repos = resolveConfiguredRepos(projectKey, project.path, project.config, issueId);
    const repoDirs = new Map<string, string>();
    for (const entry of computeWorkspaceRepoRoots(repos, issueId, root)) {
      if (!entry.degradedPolyrepo) repoDirs.set(entry.repoKey, await canonicalPathAsync(entry.dir));
    }
    issueRoots.set(issueId, { root, repoDirs });
  }
  return { projectKey, projectRoot: await rootDir(`project:${projectKey}`), issues: issueRoots };
}

export async function handleMapImpact(
  projectKey: string,
  params: URLSearchParams,
  overrides: Partial<MapImpactRouteDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultImpactDeps, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  const project = deps.project(projectKey);
  if (!project) return unknownProject();

  const input = readImpactParams(params);
  const caps = capErrors({
    issue: input.issues,
    plan: input.plans,
    range: input.ranges,
    single: { map: input.map, repo: input.repo, since: input.since },
  });
  if (caps.length > 0) return invalidInput(caps);

  const plans: string[] = [];
  const planErrors: string[] = [];
  for (const raw of input.plans) {
    const resolved = await resolvePlanParam(project.path, raw);
    if (resolved.ok) plans.push(resolved.path);
    else planErrors.push(resolved.error);
  }
  if (planErrors.length > 0) return invalidInput(planErrors);

  try {
    const built = await deps.build({
      projectKey,
      planHome: deps.planHome(project.path),
      map: { name: input.map },
      issues: input.issues,
      plans,
      ranges: input.ranges,
      repo: input.repo,
      since: input.since,
    });
    if (!built.ok) {
      if (built.error.kind === 'unknown-project') return unknownProject();
      if (built.error.kind === 'invalid-input') return invalidInput(built.error.errors);
      return jsonResponse({ error: 'map-unavailable', errors: built.error.errors }, { status: 404 });
    }
    const result = await deps.compute(built.request);
    const roots = await openRootsFor(projectKey, project, built.request.issues, deps.rootDir);
    return jsonResponse(await attachOpenTargets(result, roots));
  } catch {
    return routeFailed('map-impact', projectKey);
  }
}

const mapImpactRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/map-impact',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const search = new URL(request.url, 'http://local').searchParams;
      return yield* Effect.promise(() =>
        handleMapImpact(params['projectKey'] ?? '', search, { authorize: () => rejectUnauthorizedDashboardRequest(request) }),
      );
    }),
  ),
);

export const archMapsRouteLayer = Layer.mergeAll(archMapListRoute, archMapShowRoute, mapImpactRoute);
