/**
 * The ready set for GitHub, GitLab and polyrepo projects (PAN-4753 WI-4,
 * PAN-3657). Forge listings and per-MR facts are fixtures; nothing here runs
 * `gh` or `glab`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readForgeApprovalAtHead, type GitHubReviewsAtHead, type PrFacts } from '../../cloister/pr-facts.js';
import { readGitHubMemberReadyFacts } from '../../cloister/github-member-pr-facts.js';
import type { IssuePullRequestData } from '../pull-requests.js';
import type { ProjectConfig } from '../../projects.js';
import { fetchOpenMergeRequests, type GlabMrRow } from '../derived-issue-state.js';
import type { GhPrRow } from '../pr-listing.js';
import {
  _resetReadySetCacheForTests,
  listReadyIssuesForProject,
  memberReposForProject,
  mergedIssueIdsForProject,
  readMemberPrFacts,
  ReadySetUnavailableError,
  type ReadySetDeps,
  type ReadySetRepo,
} from '../ready-set.js';

/** An open, approved, green, mergeable GitHub row. */
function ghRow(branch: string, number: number, overrides: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number, url: `https://github.com/eltmon/x/pull/${number}`, state: 'OPEN', title: `PR ${number}`,
    headRefName: branch, headRefOid: `sha-${number}`, isDraft: false, mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED', mergedAt: null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

/**
 * A GitLab list row as `projects/:id/merge_requests` returns it: no `approved`
 * and no `head_pipeline` (the list endpoint omits both).
 */
function mr(branch: string, iid: number, overrides: Partial<GlabMrRow> = {}): GlabMrRow {
  return {
    iid, web_url: `https://gitlab.com/eltmon/mind-your-now-api/-/merge_requests/${iid}`, state: 'opened',
    source_branch: branch, draft: false, has_conflicts: false, detailed_merge_status: 'mergeable',
    sha: `mrsha-${iid}`, title: `MR ${iid}`, merged_at: null, ...overrides,
  };
}

/** The facts `readGitLabMrFacts` returns for an approved, green, mergeable MR. */
function mrFacts(issueId: string, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    issueId, forge: 'gitlab', url: null, number: 1, exists: true, open: true, merged: false, closed: false,
    draft: false, headSha: null, headBranch: null, reviewDecision: 'APPROVED', approved: true,
    changesRequested: false, mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'none',
    ...overrides,
  };
}

/** The facts `readGitHubMemberReadyFacts` returns for a GitHub member PR. */
function ghFacts(issueId: string, overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    issueId, forge: 'github', url: null, number: null, exists: true, open: true, merged: false, closed: false,
    draft: false, headSha: null, headBranch: null, reviewDecision: null, approved: false,
    changesRequested: false, mergeable: true, mergeableState: 'mergeable', checks: 'green', testChecks: 'none',
    ...overrides,
  };
}

