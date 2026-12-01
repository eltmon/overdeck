/**
 * PAN-5789 WI-6: with no `listOpenPullRequests` dep, the approval refresher's
 * default listing reads GitHub repos only (#5792) — a GitLab member's
 * approval comes from its own facts read (`ready-set.ts`), never this gate.
 * Isolated from `approval-at-head-refresh.test.ts` because it mocks the
 * server's `derived-issue-state.js` adapter, which that file's fixtures
 * never touch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listOpenPullRequestsForProject: vi.fn(async () => []),
}));

vi.mock('../derived-issue-state.js', () => ({
  listOpenPullRequestsForProject: mocks.listOpenPullRequestsForProject,
}));

import { resetApprovalAtHeadRefresh, runApprovalAtHeadRefreshTick } from '../approval-at-head-refresh.js';

beforeEach(() => {
  mocks.listOpenPullRequestsForProject.mockClear();
  resetApprovalAtHeadRefresh();
});

describe('runApprovalAtHeadRefreshTick — default listing (ac3, PAN-5789 WI-6)', () => {
  it("calls listOpenPullRequestsForProject with ('/p', {}, { forges: ['github'] })", async () => {
    await runApprovalAtHeadRefreshTick({ listProjectPaths: () => ['/p'], evaluateGate: async () => undefined });

    expect(mocks.listOpenPullRequestsForProject).toHaveBeenCalledWith('/p', {}, { forges: ['github'] });
  });
});
