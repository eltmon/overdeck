/**
 * #6817, #6818: a polyrepo issue derives `ready` only when the merge gate's
 * answer is `true` at every open member PR/MR head, so the approval refresher
 * must get an answer for each of them. These tests run the real listing, the
 * real answer cache and the real derived-state loader; only the forge reads
 * and the project config are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedProjectRepo } from '../../../../lib/project-repos.js';

const mockFindProjectByPath = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  findProjectByPath: mockFindProjectByPath,
}));

const mockResolveProjectReposForIssue = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/project-repos.js')>()),
  resolveProjectReposForIssue: mockResolveProjectReposForIssue,
}));

const mockReadMemberReadyFacts = vi.hoisted(() => vi.fn<(issueId: string, url: string) => Promise<PrFacts>>());
vi.mock('../../../../lib/cloister/github-member-pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/github-member-pr-facts.js')>()),
  readGitHubMemberReadyFacts: mockReadMemberReadyFacts,
}));

// The readers `pr-facts.ts` imports statically, so concurrent facts reads all get the stubs.
const gitlab = vi.hoisted(() => ({
  viewGitLabMr: vi.fn<(projectPath: string, iid: number) => Promise<GitLabMrView>>(),
  readGitLabMrApprovals: vi.fn<(projectPath: string, iid: number) => Promise<GitLabMrApprovals>>(),
}));
vi.mock('../../../../lib/cloister/gitlab-mr-readers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/gitlab-mr-readers.js')>()),
  ...gitlab,
}));

import { GATE_ANSWER_TTL_MS, resetApprovalAtHeadCache } from '../../../../lib/cloister/approval-at-head.js';
import { evaluateIssueMergeGate, evaluateMemberPrApprovalAtHead } from '../../../../lib/cloister/merge-gate.js';
import { emptyPrFacts, type GitHubReviewsAtHead, type GitLabMrApprovals, type GitLabMrView, type PrFacts, readGitLabMrFacts } from '../../../../lib/cloister/pr-facts.js';
import { loadIssueStatesForProject, type GhPrRow, type GlabMrRow } from '../../../../lib/overdeck/derived-issue-state.js';
import { listOpenPullRequestsForProject } from '../../../../lib/overdeck/project-pr-listing.js';
import { _resetReadySetCacheForTests, type ReadySetRepo } from '../../../../lib/overdeck/ready-set.js';
import { resetApprovalAtHeadRefresh, runApprovalAtHeadRefreshTick } from '../approval-at-head-refresh.js';

const ROOT = '/poly';
const ISSUE = 'BOT-7';
const BRANCH = 'feature/bot-7';

/** Five writable member repos on one forge, in listing order, plus a read-only one (`docs`). */
const WRITABLE = ['web', 'infra', 'api', 'ios', 'steam'];
function configurePolyrepo(forge: 'github' | 'gitlab', ciNoneKey?: string): readonly ReadySetRepo[] {
  mockFindProjectByPath.mockReturnValue({
    name: 'poly', path: ROOT, ...(forge === 'github' ? { github_repo: 'me/poly' } : { gitlab_repo: 'me/poly' }), workspace: { type: 'polyrepo' },
  });
  mockResolveProjectReposForIssue.mockReturnValue([...WRITABLE, 'docs'].map((repoKey, mergeOrder): ResolvedProjectRepo => ({
    projectKey: 'poly', projectPath: ROOT, repoKey, repoPath: `${ROOT}/${repoKey}`, forge,
    sourceBranch: BRANCH, targetBranch: 'main', mergeOrder, required: repoKey !== 'docs', ...(repoKey === ciNoneKey ? { ciNone: true } : {}),
  })));
  return WRITABLE.map((repoKey) => ({ repoKey, repoPath: `${ROOT}/${repoKey}`, forge, branchPrefix: 'feature/', ...(repoKey === ciNoneKey ? { ciNone: true } : {}) }));
}

/** Loader deps that keep the derived state off the tracker, git and the pane inventory. */
const QUIET = {
  panes: [],
  issues: { [ISSUE]: { open: true, labels: [] } },
  isDeftPipeline: async () => false,
  readPrOutsidePipeline: async () => undefined,
  readBranch: async () => null,
  readWorkStart: () => null,
};