const GITLAB_MONO = { name: 'gl', path: '/repos/gl', gitlab_repo: 'eltmon/gl' } as ProjectConfig;
const POLY = { name: 'myn', path: '/repos/myn', workspace: { type: 'polyrepo' } } as ProjectConfig;
const POLY_REPOS: ReadySetRepo[] = [
  { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab', branchPrefix: 'feature/' },
  { repoKey: 'api', repoPath: '/repos/myn/api', forge: 'gitlab', branchPrefix: 'feature/' },
  { repoKey: 'skills', repoPath: '/repos/myn/myn-skills', forge: 'github', branchPrefix: 'feature/' },
];

function gitlabMono(rows: GlabMrRow[], facts: ReadySetDeps['gitlabMrFacts']): ReadySetDeps {
  return {
    projectConfig: () => GITLAB_MONO,
    forgeOf: () => 'gitlab',
    readMergeRequests: async () => rows,
    ...(facts ? { gitlabMrFacts: facts } : {}),
  };
}

/** A not-approved GitHub member facts stub, so a test that does not care about
 * the GitHub member's own facts never reaches the real `gh`. */
async function notApprovedGithubFacts(issueId: string, row: GhPrRow): Promise<PrFacts> {
  return ghFacts(issueId, {
    url: row.url ?? null, number: row.number ?? null, headSha: row.headRefOid ?? null, headBranch: row.headRefName ?? null,
    approved: false,
  });
}

function poly(
  mrs: Record<string, GlabMrRow[] | null>,
  prs: Record<string, GhPrRow[] | null>,
  facts: ReadySetDeps['gitlabMrFacts'],
  githubFacts?: ReadySetDeps['githubPrFacts'],
): ReadySetDeps {
  return {
    projectConfig: () => POLY,
    forgeOf: () => 'gitlab',
    memberRepos: () => POLY_REPOS,
    readMergeRequests: async (repoPath) => (repoPath in mrs ? mrs[repoPath]! : []),
    readOpenPullRequests: async (repoPath) => (repoPath in prs ? prs[repoPath]! : []),
    readAllPullRequests: async (repoPath) => (repoPath in prs ? prs[repoPath]! : []),
    ...(facts ? { gitlabMrFacts: facts } : {}),
    githubPrFacts: githubFacts ?? notApprovedGithubFacts,
  };
}

beforeEach(() => {
  _resetReadySetCacheForTests();
});

describe('listReadyIssuesForProject — GitHub monorepo (unchanged)', () => {
  it('keeps approved, green, mergeable feature PRs and drops the rest', async () => {
    const githubPrFacts = vi.fn();
    const ready = await listReadyIssuesForProject('/repos/gh', {
      projectConfig: () => null,
      forgeOf: () => 'github',
      listPullRequests: async () => [
        ghRow('feature/pan-1', 1),
        ghRow('feature/us100', 100),
        ghRow('feature/update2', 101),
        ghRow('feature/pan-2', 2, { reviewDecision: 'REVIEW_REQUIRED' }),
        ghRow('feature/pan-3', 3, { isDraft: true }),
        ghRow('feature/pan-4', 4, { mergeable: 'CONFLICTING' }),
        ghRow('strike/pan-5', 5),
      ],
      githubPrFacts,
    });
    expect(ready).toEqual([{ issueId: 'PAN-1', title: 'PR 1', pr: 1 }, { issueId: 'US100', title: 'PR 100', pr: 100 }]);
    expect(githubPrFacts).not.toHaveBeenCalled();
  });
});

describe('listReadyIssuesForProject — GitHub monorepo with no forge decision (PAN-5625)', () => {
  /** A repo without branch protection: GitHub reports no review decision at all. */
  function unprotected(rows: GhPrRow[], githubPrFacts: ReadySetDeps['githubPrFacts']): ReadySetDeps {
    return {
      projectConfig: () => null,
      forgeOf: () => 'github',
      listPullRequests: async () => rows,
      ...(githubPrFacts ? { githubPrFacts } : {}),
    };
  }

  it("is ready when the PR's own facts show a marker approval", async () => {
    const row = ghRow('feature/bt-1', 2, { reviewDecision: '' });
    const facts = vi.fn(async (issueId: string, r: GhPrRow) => ghFacts(issueId, { headSha: r.headRefOid ?? null, approved: true }));
    const ready = await listReadyIssuesForProject('/repos/bt', unprotected([row], facts));
    expect(ready).toEqual([{ issueId: 'BT-1', title: 'PR 2', pr: 2 }]);
    expect(facts).toHaveBeenCalledWith('BT-1', row);
  });

  it('is not ready when the facts show no approval, changes requested, or a newer head', async () => {
    const at = (issueId: string, r: GhPrRow, overrides: Partial<PrFacts>) =>
      ghFacts(issueId, { headSha: r.headRefOid ?? null, ...overrides });
    const ready = await listReadyIssuesForProject('/repos/bt', unprotected([
      ghRow('feature/bt-1', 1, { reviewDecision: null }),
      ghRow('feature/bt-2', 2, { reviewDecision: null }),
      ghRow('feature/bt-3', 3, { reviewDecision: null }),
    ], async (issueId, r) => (issueId === 'BT-1' ? at(issueId, r, { approved: false })
      : issueId === 'BT-2' ? at(issueId, r, { approved: true, changesRequested: true })
        : ghFacts(issueId, { headSha: 'pushed', approved: true }))));
    expect(ready).toEqual([]);
  });

  it('reads no facts for a decided, draft, red or conflicting row', async () => {
    const facts = vi.fn();
    const ready = await listReadyIssuesForProject('/repos/gh', unprotected([
      ghRow('feature/pan-1', 1, { reviewDecision: 'REVIEW_REQUIRED' }),
      ghRow('feature/pan-2', 2, { reviewDecision: 'CHANGES_REQUESTED' }),
      ghRow('feature/pan-3', 3, { reviewDecision: '', isDraft: true }),
      ghRow('feature/pan-4', 4, { reviewDecision: '', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
      ghRow('feature/pan-5', 5, { reviewDecision: '', mergeable: 'CONFLICTING' }),
    ], facts));
    expect(ready).toEqual([]);
    expect(facts).not.toHaveBeenCalled();
  });

  it('throws, never answers "not ready", when the PR facts read fails', async () => {
    await expect(listReadyIssuesForProject('/repos/bt', unprotected(
      [ghRow('feature/bt-1', 2, { reviewDecision: '' })],
      async (issueId) => ghFacts(issueId, { error: 'gh pr view failed' }),
    ))).rejects.toBeInstanceOf(ReadySetUnavailableError);
  });

  it('throws, and keeps nothing cached, when the standing-review read fails (PAN-6694)', async () => {
    const row = ghRow('feature/bt-1', 2, { reviewDecision: '' });
    const pr: IssuePullRequestData = {
      number: row.number, title: `PR ${row.number}`, url: row.url!, state: 'OPEN', isDraft: false,
      baseRefName: 'main', headRefName: row.headRefName, headRefOid: row.headRefOid, author: { login: 'eltmon' },
      createdAt: '2026-11-23T09:00:00Z', updatedAt: '2026-11-23T10:00:00Z', reviewDecision: null,
      reviewRequests: [], statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
      additions: 1, deletions: 0, changedFiles: 1, files: [], labels: [], mergeable: 'MERGEABLE', body: '',
      comments: [],
    };
    const fetchPr = async (issueId: string) => ({ issueId, pr });
    const reviews = vi.fn<() => Promise<GitHubReviewsAtHead>>()
      .mockRejectedValueOnce(new Error('gh: HTTP 502'))
      .mockResolvedValueOnce({
        headRefOid: 'sha-2',
        reviews: [{ state: 'APPROVED', authorAssociation: 'OWNER', author: { login: 'eltmon' }, commit: { oid: 'sha-2' } }],
      });
    const githubPrFacts: ReadySetDeps['githubPrFacts'] = (issueId, r) =>
      readGitHubMemberReadyFacts(issueId, r.url!, { fetchPr, standingApproval: (f) => readForgeApprovalAtHead(f, reviews) });

    await expect(listReadyIssuesForProject('/repos/bt', unprotected([row], githubPrFacts)))
      .rejects.toBeInstanceOf(ReadySetUnavailableError);
    await expect(listReadyIssuesForProject('/repos/bt', unprotected([row], githubPrFacts)))
      .resolves.toEqual([{ issueId: 'BT-1', title: 'PR 2', pr: 2 }]);
    expect(reviews).toHaveBeenCalledTimes(2);
  });
});

describe('listReadyIssuesForProject — GitLab monorepo', () => {
  it('is ready when the MR facts say approved, green and mergeable', async () => {
    const facts = vi.fn(async (issueId: string) => mrFacts(issueId));
    const ready = await listReadyIssuesForProject('/repos/gl', gitlabMono([mr('feature/min-1', 11)], facts));
    expect(ready).toEqual([{ issueId: 'MIN-1', title: 'MR 11', pr: 11 }]);
    expect(facts).toHaveBeenCalledWith('MIN-1', expect.objectContaining({ iid: 11 }));
  });

  it('is not ready without a named approver, a green pipeline, or mergeability', async () => {
    const byIssue: Record<string, Partial<PrFacts>> = {
      'MIN-1': { approved: false },
      'MIN-2': { checks: 'pending' },
      'MIN-3': { mergeable: null },
    };
    const ready = await listReadyIssuesForProject('/repos/gl', gitlabMono(
      [mr('feature/min-1', 1), mr('feature/min-2', 2), mr('feature/min-3', 3)],
      async (issueId) => mrFacts(issueId, byIssue[issueId]),
    ));
    expect(ready).toEqual([]);
  });

  it('rules out draft, conflicting and merged MRs from the listing without a facts read', async () => {
    const facts = vi.fn(async (issueId: string) => mrFacts(issueId));
    const ready = await listReadyIssuesForProject('/repos/gl', gitlabMono([
      mr('feature/min-1', 1, { draft: true }),
      mr('feature/min-2', 2, { has_conflicts: true }),
      mr('feature/min-3', 3, { state: 'merged', merged_at: '2026-11-14T10:00:00Z' }),
      mr('main', 4),
    ], facts));
    expect(ready).toEqual([]);
    expect(facts).not.toHaveBeenCalled();
  });

  it('throws, never answers "not ready", when the listing or an MR read fails', async () => {
    await expect(listReadyIssuesForProject('/repos/gl', {
      projectConfig: () => GITLAB_MONO, forgeOf: () => 'gitlab', readMergeRequests: async () => null,
    })).rejects.toBeInstanceOf(ReadySetUnavailableError);
    await expect(listReadyIssuesForProject('/repos/gl', gitlabMono(
      [mr('feature/min-1', 1)],
      async (issueId) => mrFacts(issueId, { approved: false, error: 'GitLab MR approvals read failed for !1: 502' }),
    ))).rejects.toThrow(/approvals read failed/);
  });
});

describe('listReadyIssuesForProject — the per-MR facts cache', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads an unchanged MR once, again after a push, and keeps a failed read only 15 seconds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-14T12:00:00Z'));
    let fail = false;
    const facts = vi.fn(async (issueId: string) => (fail ? mrFacts(issueId, { error: 'view failed' }) : mrFacts(issueId)));
    let rows = [mr('feature/min-1', 1)];
    const deps: ReadySetDeps = { ...gitlabMono([], facts), readMergeRequests: async () => rows };

    await listReadyIssuesForProject('/repos/gl', deps);
    await listReadyIssuesForProject('/repos/gl', deps);
    expect(facts).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await listReadyIssuesForProject('/repos/gl', deps);
    expect(facts).toHaveBeenCalledTimes(1);

    rows = [mr('feature/min-1', 1, { sha: 'pushed' })];
    await listReadyIssuesForProject('/repos/gl', deps);
    expect(facts).toHaveBeenCalledTimes(2);

    rows = [mr('feature/min-1', 1, { sha: 'pushed-again' })];
    fail = true;
    await expect(listReadyIssuesForProject('/repos/gl', deps)).rejects.toBeInstanceOf(ReadySetUnavailableError);
    fail = false;
    // #5792: the derived state polls this cache too, so a failure is kept
    // briefly instead of re-read on every poll; the next tick reads again.
    await expect(listReadyIssuesForProject('/repos/gl', deps)).rejects.toBeInstanceOf(ReadySetUnavailableError);
    expect(facts).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(listReadyIssuesForProject('/repos/gl', deps)).resolves.toHaveLength(1);
    expect(facts).toHaveBeenCalledTimes(4);
  });
});

