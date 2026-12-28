/**
 * PAN-6605: the merge, forge approve and forge merge doors accept a Rally id (`US100`), and still
 * refuse a text that is no issue id. Everything behind the doors is a stub.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  forgeMergeGate: vi.fn(),
  getCurrentMerge: vi.fn((_key: string): string | null => null),
  enqueueMerge: vi.fn((_key: string, _issueId: string) => 1),
  issuePrefix: undefined as string | undefined,
}));

vi.mock('../../../../../lib/agents.js', () => ({ getAgentState: vi.fn(), messageAgent: vi.fn(), spawnAgent: vi.fn() }));
vi.mock('../../../../../lib/overdeck/merge.js', () => ({
  dequeueMerge: vi.fn(() => null),
  enqueueMerge: mocks.enqueueMerge,
  getAllActiveQueues: vi.fn(() => []),
  getCurrentMerge: mocks.getCurrentMerge,
  markMergeProcessing: vi.fn(),
}));
vi.mock('../../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects.js')>()),
  resolveProjectFromIssueSync: () => ({ projectKey: 'Shop', projectName: 'Shop', projectPath: '/project' }),
  getProjectSync: () => ({ name: 'Shop', path: '/project', issue_prefix: mocks.issuePrefix }),
}));
vi.mock('../../../services/derived-issue-state.js', () => ({
  getDerivedIssueState: vi.fn(async (issueId: string) => ({ issueId, state: 'ready', pr: { url: 'https://github.com/acme/shop/pull/1', number: 1 } })),
}));
vi.mock('../../workspaces.js', () => ({
  completePendingOperation: vi.fn(),
  getPendingOperation: vi.fn(() => null),
  getProjectPath: vi.fn(() => '/project'),
  getWorkspaceInfoForIssue: vi.fn(() => ({ isRemote: false, localPath: '/workspace' })),
  readJsonBody: Effect.succeed({}),
  setPendingOperation: vi.fn(),
}));
vi.mock('../merge-strike.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../merge-strike.js')>()),
  forgeMergeGate: mocks.forgeMergeGate,
  normalMergeEligibility: vi.fn(() => null),
}));
vi.mock('../../dashboard-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../dashboard-auth.js')>()),
  rejectUnsafeDashboardMutationRequest: () => null,
  resolveRequestCredential: () => null,
}));
vi.mock('../../../services/merge-queue-service.js', () => ({
  setMergeQueueAdvanceHandler: vi.fn(),
  setMergeRun: vi.fn(),
  getMergeRun: () => null,
  clearMergeRun: vi.fn(),
}));
vi.mock('../../../../../lib/merge-set.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/merge-set.js')>()),
  requiresMergeSet: () => false,
  getMergeSet: () => null,
}));

import { EventStoreService } from '../../../services/domain-services.js';
import { mergeOpsRouteLayer } from '../merge-ops.js';

async function post(issueId: string, door: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost/api/issues/${encodeURIComponent(issueId)}/${door}`, { method: 'POST' }));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(mergeOpsRouteLayer), (app) => app.pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(EventStoreService, { append: () => Effect.void } as never),
      )),
    ) as Effect.Effect<{ status: number; body: unknown }>,
  );
  const bytes = (response.body as { body?: Uint8Array } | null)?.body;
  return { status: response.status, body: JSON.parse(bytes ? new TextDecoder().decode(bytes) : '{}') as Record<string, unknown> };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getCurrentMerge.mockReturnValue(null);
  mocks.issuePrefix = undefined;
  mocks.forgeMergeGate.mockResolvedValue({ refusal: { success: false, statusCode: 409, error: 'not approved' } });
});

describe('the merge doors and a Rally id (PAN-6605)', () => {
  it('lets US100 through to the merge gate', async () => {
    await expect(post('US100', 'merge')).resolves.toMatchObject({ status: 409, body: { error: 'not approved' } });
    expect(mocks.forgeMergeGate).toHaveBeenCalledWith('US100', expect.objectContaining({ kind: 'normal' }));
  });

  // The second key is what `spanningMergeSlotKeys` uses for a project that has an issue_prefix.
  it.each([[undefined, 'shop'], ['US', 'us']])('queues DE100 behind US100 of the same project (issue_prefix %s)', async (issuePrefix, key) => {
    mocks.issuePrefix = issuePrefix;
    mocks.forgeMergeGate.mockResolvedValue({ refusal: null, facts: { headSha: 'a'.repeat(40), url: null } });
    mocks.getCurrentMerge.mockImplementation((slot) => (slot === key ? 'US100' : null));

    await expect(post('DE100', 'merge')).resolves.toMatchObject({ status: 200, body: { outcome: 'queued' } });
    expect(mocks.enqueueMerge).toHaveBeenCalledWith(key, 'DE100');
  });

  it.each(['forge-approve', 'forge-merge'])('lets US100 through %s', async (door) => {
    await expect(post('US100', door)).resolves.toEqual({ status: 404, body: { error: 'No merge set found for US100' } });
  });

  it.each(['merge', 'forge-approve', 'forge-merge'])('still refuses a text that is no issue id at %s', async (door) => {
    for (const id of ['us100;x', 'US100-', 'US100abc']) expect((await post(id, door)).status).toBe(400);
  });
});