/** `ready` after the first tick and after each of eleven more, one minute apart. */
async function expectReadyPastAnswerLifetime(tick: () => Promise<unknown>, state: () => Promise<string | undefined>): Promise<void> {
  expect(11 * 60_000).toBeGreaterThan(GATE_ANSWER_TTL_MS);
  for (let minute = 0; minute < 12; minute += 1) {
    await tick();
    expect(await state(), `minute ${minute}`).toBe('ready');
    vi.advanceTimersByTime(60_000);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:00.000Z'));
  mockFindProjectByPath.mockReset();
  mockResolveProjectReposForIssue.mockReset();
  mockReadMemberReadyFacts.mockReset();
  gitlab.viewGitLabMr.mockReset();
  gitlab.readGitLabMrApprovals.mockReset();
  resetApprovalAtHeadCache();
  resetApprovalAtHeadRefresh();
  _resetReadySetCacheForTests();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('GitHub member PRs approved only by a marker comment (#6817)', () => {
  const url = (number: number) => `https://github.com/me/repo/pull/${number}`;

  /** A green, mergeable member PR row in a repo without branch protection: no review decision. */
  function ghRow(number: number, overrides: Partial<GhPrRow> = {}): GhPrRow {
    return {
      number, url: url(number), state: 'OPEN', mergeable: 'MERGEABLE', reviewDecision: '',
      statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
      headRefName: BRANCH, headRefOid: `sha-${number}`, isDraft: false, ...overrides,
    };
  }

  /** The PR's own facts: a trusted marker names the head, and the forge reached no decision. */
  function markerFacts(number: number, overrides: Partial<PrFacts> = {}): PrFacts {
    return {
      ...emptyPrFacts(ISSUE), forge: 'github', url: url(number), number, exists: true, open: true, draft: false,
      headSha: `sha-${number}`, reviewDecision: null, approved: true, approvedAtHead: true,
      changesRequested: false, mergeable: true, checks: 'green', ...overrides,
    };
  }

  function setup(
    rows: Record<string, GhPrRow[]>,
    facts: Record<string, PrFacts>,
    { ciNone, reviews = [] }: { ciNone?: string; reviews?: GitHubReviewsAtHead['reviews'] } = {},
  ) {
    const repos = configurePolyrepo('github', ciNone);
    const read = async (repoPath: string) => rows[repoPath] ?? [];
    const readFacts = async (_issueId: string, prUrl: string) => facts[prUrl]!;
    mockReadMemberReadyFacts.mockImplementation(readFacts);
    const evaluateGate = vi.fn(async () => undefined);
    const evaluateMemberGate = vi.fn((issueId: string, prUrl: string, repo: { ciNone?: boolean }) => evaluateMemberPrApprovalAtHead(issueId, prUrl, {
      readFacts, readReviews: async () => ({ headRefOid: facts[prUrl]!.headSha, reviews }),
    }, repo));
    const log = vi.fn();
    return {
      evaluateGate, evaluateMemberGate, log,
      tick: () => runApprovalAtHeadRefreshTick({
        listProjectPaths: () => [ROOT],
        listOpenPullRequests: (path) => listOpenPullRequestsForProject(path, { memberRepos: () => repos, readOpenPullRequests: read }),
        evaluateGate, evaluateMemberGate, log,
      }),
      state: async () => (await loadIssueStatesForProject(ROOT, [ISSUE], { ...QUIET, readMemberPullRequests: read })).get(ISSUE)?.state,
    };
  }

  it('derives ready once every member PR is judged', async () => {
    const { tick, state, evaluateGate } = setup(
      { '/poly/web': [ghRow(60)], '/poly/infra': [ghRow(61)] },
      { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61) },
    );

    expect(await state()).toBe('in-review');
    await tick();
    expect(await state()).toBe('ready');
    expect(evaluateGate).not.toHaveBeenCalled();
  });

  // #6823: one member per tick re-asked the first three before it reached the fourth.
  it('five approved member PRs derive ready and stay ready past the answer lifetime', async () => {
    const numbers = [60, 61, 62, 63, 64];
    const { tick, state, evaluateMemberGate } = setup(
      Object.fromEntries(numbers.map((number, i) => [`/poly/${WRITABLE[i]}`, [ghRow(number)]])),
      Object.fromEntries(numbers.map((number) => [url(number), markerFacts(number)])),
    );

    await expectReadyPastAnswerLifetime(tick, state);
    // Each head is still asked at most once per 3-minute refresh window.
    expect(evaluateMemberGate).toHaveBeenCalledTimes(numbers.length * 4);
  });

  it('an open PR in a read-only member repo does not hold the issue', async () => {
    const { tick, state } = setup({ '/poly/web': [ghRow(60)], '/poly/docs': [ghRow(69)] }, { [url(60)]: markerFacts(60) });

    await tick();
    expect(await state()).toBe('ready');
  });

  // #6832: member repos forked from one another can have PRs at the same commit.
  describe('two member PRs at the same head', () => {
    const rows = { '/poly/web': [ghRow(60, { headRefOid: 'same' })], '/poly/infra': [ghRow(61, { headRefOid: 'same' })] };

    it('stays in-review when only one is approved', async () => {
      const { tick, state } = setup(rows, {
        [url(60)]: markerFacts(60, { headSha: 'same' }),
        [url(61)]: markerFacts(61, { headSha: 'same', approved: false, approvedAtHead: undefined }),
      });

      await tick();
      expect(await state()).toBe('in-review');
    });

    it('judges both in one tick and derives ready when both are approved', async () => {
      const { tick, state, evaluateMemberGate } = setup(rows, {
        [url(60)]: markerFacts(60, { headSha: 'same' }), [url(61)]: markerFacts(61, { headSha: 'same' }),
      });

      await tick();
      expect(evaluateMemberGate.mock.calls.map(([, prUrl]) => prUrl)).toEqual([url(60), url(61)]);
      expect(await state()).toBe('ready');
    });
  });

  // #6830: no checks is the passing answer for a member that declares `ci: none`.
  describe('a ci: none member with no checks', () => {
    const rows = { '/poly/web': [ghRow(60)], '/poly/infra': [ghRow(61, { statusCheckRollup: [] })] };
    const review: GitHubReviewsAtHead['reviews'][number] = {
      state: 'APPROVED', author: { login: 'eltmon' }, authorAssociation: 'MEMBER', commit: { oid: 'sha-61' },
    };

    it('derives ready when a marker approves it', async () => {
      const { tick, state } = setup(rows, { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61, { checks: 'none' }) }, { ciNone: 'infra' });

      await tick();
      expect(await state()).toBe('ready');
    });

    it('derives ready when a standing review approves it', async () => {
      const { tick, state } = setup(
        rows,
        { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61, { checks: 'none', approvedAtHead: undefined }) },
        { ciNone: 'infra', reviews: [review] },
      );

      await tick();
      expect(await state()).toBe('ready');
    });

    it('stays in-review without the declaration', async () => {
      const { tick, state, evaluateMemberGate } = setup(rows, { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61, { checks: 'none' }) });

      await tick();
      expect(await state()).toBe('in-review');
      expect(evaluateMemberGate.mock.calls.map(([, prUrl]) => prUrl)).toEqual([url(60)]);
    });

    it('is not asked about when a check appeared after the listing', async () => {
      const { tick, evaluateMemberGate } = setup(
        rows, { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61, { checks: 'pending' }) }, { ciNone: 'infra' },
      );

      await tick();
      expect(evaluateMemberGate.mock.calls.map(([, prUrl]) => prUrl)).toEqual([url(60)]);
    });
  });

  it('never asks the gate about a member PR its own facts do not approve', async () => {
    const { tick, state, evaluateMemberGate } = setup(
      { '/poly/web': [ghRow(60)], '/poly/infra': [ghRow(61)] },
      { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61, { approved: false, approvedAtHead: false }) },
    );

    for (let minute = 0; minute < 3; minute += 1) {
      await tick();
      vi.advanceTimersByTime(60_000);
    }

    expect(evaluateMemberGate.mock.calls.map(([, prUrl]) => prUrl)).toEqual([url(60)]);
    expect(await state()).toBe('in-review');
  });

  it('reads no facts for a member PR its listing row already rules out', async () => {
    const { tick, evaluateMemberGate } = setup({
      '/poly/web': [ghRow(60, { statusCheckRollup: [{ status: 'IN_PROGRESS', conclusion: null }] })],
      '/poly/infra': [ghRow(61, { reviewDecision: 'CHANGES_REQUESTED' }), ghRow(62, { mergeable: 'CONFLICTING' })],
    }, {});

    await tick();

    expect(mockReadMemberReadyFacts).not.toHaveBeenCalled();
    expect(evaluateMemberGate).not.toHaveBeenCalled();
  });

  it.each([
    ['a failed facts read', { error: 'HTTP 502' }],
    ['facts for a newer head than the listing', { headSha: 'sha-moved' }],
    ['rework owed', { changesRequested: true }],
  ])('%s is not a candidate this tick', async (_name, overrides) => {
    const { tick, evaluateMemberGate } = setup({ '/poly/web': [ghRow(60)] }, { [url(60)]: markerFacts(60, overrides) });

    expect(await tick()).toEqual([]);
    expect(evaluateMemberGate).not.toHaveBeenCalled();
  });
});