describe('listReadyIssuesForProject — freshFactsFor (PAN-6908)', () => {
  it('reads the MR again although the cache holds approved facts, and sees a revoked approval', async () => {
    let approved = true;
    const facts = vi.fn(async (issueId: string) => mrFacts(issueId, { approved }));
    const deps = gitlabMono([mr('feature/min-1', 1)], facts);
    expect(await listReadyIssuesForProject('/repos/gl', deps)).toHaveLength(1);

    approved = false;
    expect(await listReadyIssuesForProject('/repos/gl', deps)).toHaveLength(1);
    expect(await listReadyIssuesForProject('/repos/gl', { ...deps, freshFactsFor: new Set(['MIN-1']) })).toEqual([]);
    expect(facts).toHaveBeenCalledTimes(2);
  });

  it("reads every member MR of the named issue and no other issue's", async () => {
    const facts = vi.fn(async (issueId: string) => mrFacts(issueId));
    const ready = await listReadyIssuesForProject('/repos/myn', {
      ...poly({
        '/repos/myn/frontend': [mr('feature/min-1', 1), mr('feature/min-2', 2)],
        '/repos/myn/api': [mr('feature/min-1', 3), mr('feature/min-2', 4)],
      }, {}, facts),
      freshFactsFor: new Set(['MIN-1']),
    });

    expect(ready.map((issue) => issue.issueId)).toEqual(['MIN-1']);
    expect(facts.mock.calls.map(([issueId]) => issueId)).toEqual(['MIN-1', 'MIN-1']);
  });

  it('throws, never answers "not ready", when the read fails', async () => {
    const deps = gitlabMono([mr('feature/min-1', 1)], async (issueId) => mrFacts(issueId, { error: 'approvals read failed' }));
    await expect(listReadyIssuesForProject('/repos/gl', { ...deps, freshFactsFor: new Set(['MIN-1']) }))
      .rejects.toBeInstanceOf(ReadySetUnavailableError);
  });
});

