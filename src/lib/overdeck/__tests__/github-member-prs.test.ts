/**
 * PAN-5791: a GitHub polyrepo issue's PR is read from its member repos, never
 * from the project root, which is a wrapper directory and not a git repo. The
 * GitHub twin of the polyrepo cases in `gitlab-mr-listing.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedProjectRepo } from '../../project-repos.js';
import type { GhPrRow } from '../pr-listing.js';

const mockFindProjectByPath = vi.hoisted(() => vi.fn());
const mockResolveProjectFromIssueSync = vi.hoisted(() => vi.fn());
vi.mock('../../projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../projects.js')>()),
  findProjectByPath: mockFindProjectByPath,
  resolveProjectFromIssueSync: mockResolveProjectFromIssueSync,
}));

const mockResolveProjectReposForIssue = vi.hoisted(() => vi.fn());
vi.mock('../../project-repos.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../project-repos.js')>()),
  resolveProjectReposForIssue: mockResolveProjectReposForIssue,
}));

/** The default readers: a root read is the bug, so the root listing throws. */
const forge = vi.hoisted(() => ({
  readRepoPullRequests: vi.fn<(repoPath: string) => Promise<unknown[] | null>>(),
  listRepoPullRequests: vi.fn<(repoPath: string) => Promise<unknown[]>>(),
  readMergedPullRequestForBranch: vi.fn<(repoPath: string, branch: string) => Promise<unknown>>(),
}));
vi.mock('../pr-listing.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pr-listing.js')>()),
  readRepoPullRequests: forge.readRepoPullRequests,
  listRepoPullRequests: forge.listRepoPullRequests,
  readMergedPullRequestForBranch: forge.readMergedPullRequestForBranch,
}));

import { choosePrForBranch, getDerivedIssueState, loadIssueStatesForProject, prFromGhRow } from '../derived-issue-state.js';
import { gitHubPrSources, loadGitHubMemberPrsForIssues } from '../github-member-prs.js';

const READERS = { toPr: prFromGhRow, choose: choosePrForBranch };
const BOTLAND = { name: 'botland', path: '/poly', github_repo: 'eltmon/bot-land', workspace: { type: 'polyrepo' } };

function repo(repoKey: string, overrides: Partial<ResolvedProjectRepo> = {}): ResolvedProjectRepo {
  return {
    projectKey: 'botland', projectPath: '/poly', repoKey, repoPath: `/poly/${repoKey}`, forge: 'github',
    sourceBranch: 'feature/bot-7', targetBranch: 'main', mergeOrder: 0, required: true, ...overrides,
  };
}

function openRow(number: number, overrides: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number, url: `https://github.com/eltmon/bot-land/pull/${number}`, state: 'OPEN', headRefName: 'feature/bot-7',
    headRefOid: `sha-${number}`, isDraft: false, mergeable: 'MERGEABLE', reviewDecision: null, mergedAt: null,
    statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
    ...overrides,
  };
}

