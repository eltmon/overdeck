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

const mockReadGitLabMrFacts = vi.hoisted(() => vi.fn<(issueId: string, row: { iid?: number }) => Promise<PrFacts>>());
vi.mock('../../../../lib/cloister/pr-facts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/pr-facts.js')>()),
  readGitLabMrFacts: mockReadGitLabMrFacts,
}));

import { resetApprovalAtHeadCache } from '../../../../lib/cloister/approval-at-head.js';
import { evaluateIssueMergeGate, evaluateMemberPrApprovalAtHead } from '../../../../lib/cloister/merge-gate.js';
import { emptyPrFacts, type PrFacts } from '../../../../lib/cloister/pr-facts.js';
import { loadIssueStatesForProject, type GhPrRow, type GlabMrRow } from '../../../../lib/overdeck/derived-issue-state.js';
import { listOpenPullRequestsForProject } from '../../../../lib/overdeck/project-pr-listing.js';
import { _resetReadySetCacheForTests, type ReadySetRepo } from '../../../../lib/overdeck/ready-set.js';
import { resetApprovalAtHeadRefresh, runApprovalAtHeadRefreshTick } from '../approval-at-head-refresh.js';

const ROOT = '/poly';
const ISSUE = 'BOT-7';
const BRANCH = 'feature/bot-7';

/** Two writable member repos, `web` then `infra`, on one forge. */
function configurePolyrepo(forge: 'github' | 'gitlab'): readonly ReadySetRepo[] {
  mockFindProjectByPath.mockReturnValue({
    name: 'poly', path: ROOT, ...(forge === 'github' ? { github_repo: 'me/poly' } : { gitlab_repo: 'me/poly' }), workspace: { type: 'polyrepo' },
  });
  mockResolveProjectReposForIssue.mockReturnValue(['web', 'infra'].map((repoKey, mergeOrder): ResolvedProjectRepo => ({
    projectKey: 'poly', projectPath: ROOT, repoKey, repoPath: `${ROOT}/${repoKey}`, forge,
    sourceBranch: BRANCH, targetBranch: 'main', mergeOrder, required: true,
  })));
  return ['web', 'infra'].map((repoKey) => ({ repoKey, repoPath: `${ROOT}/${repoKey}`, forge, branchPrefix: 'feature/' }));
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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:00.000Z'));
  mockFindProjectByPath.mockReset();
  mockResolveProjectReposForIssue.mockReset();
  mockReadMemberReadyFacts.mockReset();
  mockReadGitLabMrFacts.mockReset();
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

  function setup(rows: Record<string, GhPrRow[]>, facts: Record<string, PrFacts>) {
    const repos = configurePolyrepo('github');
    const read = async (repoPath: string) => rows[repoPath] ?? [];
    const readFacts = async (_issueId: string, prUrl: string) => facts[prUrl]!;
    mockReadMemberReadyFacts.mockImplementation(readFacts);
    const evaluateGate = vi.fn(async () => undefined);
    const evaluateMemberGate = vi.fn((issueId: string, prUrl: string) => evaluateMemberPrApprovalAtHead(issueId, prUrl, {
      readFacts, readReviews: async () => ({ headRefOid: null, reviews: [] }),
    }));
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

  it('derives ready once every member PR is judged, one per tick', async () => {
    const { tick, state, evaluateGate } = setup(
      { '/poly/web': [ghRow(60)], '/poly/infra': [ghRow(61)] },
      { [url(60)]: markerFacts(60), [url(61)]: markerFacts(61) },
    );

    expect(await state()).toBe('in-review');
    await tick();
    expect(await state()).toBe('in-review');
    vi.advanceTimersByTime(60_000);
    await tick();
    expect(await state()).toBe('ready');
    expect(evaluateGate).not.toHaveBeenCalled();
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
  function mrRow(iid: number): GlabMrRow {
    return { iid, web_url: url(iid), state: 'opened', source_branch: BRANCH, detailed_merge_status: 'mergeable', sha: `sha-${iid}` };
  }

  function setup(approvedIids: readonly number[]) {
    const repos = configurePolyrepo('gitlab');
    const rows: Record<string, GlabMrRow[]> = { '/poly/web': [mrRow(70)], '/poly/infra': [mrRow(71)] };
    const read = async (repoPath: string) => rows[repoPath] ?? [];
    const factsOf = (iid: number): PrFacts => ({
      ...emptyPrFacts(ISSUE), forge: 'gitlab', url: url(iid), number: iid, exists: true, open: true, draft: false,
      headSha: `sha-${iid}`, approved: approvedIids.includes(iid), changesRequested: false, mergeable: true, checks: 'green',
    });
    mockReadGitLabMrFacts.mockImplementation(async (_issueId, row) => factsOf(row.iid!));
    return {
      tick: () => runApprovalAtHeadRefreshTick({
        listProjectPaths: () => [ROOT],
        listOpenPullRequests: (path) => listOpenPullRequestsForProject(path, { memberRepos: () => repos, readMergeRequests: read }),
        // The real one-PR gate, whose GitLab lookup answers with the first member's MR.
        evaluateGate: (issueId) => evaluateIssueMergeGate(issueId, {
          getFacts: async () => factsOf(70), isDeftPipeline: async () => false,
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

    await tick();
    expect(await state()).toBe('in-review');
    vi.advanceTimersByTime(60_000);
    await tick();

    expect(await state()).toBe('ready');
  });
});