describe('listReadyIssuesForProject — polyrepo', () => {
  it('is ready only when every member repo PR/MR for the issue is ready', async () => {
    const ready = await listReadyIssuesForProject('/repos/myn', poly(
      {
        '/repos/myn/frontend': [mr('feature/min-1', 1), mr('feature/min-2', 2)],
        '/repos/myn/api': [mr('feature/min-1', 7), mr('feature/min-2', 8)],
      },
      { '/repos/myn/myn-skills': [ghRow('feature/min-2', 30, { reviewDecision: null })] },
      async (issueId) => mrFacts(issueId),
    ));
    // MIN-2's GitHub member PR has no approval, so MIN-2 is not ready.
    expect(ready).toEqual([{ issueId: 'MIN-1', title: 'MR 1', pr: 1 }]);
  });

  it("one repo's draft MR makes the issue not ready", async () => {
    const ready = await listReadyIssuesForProject('/repos/myn', poly(
      {
        '/repos/myn/frontend': [mr('feature/min-1', 1)],
        '/repos/myn/api': [mr('feature/min-1', 7, { draft: true })],
      },
      {},
      async (issueId) => mrFacts(issueId),
    ));
    expect(ready).toEqual([]);
  });

  it('a member repo whose listing fails makes the whole set unavailable', async () => {
    await expect(listReadyIssuesForProject('/repos/myn', poly(
      { '/repos/myn/frontend': [mr('feature/min-1', 1)], '/repos/myn/api': null },
      {},
      async (issueId) => mrFacts(issueId),
    ))).rejects.toBeInstanceOf(ReadySetUnavailableError);
  });

  it('memberReposForProject keeps writable repos with their own forge and branch prefix', () => {
    const config = {
      name: 'myn', path: '/repos/myn', gitlab_repo: 'eltmon/mind-your-now',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'fe', path: 'frontend', branch_prefix: 'feature/' },
          { name: 'skills', path: 'myn-skills', branch_prefix: 'feat/', remote: 'github' },
          { name: 'vendor', path: 'vendor', readonly: true },
        ],
      },
    } as unknown as ProjectConfig;
    expect(memberReposForProject('/repos/myn', config)).toEqual([
      { repoKey: 'fe', repoPath: '/repos/myn/frontend', forge: 'gitlab', branchPrefix: 'feature/' },
      { repoKey: 'skills', repoPath: '/repos/myn/myn-skills', forge: 'github', branchPrefix: 'feat/' },
    ]);
  });
});