describe('GitLab polyrepo member MRs (#6818)', () => {
  const url = (iid: number) => `https://gitlab.com/me/repo/-/merge_requests/${iid}`;

  /** A GitLab list row: no `approved`, no `head_pipeline`. */
  function mrRow(iid: number, sha = `sha-${iid}`): GlabMrRow {
    return { iid, web_url: url(iid), state: 'opened', source_branch: BRANCH, detailed_merge_status: 'mergeable', sha };
  }

  function setup(approvedIids: readonly number[], rows: Record<string, GlabMrRow[]> = { '/poly/web': [mrRow(70)], '/poly/infra': [mrRow(71)] }) {
    const repos = configurePolyrepo('gitlab');
    const read = async (repoPath: string) => rows[repoPath] ?? [];
    gitlab.viewGitLabMr.mockImplementation(async (_path, iid) => ({
      ...Object.values(rows).flat().find((row) => row.iid === iid)!, head_pipeline: { status: 'success' },
    }));
    gitlab.readGitLabMrApprovals.mockImplementation(async (_path, iid) => ({
      approved_by: approvedIids.includes(iid) ? [{ user: { username: 'reviewer' } }] : [],
    }));
    return {
      tick: () => runApprovalAtHeadRefreshTick({
        listProjectPaths: () => [ROOT],
        listOpenPullRequests: (path) => listOpenPullRequestsForProject(path, { memberRepos: () => repos, readMergeRequests: read }),
        // The real one-PR gate, whose GitLab lookup answers with the first member's MR.
        evaluateGate: (issueId) => evaluateIssueMergeGate(issueId, {
          getFacts: () => readGitLabMrFacts(issueId, { ...mrRow(70), source_branch: BRANCH }), isDeftPipeline: async () => false,
          repoGuards: async () => ({ ok: true }), acceptanceEvidence: async () => ({ mode: 'disabled', ok: true }) as never,
        }),
      }),
      state: async () => (await loadIssueStatesForProject(ROOT, [ISSUE], { ...QUIET, readMergeRequests: read })).get(ISSUE)?.state,
    };
  }

  it('stays in-review when only the first member MR is approved', async () => {
    const { tick, state } = setup([70]);

    await tick();
    vi.advanceTimersByTime(60_000);
    await tick();

    expect(await state()).toBe('in-review');
  });

  it('derives ready once every member MR is approved, though the one-PR gate sees only the first', async () => {
    const { tick, state } = setup([70, 71]);

    expect(await state()).toBe('in-review');
    await tick();
    expect(await state()).toBe('ready');
  });

  it.each([
    ['in-review when only one is approved', [70], 'in-review'],
    ['ready when both are approved', [70, 71], 'ready'],
  ])('two member MRs at the same head derive %s (#6832)', async (_name, approvedIids, expected) => {
    const { tick, state } = setup(approvedIids, { '/poly/web': [mrRow(70, 'same')], '/poly/infra': [mrRow(71, 'same')] });

    await tick();
    expect(await state()).toBe(expected);
  });

  it('five approved member MRs derive ready and stay ready past the answer lifetime', async () => {
    const iids = [70, 71, 72, 73, 74];
    const { tick, state } = setup(iids, Object.fromEntries(iids.map((iid, i) => [`/poly/${WRITABLE[i]}`, [mrRow(iid)]])));

    await expectReadyPastAnswerLifetime(tick, state);
  });

  it('an open MR in a read-only member repo does not hold the issue', async () => {
    const { tick, state } = setup([70], { '/poly/web': [mrRow(70)], '/poly/docs': [mrRow(79)] });

    await tick();
    expect(await state()).toBe('ready');
  });
});
