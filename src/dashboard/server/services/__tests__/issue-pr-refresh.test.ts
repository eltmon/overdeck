/**
 * PAN-4457: `refreshIssuePullRequestStateNow` invalidates the resolved
 * project's cached PR listing and always schedules a derived-state refresh
 * for the issue, without ever throwing. PAN-5224: it (and a journaled
 * `merge.completed`) also invalidate the membership open-PR snapshot and
 * enqueue a project resource refresh — the gap a webhook-covered repo closes
 * through the coalescer, but a repo with no webhook coverage has nothing else
 * to close it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  invalidateRepoPullRequests: vi.fn(),
  invalidateOpenPullRequestsSnapshot: vi.fn(),
  resolveProjectFromIssueSync: vi.fn(),
  listProjectsSync: vi.fn(),
  scheduleDerivedStateRefreshForIssues: vi.fn(),
  enqueueProjectResourceRefresh: vi.fn(),
  listDerivedStates: vi.fn(),
  getDerivedState: vi.fn(),
  gitHubRepoForListing: vi.fn(),
}));

vi.mock('../../../../lib/overdeck/github-listing-repos.js', async (original) => ({ ...(await original<object>()), gitHubRepoForListing: mocks.gitHubRepoForListing }));

vi.mock('../../../../lib/overdeck/derived-issue-state.js', () => ({
  invalidateRepoPullRequests: mocks.invalidateRepoPullRequests,
}));
vi.mock('../../../../lib/pipeline-membership-gather.js', () => ({
  invalidateOpenPullRequestsSnapshot: mocks.invalidateOpenPullRequestsSnapshot,
}));
vi.mock('../../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: mocks.resolveProjectFromIssueSync,
  listProjectsSync: mocks.listProjectsSync,
}));
vi.mock('../issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ scheduleDerivedStateRefreshForIssues: mocks.scheduleDerivedStateRefreshForIssues, listDerivedStates: mocks.listDerivedStates, getDerivedState: mocks.getDerivedState }),
}));
vi.mock('../project-resource-refresh-queue.js', () => ({
  enqueueProjectResourceRefresh: mocks.enqueueProjectResourceRefresh,
}));

import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { setGitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { _resetDeliveryTimelineRecorderForTests, startDeliveryTimelineRecorder } from '../delivery-timeline-recorder.js';
import { invalidatePullRequestListingOnApproval, refreshDerivedStateOnJournalEntry, refreshIssuePullRequestStateNow, refreshMergedIssueStates, refreshOnPipelineJournalEntry } from '../issue-pr-refresh.js';

const PROJECT_CONFIG = { name: 'overdeck', path: '/repos/overdeck', github_repo: 'o/r' };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.listProjectsSync.mockReturnValue([{ key: 'overdeck', config: PROJECT_CONFIG }]);
});

it('derives every merged issue again after a close-out setting changed, and no other (PAN-7452)', () => {
  mocks.listDerivedStates.mockReturnValue([{ issueId: 'PAN-1', state: 'merged' }, { issueId: 'PAN-2', state: 'ready' }]);
  refreshMergedIssueStates();
  expect(mocks.scheduleDerivedStateRefreshForIssues.mock.calls).toEqual([[[{ identifier: 'PAN-1' }]]]);
});

describe('a polyrepo project (PAN-6816)', () => {
  it.each([
    ['the review door', () => refreshIssuePullRequestStateNow('bot-7')],
    ['an approval', () => invalidatePullRequestListingOnApproval({ type: 'review.verdict', issueId: 'BOT-7', data: { verdict: 'APPROVED' } })],
    ['a completed merge', () => invalidatePullRequestListingOnApproval({ type: 'merge.completed', issueId: 'BOT-7' })],
  ])('%s drops every GitHub member listing, never the wrapper root', (_name, act) => {
    mocks.listProjectsSync.mockReturnValue([{
      key: 'botland',
      config: {
        name: 'botland', path: '/repos/botland', github_repo: 'o/bot-land',
        workspace: {
          type: 'polyrepo',
          repos: [
            { name: 'game', path: 'bot-land' },
            { name: 'docs', path: 'docs', readonly: true },
            { name: 'api', path: 'api', forge: 'gitlab' },
          ],
        },
      },
    }]);
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'botland', projectPath: '/repos/botland' });

    act();

    expect(mocks.invalidateRepoPullRequests.mock.calls).toEqual([['/repos/botland/bot-land'], ['/repos/botland/docs']]);
  });
});

describe('refreshIssuePullRequestStateNow', () => {
  it('invalidates the listing and membership snapshot, and enqueues review-door (ac3)', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });

    refreshIssuePullRequestStateNow('pan-7');

    expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
    expect(mocks.invalidateOpenPullRequestsSnapshot).toHaveBeenCalledWith('o', 'r');
    expect(mocks.enqueueProjectResourceRefresh).toHaveBeenCalledWith(PROJECT_CONFIG, 'review-door');
    expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'PAN-7' }]);
  });

  it('also invalidates the issue\'s routed path for an issue_routing project (review A5)', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/routed-worktree' });

    refreshIssuePullRequestStateNow('pan-7');

    expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
    expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/routed-worktree');
    expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledTimes(2);
  });

  it('still schedules a refresh, without invalidating or enqueuing, when no project resolves', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue(null);

    refreshIssuePullRequestStateNow('pan-7');

    expect(mocks.invalidateRepoPullRequests).not.toHaveBeenCalled();
    expect(mocks.invalidateOpenPullRequestsSnapshot).not.toHaveBeenCalled();
    expect(mocks.enqueueProjectResourceRefresh).not.toHaveBeenCalled();
    expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'PAN-7' }]);
  });

  it('never throws when scheduleDerivedStateRefreshForIssues throws', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });
    mocks.scheduleDerivedStateRefreshForIssues.mockImplementation(() => {
      throw new Error('boom');
    });

    expect(() => refreshIssuePullRequestStateNow('pan-7')).not.toThrow();
  });
});

describe('invalidatePullRequestListingOnApproval (PAN-5036)', () => {
  it('drops the repo listing when an APPROVED review verdict is journaled', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });

    invalidatePullRequestListingOnApproval({ type: 'review.verdict', issueId: 'PAN-7', data: { verdict: 'APPROVED' } });

    expect(mocks.resolveProjectFromIssueSync).toHaveBeenCalledWith('PAN-7');
    expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
    expect(mocks.scheduleDerivedStateRefreshForIssues).not.toHaveBeenCalled();
    expect(mocks.enqueueProjectResourceRefresh).not.toHaveBeenCalled();
  });

  it('leaves the listing alone for any other review.verdict entry (ac4)', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });

    invalidatePullRequestListingOnApproval({ type: 'review.verdict', issueId: 'PAN-7', data: { verdict: 'CHANGES_REQUESTED' } });
    invalidatePullRequestListingOnApproval({ type: 'review.requested', issueId: 'PAN-7', data: { verdict: 'APPROVED' } });
    invalidatePullRequestListingOnApproval({ type: 'review.verdict', issueId: 'PAN-7' });

    expect(mocks.invalidateRepoPullRequests).not.toHaveBeenCalled();
    expect(mocks.enqueueProjectResourceRefresh).not.toHaveBeenCalled();
  });

  it('never throws when the project cannot be resolved', () => {
    mocks.resolveProjectFromIssueSync.mockImplementation(() => {
      throw new Error('boom');
    });

    expect(() => invalidatePullRequestListingOnApproval({ type: 'review.verdict', issueId: 'PAN-7', data: { verdict: 'APPROVED' } })).not.toThrow();
  });

  describe('the pulse after an action of ours (PAN-7561)', () => {
    it.each([
      ['a merge that a webhook reported', { type: 'merge.completed', data: { sourceBranch: 'feature/pan-7' } }, 'merged', 0],
      ['a merge on a branch that merged before', { type: 'merge.completed', data: { sourceBranch: 'feature/pan-7' } }, 'merged long ago', 1],
      ['a merge that no webhook reported yet', { type: 'merge.completed', data: { sourceBranch: 'feature/pan-7' } }, 'open', 1],
      ['a merge without a branch', { type: 'merge.completed' }, 'merged', 1],
      ['an approval', { type: 'review.verdict', data: { verdict: 'APPROVED' } }, 'merged', 1],
    ])('%s', async (_name, entry, state, times) => {
      mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });
      mocks.gitHubRepoForListing.mockResolvedValue('o/r');
      const refresh = vi.fn(async () => undefined);
      const pullRequestByHead = vi.fn(() => ({ value: { state: state.split(' ')[0], mergedAt: new Date(Date.now() - (state === 'merged' ? 5_000 : 86_400_000)).toISOString() }, confirmedAt: 0, restored: false }));
      const withdraw = setGitHubLocalState({ refresh, pullRequestByHead } as never);
      invalidatePullRequestListingOnApproval({ ...entry, issueId: 'PAN-7' });
      await new Promise(setImmediate);
      withdraw();
      expect(refresh).toHaveBeenCalledTimes(times);
      expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
    });
  });

  describe('merge.completed (PAN-5224)', () => {
    it('invalidates the listing and membership snapshot before enqueueing, and schedules a derived refresh (ac1, ac2)', () => {
      mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });

      invalidatePullRequestListingOnApproval({ type: 'merge.completed', issueId: 'PAN-7' });

      expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
      expect(mocks.invalidateOpenPullRequestsSnapshot).toHaveBeenCalledWith('o', 'r');
      expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'PAN-7' }]);
      expect(mocks.enqueueProjectResourceRefresh).toHaveBeenCalledWith(PROJECT_CONFIG, 'merge.completed');

      const invalidateOrder = mocks.invalidateOpenPullRequestsSnapshot.mock.invocationCallOrder[0]!;
      const enqueueOrder = mocks.enqueueProjectResourceRefresh.mock.invocationCallOrder[0]!;
      expect(invalidateOrder).toBeLessThan(enqueueOrder);
    });

    it('also invalidates the issue\'s routed path for an issue_routing project (review A5)', () => {
      mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/routed-worktree' });

      invalidatePullRequestListingOnApproval({ type: 'merge.completed', issueId: 'PAN-7' });

      expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
      expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/routed-worktree');
      expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledTimes(2);
    });

    it('does nothing and never throws when no project resolves (ac4)', () => {
      mocks.resolveProjectFromIssueSync.mockReturnValue(null);

      expect(() => invalidatePullRequestListingOnApproval({ type: 'merge.completed', issueId: 'PAN-7' })).not.toThrow();

      expect(mocks.invalidateRepoPullRequests).not.toHaveBeenCalled();
      expect(mocks.invalidateOpenPullRequestsSnapshot).not.toHaveBeenCalled();
      expect(mocks.scheduleDerivedStateRefreshForIssues).not.toHaveBeenCalled();
      expect(mocks.enqueueProjectResourceRefresh).not.toHaveBeenCalled();
    });

    it('never throws when a step fails', () => {
      mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });
      mocks.enqueueProjectResourceRefresh.mockImplementation(() => {
        throw new Error('boom');
      });

      expect(() => invalidatePullRequestListingOnApproval({ type: 'merge.completed', issueId: 'PAN-7' })).not.toThrow();
    });
  });
});

describe('refreshDerivedStateOnJournalEntry (PAN-5762)', () => {
  it.each([
    'verification.started', 'verification.passed', 'verification.failed',
    'verification.deferred', 'verification.deferral-escalated', 'review.aborted',
  ])('schedules a derived-state refresh for %s, so deferral needs-you opens and clears at once', (type) => {
    refreshDerivedStateOnJournalEntry({ type, issueId: 'min-1163' });
    expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'MIN-1163' }]);
  });

  it.each([
    'merge.failed', 'merge.refusal-escalated', 'merge.attempted', 'merge.completed', 'review.requested', 'review.verdict',
    'operator.decision-requested', 'operator.decision-withdrawn',
  ])('schedules one for %s, so a stuck merge shows and leaves at once (PAN-7580)', (type) => {
    refreshDerivedStateOnJournalEntry({ type, issueId: 'min-1163' });
    expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'MIN-1163' }]);
  });

  it('ignores entries that cannot change deferral attention', () => {
    refreshDerivedStateOnJournalEntry({ type: 'review.dispatched', issueId: 'MIN-1163' });
    refreshDerivedStateOnJournalEntry({ type: 'stack.reclaimed', issueId: 'MIN-1163' });
    expect(mocks.scheduleDerivedStateRefreshForIssues).not.toHaveBeenCalled();
  });

  it('never throws', () => {
    mocks.scheduleDerivedStateRefreshForIssues.mockImplementation(() => { throw new Error('boom'); });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(() => refreshDerivedStateOnJournalEntry({ type: 'verification.passed', issueId: 'MIN-1163' })).not.toThrow();
  });
});

describe('refreshOnPipelineJournalEntry: the dashboard pipeline.entry handler (PAN-5766)', () => {
  it('queues the timeline of a completed merge and does not wait for it (PAN-7338)', () => {
    vi.useFakeTimers();
    const build = vi.fn(() => new Promise<never>(() => {}));
    startDeliveryTimelineRecorder({ build, pastMerges: () => [] });
    try {
      // After the quiet time of a start (PAN-7437).
      vi.advanceTimersByTime(10 * 60_000);
      const at = '2026-12-20T10:00:00.000Z';
      refreshOnPipelineJournalEntry({ type: 'review.verdict', issueId: 'PAN-7', at });
      expect(build).not.toHaveBeenCalled();
      refreshOnPipelineJournalEntry({ type: 'merge.completed', issueId: 'PAN-7', at, data: { sourceBranch: 'feature/pan-7' } });
      expect(build).toHaveBeenCalledExactlyOnceWith({ issueId: 'PAN-7', at: Date.parse(at), branch: 'feature/pan-7' }, true);
    } finally {
      _resetDeliveryTimelineRecorderForTests();
      vi.useRealTimers();
    }
  });

  it('refreshes derived state for a verification entry, so deferral attention opens at once', () => {
    refreshOnPipelineJournalEntry({ type: 'verification.deferral-escalated', issueId: 'min-1163' });

    expect(mocks.scheduleDerivedStateRefreshForIssues).toHaveBeenCalledWith([{ identifier: 'MIN-1163' }]);
  });

  it('drops the repo listing for an APPROVED verdict', () => {
    mocks.resolveProjectFromIssueSync.mockReturnValue({ projectKey: 'overdeck', projectPath: '/repos/overdeck' });

    refreshOnPipelineJournalEntry({ type: 'review.verdict', issueId: 'PAN-7', data: { verdict: 'APPROVED' } });

    expect(mocks.invalidateRepoPullRequests).toHaveBeenCalledWith('/repos/overdeck');
  });

  describe('a verdict closes the review route record of its run (PAN-7867)', () => {
    const verdict = (data: Record<string, unknown> = {}) =>
      refreshOnPipelineJournalEntry({ type: 'review.verdict', issueId: 'PAN-7', at: '2026-12-20T10:12:00.000Z', data: { verdict: 'CHANGES_REQUESTED', subRole: 'review', runId: 'run-7', ...data } });
    const outcomes = () => getOverdeckDatabase().prepare('SELECT * FROM review_route_outcomes').all<Record<string, unknown>>();

    beforeEach(() => {
      const db = getOverdeckDatabase();
      db.exec('DELETE FROM review_route_outcomes; DELETE FROM review_route_decisions;');
      db.prepare(`INSERT INTO review_route_decisions (issue_id, run_id, mode, rule, policy_version, chosen_roles, skipped_roles, workspace_path, decided_at)
        VALUES ('PAN-7', 'run-7', 'quick', 'default', 1, '["combined"]', '[]', '/no/such/workspace', ?)`).run(Date.parse('2026-12-20T10:00:00.000Z'));
    });

    it('with the pull request address and no part of the notes', () => {
      mocks.getDerivedState.mockReturnValue({ pr: { url: 'https://github.com/o/r/pull/7' } });
      const secret = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');

      verdict({ summary: `found ${secret}`, uatNotes: secret });

      expect(outcomes()).toEqual([expect.objectContaining({ verdict: 'CHANGES_REQUESTED', pr_url: 'https://github.com/o/r/pull/7' })]);
      expect(JSON.stringify(outcomes())).not.toContain(secret);
    });

    it('also when the derived state cannot be read', () => {
      mocks.getDerivedState.mockImplementation(() => { throw new Error('boom'); });
      verdict();
      expect(outcomes()).toEqual([expect.objectContaining({ verdict: 'CHANGES_REQUESTED', pr_url: null })]);
    });
  });

  it('never throws', () => {
    mocks.scheduleDerivedStateRefreshForIssues.mockImplementation(() => { throw new Error('boom'); });
    mocks.resolveProjectFromIssueSync.mockImplementation(() => { throw new Error('boom'); });

    expect(() => refreshOnPipelineJournalEntry({ type: 'verification.failed', issueId: 'PAN-7' })).not.toThrow();
  });
});