describe('listReadyIssuesForProject — polyrepo GitHub members (PAN-5638)', () => {
  it("is ready when the member PR's own facts show a marker approval", async () => {
    const row = ghRow('feature/min-1', 30, { reviewDecision: null });
    const facts = vi.fn(async (issueId: string, r: GhPrRow) => ghFacts(issueId, { headSha: r.headRefOid ?? null, approved: true }));
    const ready = await listReadyIssuesForProject('/repos/myn', poly({}, { '/repos/myn/myn-skills': [row] }, undefined, facts));
    expect(ready).toEqual([{ issueId: 'MIN-1', title: 'PR 30', pr: 30 }]);
    expect(facts).toHaveBeenCalledTimes(1);
    expect(facts).toHaveBeenCalledWith('MIN-1', row);
  });

  it('is not ready when the member PR facts show no approval, or a newer head', async () => {
    const notApproved = await listReadyIssuesForProject('/repos/myn', poly(
      {}, { '/repos/myn/myn-skills': [ghRow('feature/min-1', 30, { reviewDecision: null })] }, undefined,
      async (issueId, r) => ghFacts(issueId, { headSha: r.headRefOid ?? null, approved: false }),
    ));
    expect(notApproved).toEqual([]);

    const staleHead = await listReadyIssuesForProject('/repos/myn', poly(
      {}, { '/repos/myn/myn-skills': [ghRow('feature/min-2', 31, { reviewDecision: null })] }, undefined,
      async (issueId) => ghFacts(issueId, { headSha: 'other', approved: true }),
    ));
    expect(staleHead).toEqual([]);
  });

  it('rules a row in or out from the listing without a facts read', async () => {
    const facts = vi.fn();
    const ready = await listReadyIssuesForProject('/repos/myn', poly({}, {
      '/repos/myn/myn-skills': [
        ghRow('feature/min-1', 1, { reviewDecision: 'APPROVED' }),
        ghRow('feature/min-2', 2, { isDraft: true }),
        ghRow('feature/min-3', 3, { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }),
        ghRow('feature/min-4', 4, { mergeable: 'CONFLICTING' }),
        ghRow('feature/min-5', 5, { reviewDecision: 'CHANGES_REQUESTED' }),
      ],
    }, undefined, facts));
    expect(ready).toEqual([{ issueId: 'MIN-1', title: 'PR 1', pr: 1 }]);
    expect(facts).not.toHaveBeenCalled();
  });

  it('throws, never answers "not ready", when a member PR read fails', async () => {
    await expect(listReadyIssuesForProject('/repos/myn', poly(
      {}, { '/repos/myn/myn-skills': [ghRow('feature/min-1', 30, { reviewDecision: null })] }, undefined,
      async (issueId) => ghFacts(issueId, { error: 'gh pr view failed' }),
    ))).rejects.toBeInstanceOf(ReadySetUnavailableError);
  });
});

