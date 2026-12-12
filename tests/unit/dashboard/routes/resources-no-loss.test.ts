import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockListAgentStates = vi.hoisted(() => vi.fn(() => []));
const mockListSessions = vi.hoisted(() => vi.fn(() => []));

vi.mock('../../../../src/lib/agents.js', () => ({
  listAgentStates: mockListAgentStates,
}));

vi.mock('../../../../src/lib/tmux.js', () => ({
  // PAN-3917 (W6): the backend inventory's tmux fallback reads the pane list
  // synchronously; these tests have no tmux server, so it reads as empty.
  listSessionsSync: () => [],
  listPaneValuesSync: () => [],
  listSessions: () => Effect.succeed(mockListSessions()),
  // PAN-6441: the tmux adapter's list() reads every pane in one list-panes -a.
  listAllPaneRecords: () => Effect.sync(() => mockListSessions().map((session: { name: string }, index: number) => (
    { sessionName: session.name, panePid: 1000 + index, paneDead: false, paneDeadStatus: null }
  ))),
  listPaneValues: async () => [],
}));

vi.mock('../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus: async () => ({
    sessionNames: new Set(mockListSessions().map((session: { name: string }) => session.name)),
    processesByPid: new Map(),
  }),
  getRuntimeCensusSnapshot: () => null,
  panePidsForSession: () => [],
}));

import {
  getResourcesEffect,
  getResourcesSnapshotEffect,
  refreshResourcesSnapshot,
  resetResourcesSnapshotForTests,
  resourcesRouteLayer,
} from '../../../../src/dashboard/server/routes/resources.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = join(__dirname, '..', '..', '..', '..');

const RESOURCE_ROUTE_SURFACE_FILES = [
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'index.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'snapshot.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'history.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'containers.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'prune.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'reclaim.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'stack-verbs.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'teardown.ts'),
  join(WORKSPACE_ROOT, 'src', 'dashboard', 'server', 'routes', 'resources', 'actions.ts'),
] as const;

const EXPECTED_RESOURCE_ROUTES = [
  'GET /api/resources',
  'GET /api/resources/history/:range',
  'GET /api/resources/:containerId/history',
  'GET /api/resources/:containerId/details',
  'GET /api/resources/docker/container/:id/logs',
  'GET /api/resources/stacks/:issueId/teardown-estimate',
  'DELETE /api/resources/venvs/:issue',
  'POST /api/resources/docker/container/:id/pause',
  'POST /api/resources/docker/container/:id/restart',
  'POST /api/resources/docker/container/:id/start',
  'POST /api/resources/docker/container/:id/stop',
  'POST /api/resources/docker/container/:id/unpause',
  'POST /api/resources/stacks/:issueId/pause',
  'POST /api/resources/stacks/:issueId/start',
  'POST /api/resources/stacks/:issueId/stop',
  'POST /api/resources/stacks/:issueId/teardown',
  'POST /api/resources/actions/preview',
  'POST /api/resources/actions/execute',
  'POST /api/resources/docker/prune-containers',
  'POST /api/resources/docker/prune-volumes',
  'DELETE /api/resources/docker/container/:id',
  'DELETE /api/resources/docker/network/:name',
  'DELETE /api/resources/docker/volume/:name',
] as const;

function enumerateResourceRoutes(): Set<string> {
  const routes = new Set<string>();
  const routePattern = /HttpRouter\.add\(\s*\n?\s*['"`]([A-Z]+)['"`]\s*,\s*\n?\s*['"`]([^'"`\n]+)['"`]/gm;

  for (const file of RESOURCE_ROUTE_SURFACE_FILES) {
    if (!existsSync(file)) continue;
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(routePattern)) {
      routes.add(`${match[1]} ${match[2]}`);
    }
  }

  return routes;
}

async function readJsonBody(response: Awaited<ReturnType<typeof Effect.runPromise>>) {
  const raw = response.body as { body: Uint8Array } | null;
  const text = raw?.body ? new TextDecoder().decode(raw.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('PAN-2464 resources route no-loss audit', () => {
  beforeEach(() => resetResourcesSnapshotForTests());
  afterEach(() => resetResourcesSnapshotForTests());

  it('keeps the legacy resourcesRouteLayer export available', () => {
    expect(resourcesRouteLayer).toBeDefined();
  });

  it('keeps all 23 resources method/path registrations', () => {
    const liveRoutes = enumerateResourceRoutes();
    const expectedRoutes = new Set(EXPECTED_RESOURCE_ROUTES);

    const missing = EXPECTED_RESOURCE_ROUTES.filter((route) => !liveRoutes.has(route));
    const unexpected = [...liveRoutes]
      .filter((route) => route.includes('/api/resources'))
      .filter((route) => !expectedRoutes.has(route));

    expect(missing, [
      'PAN-2464 extends routes/resources without dropping endpoints.',
      'The following expected method/path registrations are missing:',
      ...missing.map((route) => `  missing: ${route}`),
    ].join('\n')).toEqual([]);

    expect(unexpected, [
      'PAN-2464 expected exactly the locked resources route surface.',
      'Add a no-loss entry before changing this endpoint set:',
      ...unexpected.map((route) => `  unexpected: ${route}`),
    ].join('\n')).toEqual([]);

    expect(liveRoutes).toHaveLength(23);
  });

  it('keeps the GET /api/resources payload field set stable', async () => {
    mockListAgentStates.mockReturnValue([]);
    mockListSessions.mockReturnValue([]);

    const response = await Effect.runPromise(getResourcesEffect());
    const body = await readJsonBody(response);

    expect(Object.keys(body).sort()).toEqual([
      'agents',
      'containers',
      'coreServices',
      'diskBreakdown',
      'forecast',
      'held',
      'hostProcesses',
      'hostVitals',
      'networks',
      'paid',
      'reclaimCandidates',
      'reclaimThresholdBytes',
      'reclaimTotals',
      'spawnGate',
      'stacks',
      'stoppedContainers',
      'updatedAt',
      'volumes',
    ]);
  });

  it('serves the last-good resources snapshot without rebuilding per request', async () => {
    mockListAgentStates.mockReturnValue([]);
    mockListSessions.mockReturnValue([]);
    await refreshResourcesSnapshot();
    mockListAgentStates.mockClear();
    mockListSessions.mockClear();

    const first = await readJsonBody(await Effect.runPromise(getResourcesSnapshotEffect()));
    const second = await readJsonBody(await Effect.runPromise(getResourcesSnapshotEffect()));

    expect(first.updatedAt).toEqual(second.updatedAt);
    expect(mockListAgentStates).not.toHaveBeenCalled();
    expect(mockListSessions).not.toHaveBeenCalled();
  });
});
