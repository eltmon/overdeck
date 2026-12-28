import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const routeMocks = vi.hoisted(() => ({
  getProjectSync: vi.fn(),
  readPipelineMembershipSnapshotsForProjects: vi.fn(),
  refreshMembershipSnapshotsForProjects: vi.fn(),
  rejectUnsafeDashboardMutationRequest: vi.fn(),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  getProjectSync: routeMocks.getProjectSync,
}));

vi.mock('../../../../src/dashboard/server/services/pipeline-membership.js', () => ({
  readPipelineMembershipSnapshotsForProjects: routeMocks.readPipelineMembershipSnapshotsForProjects,
  refreshMembershipSnapshotsForProjects: routeMocks.refreshMembershipSnapshotsForProjects,
}));

vi.mock('../../../../src/dashboard/server/routes/dashboard-auth.js', () => ({
  rejectUnsafeDashboardMutationRequest: routeMocks.rejectUnsafeDashboardMutationRequest,
}));

import { pipelineMembershipRouteLayer } from '../../../../src/dashboard/server/routes/pipeline-membership.js';
import { setDetailsPlan } from '../../../../src/dashboard/server/services/current-details-plan.js';
import type { DetailsPlan } from '../../../../src/dashboard/server/services/details-plan.js';

const project = {
  name: 'route-project',
  path: '/route-project',
  issue_prefix: 'PAN',
  github_repo: 'owner/repo',
};

function runMembershipRoute(path: string, init: RequestInit = {}) {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(pipelineMembershipRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
}

async function requestMembershipRoute(path: string, init: RequestInit = {}): Promise<{
  status: number;
  body: unknown;
}> {
  const response = await runMembershipRoute(path, init);
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

describe('pipeline membership routes', () => {
  beforeEach(() => {
    routeMocks.getProjectSync.mockReset().mockReturnValue(project);
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReset();
    routeMocks.refreshMembershipSnapshotsForProjects.mockReset().mockResolvedValue(undefined);
    routeMocks.rejectUnsafeDashboardMutationRequest.mockReset().mockReturnValue(null);
  });

  it('returns a typed unavailable body with HTTP 200 for a determined GET failure', async () => {
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{
      project,
      error: new Error('Workspace repo path is not a git repository: /route-project'),
      unavailableReason: 'repo_unavailable',
    }]);

    await expect(requestMembershipRoute('/api/pipeline/membership?project=route-project')).resolves.toEqual({
      status: 200,
      body: {
        status: 'unavailable',
        reason: 'repo_unavailable',
        message: 'Workspace repo path is not a git repository: /route-project',
        projectKey: 'route-project',
      },
    });
  });

  it('preserves the bare membership array for a healthy GET snapshot', async () => {
    const memberships = [{ issueId: 'PAN-1', inPipeline: true }];
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{ project, memberships }]);

    await expect(requestMembershipRoute('/api/pipeline/membership?project=route-project')).resolves.toEqual({
      status: 200,
      body: memberships,
    });
  });

  it('preserves the transient HTTP 503 response for a cold GET snapshot, typed as loading (PAN-3527)', async () => {
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{
      project,
      error: new Error('Pipeline membership snapshot is loading'),
    }]);

    await expect(requestMembershipRoute('/api/pipeline/membership?project=route-project')).resolves.toEqual({
      status: 503,
      body: {
        status: 'loading',
        code: 'snapshot_loading',
        error: 'Pipeline membership snapshot is loading',
        projectKey: 'route-project',
      },
    });
    const response = await runMembershipRoute('/api/pipeline/membership?project=route-project');
    expect(response.headers['retry-after']).toBe('5');
  });

  describe('with a check plan (PAN-7681)', () => {
    afterEach(() => { setDetailsPlan(null); });

    it.each([
      [true, 'Not read since the server started, because nothing is under way in this project. Open it in the dashboard to read it now.'],
      [false, 'Pipeline membership snapshot is loading'],
    ])('stays a 503 of the loading kind for a project that is not read on purpose: %s', async (deferred, error) => {
      setDetailsPlan({ isDeferred: ({ path }: { path: string }) => deferred && path === '/route-project' } as unknown as DetailsPlan);
      routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{ project, error: new Error('Pipeline membership snapshot is loading') }]);
      await expect(requestMembershipRoute('/api/pipeline/membership?project=route-project')).resolves.toEqual({
        status: 503, body: { status: 'loading', code: 'snapshot_loading', error, projectKey: 'route-project' },
      });
    });
  });

  it('PAN-3527: returns HTTP 503 with Retry-After when the forge did not answer on a cold GET', async () => {
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{
      project,
      error: new Error('Pipeline membership refresh failed: GitHub API rate limit exceeded'),
      unavailableReason: 'forge_transient',
    }]);

    await expect(requestMembershipRoute('/api/pipeline/membership?project=route-project')).resolves.toEqual({
      status: 503,
      body: {
        status: 'unavailable',
        reason: 'forge_transient',
        message: 'Pipeline membership refresh failed: GitHub API rate limit exceeded',
        error: 'Pipeline membership refresh failed: GitHub API rate limit exceeded',
        projectKey: 'route-project',
      },
    });
    const response = await runMembershipRoute('/api/pipeline/membership?project=route-project');
    expect(response.headers['retry-after']).toBe('30');
  });

  it('returns a typed unavailable body with HTTP 200 after a failed POST refresh', async () => {
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{
      project,
      error: new Error('GitHub App cannot access owner/repo'),
      unavailableReason: 'forge_unavailable',
    }]);

    await expect(requestMembershipRoute(
      '/api/pipeline/membership/refresh?project=route-project',
      { method: 'POST' },
    )).resolves.toEqual({
      status: 200,
      body: {
        status: 'unavailable',
        reason: 'forge_unavailable',
        message: 'GitHub App cannot access owner/repo',
        projectKey: 'route-project',
      },
    });
    expect(routeMocks.refreshMembershipSnapshotsForProjects).toHaveBeenCalledWith([project]);
  });

  it('PAN-3924: POST refresh returns the last-good array when the re-gather fails', async () => {
    // The service swallows the failed re-gather and keeps the last-good snapshot.
    routeMocks.readPipelineMembershipSnapshotsForProjects.mockReturnValue([{
      project,
      memberships: [{ issueId: 'PAN-9' }],
    }]);

    await expect(requestMembershipRoute(
      '/api/pipeline/membership/refresh?project=route-project',
      { method: 'POST' },
    )).resolves.toEqual({
      status: 200,
      body: [{ issueId: 'PAN-9' }],
    });
    expect(routeMocks.refreshMembershipSnapshotsForProjects).toHaveBeenCalledWith([project]);
  });
});