describe('listReadyIssuesForProject — the per-member-PR-head facts cache (GitHub, PAN-5638)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads a member PR head once per minute, again after a push, and never keeps a failed read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-14T12:00:00Z'));
    let fail = false;
    const facts = vi.fn(async (issueId: string, row: GhPrRow) => (fail
      ? ghFacts(issueId, { error: 'view failed' })
      : ghFacts(issueId, { headSha: row.headRefOid ?? null, approved: true })));
    let rows = [ghRow('feature/min-1', 30, { reviewDecision: null })];
    const deps: ReadySetDeps = {
      projectConfig: () => POLY,
      forgeOf: () => 'gitlab',
      memberRepos: () => POLY_REPOS,
      readMergeRequests: async () => [],
      readOpenPullRequests: async (repoPath) => (repoPath === '/repos/myn/myn-skills' ? rows : []),
      githubPrFacts: facts,
    };

    await listReadyIssuesForProject('/repos/myn', deps);
    await listReadyIssuesForProject('/repos/myn', deps);
    expect(facts).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    await listReadyIssuesForProject('/repos/myn', deps);
    expect(facts).toHaveBeenCalledTimes(2);

    rows = [ghRow('feature/min-1', 30, { reviewDecision: null, headRefOid: 'pushed' })];
    await listReadyIssuesForProject('/repos/myn', deps);
    expect(facts).toHaveBeenCalledTimes(3);

    rows = [ghRow('feature/min-1', 30, { reviewDecision: null, headRefOid: 'pushed-again' })];
    fail = true;
    await expect(listReadyIssuesForProject('/repos/myn', deps)).rejects.toBeInstanceOf(ReadySetUnavailableError);
    fail = false;
    await expect(listReadyIssuesForProject('/repos/myn', deps)).resolves.toHaveLength(1);
    expect(facts).toHaveBeenCalledTimes(5);
  });
});

// PAN-5641: the merge-train board judges a polyrepo car member by member
// through the ready set's own reads and caches.
describe('readMemberPrFacts', () => {
  it('reads a GitHub member PR through the cache the ready set fills', async () => {
    const facts = vi.fn(async (issueId: string, row: GhPrRow) => ghFacts(issueId, { headSha: row.headRefOid ?? null, approved: true }));
    const deps: ReadySetDeps = {
      projectConfig: () => POLY,
      forgeOf: () => 'gitlab',
      memberRepos: () => POLY_REPOS,
      readMergeRequests: async () => [],
      readOpenPullRequests: async (repoPath) => (repoPath === '/repos/myn/myn-skills' ? [ghRow('feature/min-1', 30, { reviewDecision: null })] : []),
      githubPrFacts: facts,
    };
    await expect(listReadyIssuesForProject('/repos/myn', deps)).resolves.toHaveLength(1);

    const read = await readMemberPrFacts(POLY_REPOS[2]!, 'MIN-1', {
      number: 30, url: 'https://github.com/eltmon/x/pull/30', headSha: 'sha-30', branch: 'feature/min-1',
    }, { githubPrFacts: facts });

    expect(read).toMatchObject({ approved: true, headSha: 'sha-30' });
    expect(facts).toHaveBeenCalledTimes(1);
  });

  it('reads a GitLab member MR by its row and marks a ci: none member', async () => {
    const facts = vi.fn(async (issueId: string, row: { iid?: number; sha?: string; web_url?: string; source_branch?: string }) => mrFacts(issueId, {
      checks: 'none', number: row.iid ?? null, headSha: row.sha ?? null, url: row.web_url ?? null, headBranch: row.source_branch ?? null,
    }));
    const read = await readMemberPrFacts({ ...POLY_REPOS[0]!, ciNone: true }, 'MIN-1', {
      number: 11, url: 'https://gitlab.com/x/fe/-/merge_requests/11', headSha: 'mrsha-11', branch: 'feature/min-1',
    }, { gitlabMrFacts: facts });

    expect(facts).toHaveBeenCalledWith('MIN-1', expect.objectContaining({ iid: 11, sha: 'mrsha-11', source_branch: 'feature/min-1' }));
    expect(read).toMatchObject({ number: 11, headSha: 'mrsha-11', checks: 'none', ciNone: true });
  });
});