function mergedRow(number: number): GhPrRow {
  return openRow(number, { state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' });
}

/** Loader deps that keep the batch off the tracker, git and the pane inventory. */
const QUIET = {
  panes: [],
  issues: { 'BOT-7': { open: true, labels: [] } },
  isDeftPipeline: async () => false,
  readPrOutsidePipeline: async () => undefined,
  readBranch: async () => null,
  readWorkStart: () => null,
};

beforeEach(() => {
  mockFindProjectByPath.mockReset().mockReturnValue(BOTLAND);
  mockResolveProjectFromIssueSync.mockReset();
  mockResolveProjectReposForIssue.mockReset().mockReturnValue([repo('web'), repo('infra')]);
  forge.readRepoPullRequests.mockReset();
  forge.listRepoPullRequests.mockReset().mockRejectedValue(new Error('fatal: not a git repository'));
  forge.readMergedPullRequestForBranch.mockReset();
});

describe('gitHubPrSources', () => {
  it('reads each member GitHub repo, writable members first, never the root or a GitLab member', () => {
    const sources = gitHubPrSources('BOT-7', '/poly', () => [
      repo('docs', { required: false }),
      repo('api', { forge: 'gitlab' }),
      repo('web'),
      repo('infra', { sourceBranch: 'infra/bot-7', ciNone: true }),
      repo('botland', { repoPath: '/poly' }),
    ]);

    expect(sources).toEqual([
      { repoPath: '/poly/web', branch: 'feature/bot-7' },
      { repoPath: '/poly/infra', branch: 'infra/bot-7', ciNone: true },
      { repoPath: '/poly/docs', branch: 'feature/bot-7', readOnly: true },
    ]);
  });
});

describe('derived state for a polyrepo GitHub issue', () => {
  it('finds the PR in a member repo and never lists at the project root', async () => {
    const listPullRequests = vi.fn(async () => []);
    const readMemberPullRequests = vi.fn(async (repoPath: string) => (repoPath === '/poly/infra' ? [openRow(42)] : []));

    const states = await loadIssueStatesForProject('/poly', ['BOT-7'], { ...QUIET, listPullRequests, readMemberPullRequests });

    expect(states.get('BOT-7')).toMatchObject({ state: 'in-review', pr: { number: 42 } });
    expect(readMemberPullRequests.mock.calls.map(([repoPath]) => repoPath).sort()).toEqual(['/poly/infra', '/poly/web']);
    expect(listPullRequests).not.toHaveBeenCalled();
  });

  it('reads each member listing once for a batch of issues', async () => {
    mockResolveProjectReposForIssue.mockImplementation((issueId: string) => [
      repo('web', { sourceBranch: `feature/${issueId.toLowerCase()}` }),
      repo('infra', { sourceBranch: `feature/${issueId.toLowerCase()}` }),
    ]);
    const issueIds = Array.from({ length: 40 }, (_, i) => `BOT-${i + 1}`);
    const readMemberPullRequests = vi.fn(async (repoPath: string) => (
      repoPath === '/poly/web' ? [openRow(9, { headRefName: 'feature/bot-9' })] : []
    ));

    const states = await loadIssueStatesForProject('/poly', issueIds, {
      ...QUIET, issues: Object.fromEntries(issueIds.map((id) => [id, { open: true, labels: [] }])), readMemberPullRequests,
    });

    expect(readMemberPullRequests).toHaveBeenCalledTimes(2);
    expect(states.get('BOT-9')?.pr?.number).toBe(9);
    expect(states.get('BOT-10')?.pr).toBeUndefined();
  });

  // A polyrepo merge that stopped partway leaves web's PR merged and infra's
  // open. The issue is not merged, so its retry can resume (review of PAN-5680).
  it('prefers an open member PR over a merged one in an earlier repo', async () => {
    const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
      ...QUIET,
      readMemberPullRequests: async (repoPath) => (repoPath === '/poly/web' ? [mergedRow(7)] : [openRow(43)]),
    });

    expect(states.get('BOT-7')).toMatchObject({ state: 'in-review', pr: { number: 43 } });
  });

  // An unread member could hold the open PR, so a merged PR in another repo
  // is not proof the issue merged.
  it('reports no PR, not merged, when another member listing failed', async () => {
    const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
      ...QUIET,
      perIssuePrIds: new Set(['BOT-7']),
      readMemberPullRequests: async (repoPath) => (repoPath === '/poly/infra' ? null : [mergedRow(8)]),
    });

    expect(states.get('BOT-7')?.state).not.toBe('merged');
    expect(states.get('BOT-7')?.pr).toBeUndefined();
    expect(forge.readMergedPullRequestForBranch).not.toHaveBeenCalled();
  });

  it('falls back to a merged member PR when no repo has an open one', async () => {
    const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
      ...QUIET,
      readMemberPullRequests: async (repoPath) => (repoPath === '/poly/infra' ? [mergedRow(44)] : []),
    });

    expect(states.get('BOT-7')).toMatchObject({ state: 'merged' });
  });

  it('reads a backfilled issue\'s merged PR from the member repos, never from the root (PAN-5310)', async () => {
    forge.readMergedPullRequestForBranch.mockImplementation(async (repoPath) => (repoPath === '/poly/infra' ? mergedRow(45) : null));

    const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
      ...QUIET, perIssuePrIds: new Set(['BOT-7']), readMemberPullRequests: async () => [],
    });

    expect(states.get('BOT-7')).toMatchObject({ state: 'merged' });
    expect(forge.readMergedPullRequestForBranch.mock.calls).toEqual([['/poly/web', 'feature/bot-7'], ['/poly/infra', 'feature/bot-7']]);
  });

  it('the single-issue loader reads the member repos through the default reader', async () => {
    mockResolveProjectFromIssueSync.mockReturnValue({ projectKey: 'botland', projectPath: '/poly' });
    forge.readRepoPullRequests.mockImplementation(async (repoPath) => (repoPath === '/poly/web' ? [openRow(46)] : []));

    const state = await getDerivedIssueState('BOT-7', {
      panes: [], issue: { open: true, labels: [] }, isDeftPipeline: async () => false,
      readPrOutsidePipeline: async () => undefined, readBranch: async () => null, readWorkStart: () => null,
    });

    expect(state).toMatchObject({ state: 'in-review', pr: { number: 46 } });
    expect(forge.readRepoPullRequests.mock.calls.map(([repoPath]) => repoPath).sort()).toEqual(['/poly/infra', '/poly/web']);
    expect(forge.listRepoPullRequests).not.toHaveBeenCalled();
  });
});

