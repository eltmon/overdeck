/** PAN-7515: a route records what it answered only when that is the whole answer; a part would hide a change from every other page. */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const served = vi.hoisted(() => vi.fn());
vi.mock('../../services/page-status-wake.js', async (importOriginal) => ({ ...(await importOriginal<object>()), servedPageAnswer: served }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listProjectsSync: () => [{ key: 'overdeck', config: { name: 'Overdeck', path: '/o' } }, { key: 'myn', config: { path: '/m' } }],
}));
vi.mock('../../services/session-trees-read.js', () => ({ readAllSessionTrees: async (keys: string[]) => keys.map((projectKey) => ({ projectKey, features: [] })) }));
vi.mock('../../../../lib/workspaces/resolver.js', async (importOriginal) => ({ ...(await importOriginal<object>()), listWorkspaces: () => [], listProjects: () => [] }));
vi.mock('../../../../lib/overdeck/issue-reads.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  readResourceAllocatedIssues: async (withScan: boolean, withKept: boolean) => (withScan ? { issues: [], scan: { complete: true, kept: withKept, projects: {} } } : []),
}));

import { ReadModelService } from '../../read-model.js';
import { issuesRouteLayer } from '../issues.js';
import { projectsRouteLayer } from '../projects.js';
import { workspaceRegistryRouteLayer } from '../workspace-registry.js';

const readModel = Layer.succeed(ReadModelService, { getSnapshot: Effect.succeed({ agents: [] }) } as never);

async function get(layer: Layer.Layer<never, never, never>, path: string): Promise<unknown> {
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3011${path}`, { headers: { origin: 'http://localhost:3011' } }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(layer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )).pipe(Effect.provide(readModel)) as Effect.Effect<unknown>) as { status: number; body: { body: Uint8Array } };
  expect(response.status).toBe(200);
  return JSON.parse(new TextDecoder().decode(response.body.body)) as unknown;
}
const recorded = () => served.mock.calls.map(([name, data]) => [name, (data as () => unknown)()] as unknown);

describe('what a route records as served (PAN-7515)', () => {
  beforeEach(() => { served.mockReset(); });

  it('is the session trees of all registered projects, in the order of the page', async () => {
    const body = await get(projectsRouteLayer as never, '/api/session-trees?projects=myn,Overdeck') as { trees: unknown };
    expect(body.trees).toEqual([{ projectKey: 'myn', features: [] }, { projectKey: 'Overdeck', features: [] }]);
    expect(recorded()).toEqual([['sessionTrees', body.trees]]);
  });

  it.each(['myn', '', 'myn,myn', 'myn,Overdeck,Other'])('is not the session trees of "%s"', async (projects) => {
    await get(projectsRouteLayer as never, `/api/session-trees?projects=${projects}`);
    expect(served).not.toHaveBeenCalled();
  });

  it('is the workspace list without a query', async () => {
    await get(workspaceRegistryRouteLayer as never, '/api/workspace-registry');
    expect(recorded()).toEqual([['workspaceRegistry', { workspaces: [] }]]);
    served.mockClear();
    await get(workspaceRegistryRouteLayer as never, '/api/workspace-registry?project=overdeck');
    await get(workspaceRegistryRouteLayer as never, '/api/workspace-registry?includeArchived=true');
    expect(served).not.toHaveBeenCalled();
  });

  it('is the issue rows with the scan and the kept rows, beside the registered projects', async () => {
    const answer = await get(issuesRouteLayer as never, '/api/issues/resource-allocated?scan=1&kept=1');
    expect(recorded()).toEqual([['deckProjects', { answer, registered: [expect.objectContaining({ key: 'overdeck' }), expect.objectContaining({ key: 'myn' })] }]]);
    served.mockClear();
    await get(issuesRouteLayer as never, '/api/issues/resource-allocated');
    await get(issuesRouteLayer as never, '/api/issues/resource-allocated?scan=1');
    expect(served).not.toHaveBeenCalled();
  });
});