describe('ci: none members (PAN-5637)', () => {
  beforeEach(() => _resetReadySetCacheForTests());

  const INFRA_REPOS_PLAIN: ReadySetRepo[] = [
    { repoKey: 'api', repoPath: '/repos/myn/api', forge: 'gitlab', branchPrefix: 'feature/' },
    { repoKey: 'infra', repoPath: '/repos/myn/infra', forge: 'gitlab', branchPrefix: 'feature/' },
  ];
  const INFRA_CI_NONE_REPOS: ReadySetRepo[] = [
    INFRA_REPOS_PLAIN[0]!,
    { ...INFRA_REPOS_PLAIN[1]!, ciNone: true },
  ];

  function min1144(infraChecks: PrFacts['checks']) {
    return poly(
      {
        '/repos/myn/api': [mr('feature/min-1144', 108)],
        '/repos/myn/infra': [mr('feature/min-1144', 19)],
      },
      {},
      async (issueId, row) => mrFacts(issueId, { checks: row.iid === 19 ? infraChecks : 'green' }),
    );
  }

  it('admits an issue whose ci: none member MR reports no checks', async () => {
    const ready = await listReadyIssuesForProject('/repos/myn', { ...min1144('none'), memberRepos: () => INFRA_CI_NONE_REPOS });
    expect(ready).toEqual([{ issueId: 'MIN-1144', title: 'MR 108', pr: 108 }]);
  });

  it('refuses the same issue when the member does not declare ci: none', async () => {
    const ready = await listReadyIssuesForProject('/repos/myn', { ...min1144('none'), memberRepos: () => INFRA_REPOS_PLAIN });
    expect(ready).toEqual([]);
  });

  it('still refuses a ci: none member MR with red checks', async () => {
    const ready = await listReadyIssuesForProject('/repos/myn', { ...min1144('red'), memberRepos: () => INFRA_CI_NONE_REPOS });
    expect(ready).toEqual([]);
  });

  it('still refuses a ci: none member MR with pending checks', async () => {
    const ready = await listReadyIssuesForProject('/repos/myn', { ...min1144('pending'), memberRepos: () => INFRA_CI_NONE_REPOS });
    expect(ready).toEqual([]);
  });

  // #6830: GitHub reports a PR with no checks as an empty rollup, which the listing reads as `pending`.
  describe('a GitHub member (#6830)', () => {
    const ready = (row: Partial<GhPrRow>, checks: PrFacts['checks'], ciNone: boolean) => listReadyIssuesForProject('/repos/myn', {
      ...poly(
        {}, { '/repos/myn/myn-skills': [ghRow('feature/min-1', 30, row)] }, undefined,
        async (issueId, r) => ghFacts(issueId, { headSha: r.headRefOid ?? null, approved: true, checks }),
      ),
      memberRepos: () => [{ ...POLY_REPOS[2]!, ...(ciNone ? { ciNone: true } : {}) }],
    });
    const READY = [{ issueId: 'MIN-1', title: 'PR 30', pr: 30 }];

    it.each(['APPROVED', null])('is ready with no checks only when it declares ci: none (review decision %s)', async (reviewDecision) => {
      const row = { reviewDecision, statusCheckRollup: [] };

      expect(await ready(row, 'none', true)).toEqual(READY);
      expect(await ready(row, 'none', false)).toEqual([]);
    });

    it('still refuses running or failed checks', async () => {
      const running = [{ status: 'IN_PROGRESS', conclusion: null }];
      const failed = [{ status: 'COMPLETED', conclusion: 'FAILURE' }];

      expect(await ready({ statusCheckRollup: running }, 'pending', true)).toEqual([]);
      expect(await ready({ statusCheckRollup: failed }, 'red', true)).toEqual([]);
      // A check that appeared after the listing.
      expect(await ready({ reviewDecision: null, statusCheckRollup: [] }, 'pending', true)).toEqual([]);
    });

    it('readMemberPrFacts marks its facts, so the board and the batch promote apply the waiver', async () => {
      const row = { number: 30, url: 'https://github.com/eltmon/x/pull/30', headSha: 'sha-30', branch: 'feature/min-1' };
      const githubPrFacts = async (issueId: string) => ghFacts(issueId, { checks: 'none' });

      expect(await readMemberPrFacts({ ...POLY_REPOS[2]!, ciNone: true }, 'MIN-1', row, { githubPrFacts })).toMatchObject({ checks: 'none', ciNone: true });
      expect((await readMemberPrFacts(POLY_REPOS[2]!, 'MIN-1', row, { githubPrFacts })).ciNone).toBeUndefined();
    });
  });

  it('memberReposForProject carries ciNone from the config', () => {
    const config = {
      name: 'myn', path: '/repos/myn', gitlab_repo: 'eltmon/mind-your-now',
      workspace: {
        type: 'polyrepo',
        repos: [
          { name: 'infra', path: 'infra', ci: 'none' },
          { name: 'api', path: 'api' },
        ],
      },
    } as unknown as ProjectConfig;
    const repos = memberReposForProject('/repos/myn', config);
    expect(repos.find((r) => r.repoKey === 'infra')?.ciNone).toBe(true);
    expect('ciNone' in (repos.find((r) => r.repoKey === 'api') ?? {})).toBe(false);
  });
});