describe('a polyrepo GitHub issue with several open member PRs', () => {
  const load = (rowsByRepo: Record<string, GhPrRow[] | null>) => loadGitHubMemberPrsForIssues('/poly', ['BOT-7'], READERS, {
    readPullRequests: async (repoPath) => rowsByRepo[repoPath] ?? [],
  });

  it('takes the first member\'s identity and the worst checks across them', async () => {
    const prs = await load({
      '/poly/web': [openRow(50)],
      '/poly/infra': [openRow(51, { statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] })],
    });

    expect(prs.get('BOT-7')).toMatchObject({ number: 50, checks: 'red', mergeable: true });
  });

  it('is mergeable only when every open member PR is', async () => {
    const conflicting = await load({ '/poly/web': [openRow(52)], '/poly/infra': [openRow(53, { mergeable: 'CONFLICTING' })] });
    const unknown = await load({ '/poly/web': [openRow(52)], '/poly/infra': [openRow(53, { mergeable: 'UNKNOWN' })] });

    expect(conflicting.get('BOT-7')?.mergeable).toBe(false);
    expect(unknown.get('BOT-7')?.mergeable).toBeNull();
  });

  it('changes requested on any member wins, and the issue is approved only when every member PR is', async () => {
    const approved = openRow(56, { reviewDecision: 'APPROVED' });
    const rejected = await load({ '/poly/web': [approved], '/poly/infra': [openRow(57, { reviewDecision: 'CHANGES_REQUESTED' })] });
    const undecided = await load({ '/poly/web': [approved], '/poly/infra': [openRow(57)] });
    const all = await load({ '/poly/web': [approved], '/poly/infra': [openRow(57, { reviewDecision: 'APPROVED' })] });

    expect(rejected.get('BOT-7')).toMatchObject({ number: 56, reviewState: 'changes-requested' });
    expect(undecided.get('BOT-7')?.reviewState).toBe('none');
    expect(all.get('BOT-7')?.reviewState).toBe('approved');
  });

  it('derives changes-requested, never ready, when a later member PR has changes requested', async () => {
    const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
      ...QUIET,
      approvalAtHead: () => true,
      readMemberPullRequests: async (repoPath) => (
        repoPath === '/poly/web' ? [openRow(58, { reviewDecision: 'APPROVED' })] : [openRow(59, { reviewDecision: 'CHANGES_REQUESTED' })]
      ),
    });

    expect(states.get('BOT-7')?.state).toBe('changes-requested');
  });

  // Review of PAN-5791: the gate's approval answer is kept per PR head, so the
  // first member's answer must not stand for a member nobody approved.
  describe('ready needs the merge gate\'s approval at every member head', () => {
    const rows = (repoPath: string) => (
      repoPath === '/poly/web' ? [openRow(60, { reviewDecision: 'APPROVED' })] : [openRow(61)]
    );
    const approvedOnly = (...heads: string[]) => (_issueId: string, headSha: string | null | undefined) => (
      heads.includes(headSha ?? '') ? true : undefined
    );

    it('stays in-review when only the first member PR is approved at its head', async () => {
      const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
        ...QUIET, approvalAtHead: approvedOnly('sha-60'), readMemberPullRequests: async (repoPath) => rows(repoPath),
      });

      expect(states.get('BOT-7')?.state).toBe('in-review');
    });

    it('stays in-review when the gate answered false for a later member head', async () => {
      const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
        ...QUIET,
        approvalAtHead: (_issueId, headSha) => headSha === 'sha-60',
        readMemberPullRequests: async (repoPath) => rows(repoPath),
      });

      expect(states.get('BOT-7')?.state).toBe('in-review');
    });

    it('derives ready once every member PR is approved at its head', async () => {
      const states = await loadIssueStatesForProject('/poly', ['BOT-7'], {
        ...QUIET, approvalAtHead: approvedOnly('sha-60', 'sha-61'), readMemberPullRequests: async (repoPath) => rows(repoPath),
      });

      expect(states.get('BOT-7')?.state).toBe('ready');
    });

    it('the single-issue loader applies the same rule', async () => {
      mockResolveProjectFromIssueSync.mockReturnValue({ projectKey: 'botland', projectPath: '/poly' });
      forge.readRepoPullRequests.mockImplementation(async (repoPath) => rows(repoPath));
      const single = {
        panes: [], issue: { open: true, labels: [] }, isDeftPipeline: async () => false,
        readPrOutsidePipeline: async () => undefined, readBranch: async () => null, readWorkStart: () => null,
      };

      const first = await getDerivedIssueState('BOT-7', { ...single, approvalAtHead: approvedOnly('sha-60') });
      const both = await getDerivedIssueState('BOT-7', { ...single, approvalAtHead: approvedOnly('sha-60', 'sha-61') });

      expect(first.state).toBe('in-review');
      expect(both.state).toBe('ready');
    });
  });

  // #6830: the unread member may hold an unapproved PR, so the readable ones are not the whole issue.
  describe('when a member listing failed', () => {
    const approvedRow = openRow(62, { reviewDecision: 'APPROVED' });
    const stateWith = async (rowsByRepo: Record<string, GhPrRow[] | null>, deps = {}) => (await loadIssueStatesForProject('/poly', ['BOT-7'], {
      ...QUIET, approvalAtHead: () => true, readMemberPullRequests: async (repoPath) => rowsByRepo[repoPath] ?? null, ...deps,
    })).get('BOT-7');

    it.each(['/poly/web', '/poly/infra'])('an unread writable member (%s) holds ready', async (unread) => {
      const readable = { '/poly/web': [approvedRow], '/poly/infra': [approvedRow] };

      expect((await stateWith(readable))?.state).toBe('ready');
      expect(await stateWith({ ...readable, [unread]: null })).toMatchObject({ state: 'in-review', pr: { number: 62, mergeable: null } });
    });

    it('an unread writable member holds ready for an issue on Deft\'s pipeline, which needs no approval', async () => {
      const deft = { approvalAtHead: () => undefined, isDeftPipeline: async () => true };

      expect((await stateWith({ '/poly/web': [approvedRow], '/poly/infra': [] }, deft))?.state).toBe('ready');
      expect((await stateWith({ '/poly/web': [approvedRow], '/poly/infra': null }, deft))?.state).toBe('in-review');
    });

    it('a known conflict still wins over the unread member', async () => {
      const state = await stateWith({ '/poly/web': [openRow(63, { mergeable: 'CONFLICTING' })], '/poly/infra': null });

      expect(state?.pr?.mergeable).toBe(false);
    });

    it('an unread read-only member does not hold ready', async () => {
      mockResolveProjectReposForIssue.mockReturnValue([repo('web'), repo('docs', { required: false })]);

      expect((await stateWith({ '/poly/web': [approvedRow], '/poly/docs': null }))?.state).toBe('ready');
    });
  });

  it('a member that declares ci: none passes with no checks, and one without it stays pending', async () => {
    const rows = { '/poly/web': [openRow(54)], '/poly/infra': [openRow(55, { statusCheckRollup: [] })] };

    expect((await load(rows)).get('BOT-7')?.checks).toBe('pending');
    mockResolveProjectReposForIssue.mockReturnValue([repo('web'), repo('infra', { ciNone: true })]);
    expect((await load(rows)).get('BOT-7')?.checks).toBe('green');
  });
});
