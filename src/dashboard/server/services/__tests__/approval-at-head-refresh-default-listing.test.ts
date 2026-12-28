/**
 * PAN-5789 WI-6: with no `listOpenPullRequests` dep, the approval refresher's
 * default listing reads every forge. #5792: GitLab rows are judged by their
 * own facts read, since their listing row has no approval or pipeline.
 * Isolated from `approval-at-head-refresh.test.ts` because it mocks the
 * server's `derived-issue-state.js` adapter, which that file's fixtures
 * never touch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listOpenPullRequestsForProject: vi.fn(async () => []),
}));

vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  listProjectsSync: () => ['resting', 'awake'].map((key) => ({ key, config: { name: key, path: `/repos/${key}` } })),
}));
vi.mock('../derived-issue-state.js', () => ({
  listOpenPullRequestsForProject: mocks.listOpenPullRequestsForProject,
}));

import { resetApprovalAtHeadRefresh, runApprovalAtHeadRefreshTick } from '../approval-at-head-refresh.js';
import { NOTHING_RESTS, setResting } from '../../../../lib/projects/resting.js';

beforeEach(() => {
  mocks.listOpenPullRequestsForProject.mockClear();
  resetApprovalAtHeadRefresh();
});

describe('runApprovalAtHeadRefreshTick — default listing (ac3, PAN-5789 WI-6)', () => {
  it("calls listOpenPullRequestsForProject('/p') for every forge (#5792)", async () => {
    await runApprovalAtHeadRefreshTick({ listProjectPaths: () => ['/p'], evaluateGate: async () => undefined });

    expect(mocks.listOpenPullRequestsForProject).toHaveBeenCalledWith('/p');
  });
});

it('reads the projects that do not rest (PAN-7684)', async () => {
  setResting({ projects: ['resting'], repositories: [], linear: false }, 24 * 60 * 60_000);
  try {
    await runApprovalAtHeadRefreshTick({ evaluateGate: async () => undefined });
    expect(mocks.listOpenPullRequestsForProject.mock.calls).toEqual([['/repos/awake']]);
  } finally {
    setResting(NOTHING_RESTS, 0);
  }
});