describe('mergedIssueIdsForProject', () => {
  it('GitHub monorepo: merged feature PRs only', async () => {
    const ids = await mergedIssueIdsForProject('/repos/gh', {
      projectConfig: () => null,
      forgeOf: () => 'github',
      readAllPullRequests: async () => [
        ghRow('feature/pan-1', 1, { state: 'MERGED', mergedAt: '2026-11-14T10:00:00Z' }),
        ghRow('feature/pan-2', 2),
        ghRow('strike/pan-3', 3, { state: 'MERGED', mergedAt: '2026-11-14T10:00:00Z' }),
        ghRow('main', 4, { state: 'MERGED', mergedAt: '2026-11-14T10:00:00Z' }),
      ],
    });
    expect([...ids]).toEqual(['PAN-1']);
  });

  it('polyrepo: a merged MR or PR in any member repo', async () => {
    const ids = await mergedIssueIdsForProject('/repos/myn', poly(
      {
        '/repos/myn/frontend': [mr('feature/min-1', 1, { state: 'merged', merged_at: '2026-11-14T10:00:00Z' })],
        '/repos/myn/api': [mr('feature/min-2', 2)],
      },
      { '/repos/myn/myn-skills': [ghRow('feature/min-3', 3, { state: 'MERGED', mergedAt: '2026-11-14T10:00:00Z' })] },
      undefined,
    ));
    expect([...ids].sort()).toEqual(['MIN-1', 'MIN-3']);
  });

  it('throws when a listing cannot be read', async () => {
    await expect(mergedIssueIdsForProject('/repos/gl', {
      projectConfig: () => GITLAB_MONO, forgeOf: () => 'gitlab', readMergeRequests: async () => null,
    })).rejects.toBeInstanceOf(ReadySetUnavailableError);
  });
});

describe('fetchOpenMergeRequests (the GitLab listing)', () => {
  const page = (n: number, start: number) => Array.from({ length: n }, (_, i) => mr(`feature/min-${start + i}`, start + i));

  it('reads every open page', async () => {
    const queries: string[] = [];
    const rows = await fetchOpenMergeRequests(async (query) => {
      queries.push(query);
      return query.endsWith('page=1') ? page(100, 1) : page(3, 101);
    });
    expect(queries).toEqual([
      'state=opened&per_page=100&page=1',
      'state=opened&per_page=100&page=2',
    ]);
    expect(rows).toHaveLength(103);
  });

  it('fails the whole listing when any page fails', async () => {
    await expect(fetchOpenMergeRequests(async (query) => {
      if (query.includes('page=2')) throw new Error('502');
      return page(100, 1);
    })).rejects.toThrow('502');
  });
});
