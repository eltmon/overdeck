/** PAN-8036: forge approve says which repository was approved, which has no pull request, and which could not be read. */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ discover: vi.fn(), approve: vi.fn(async () => {}), activity: vi.fn() }));

vi.mock('../../../../../lib/agents.js', () => ({ getAgentState: vi.fn(), messageAgent: vi.fn(), spawnAgent: vi.fn() }));
vi.mock('../../../../../lib/git/folder-git.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/git/folder-git.js')>()),
  hostGitEnv: async () => ({}),
}));
vi.mock('../../../../../lib/forge.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/forge.js')>()),
  getForgeAdapter: () => ({ discoverArtifact: mocks.discover, approveReviewArtifact: mocks.approve }),
}));
vi.mock('../../../../../lib/activity-logger.js', () => ({ emitActivityEntry: mocks.activity, emitActivityTts: vi.fn() }));
vi.mock('../../../../../lib/merge-set.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/merge-set.js')>()),
  getMergeSet: () => ({
    issueId: 'PAN-1', projectPath: '/no-such-project', workspaceType: 'polyrepo',
    repos: ['api', 'web'].map((repoKey) => ({ repoKey, repoPath: `/no-such-project/${repoKey}`, forge: 'github', sourceBranch: 'feature/pan-1', repoMerge: 'pending' })),
  }),
  withRepoArtifactUrl: (set: unknown) => set,
  upsertMergeSet: vi.fn(),
}));

import { EventStoreService } from '../../../services/domain-services.js';
import { mergeOpsRouteLayer } from '../merge-ops.js';

async function approve(): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/issues/PAN-1/forge-approve', { method: 'POST' }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(mergeOpsRouteLayer), (app) => app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(EventStoreService, { append: () => Effect.void } as never),
      )),
    ) as Effect.Effect<{ status: number; body: unknown }>,
  );
  return { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as { body: Uint8Array }).body)) };
}

const FOUND = { url: 'https://github.com/acme/api/pull/12', id: '12' };
beforeEach(() => { mocks.discover.mockReset(); mocks.approve.mockClear(); mocks.activity.mockClear(); });

describe('POST /api/issues/:id/forge-approve', () => {
  it('a pull request that could not be read is no approval', async () => {
    mocks.discover.mockResolvedValueOnce(FOUND).mockRejectedValueOnce(new Error('HTTP 502'));
    expect(await approve()).toEqual({
      status: 207,
      body: { success: false, results: [{ repoKey: 'api', approved: true }, { repoKey: 'web', approved: false, error: 'Its pull request could not be read: HTTP 502' }] },
    });
    expect(mocks.approve).toHaveBeenCalledTimes(1);
  });

  it('a repository without a pull request does not hold the approval of the other one', async () => {
    mocks.discover.mockResolvedValueOnce(FOUND).mockResolvedValueOnce(null);
    expect(await approve()).toEqual({
      status: 200,
      body: { success: true, results: [{ repoKey: 'api', approved: true }, { repoKey: 'web', approved: false, noPullRequest: true }] },
    });
  });

  it('says that nothing was approved when no repository has a pull request', async () => {
    mocks.discover.mockResolvedValue(null);
    expect(await approve()).toMatchObject({ status: 207, body: { success: false } });
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(mocks.activity).not.toHaveBeenCalled();
  });
});
