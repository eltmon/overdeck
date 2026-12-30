/** PAN-8020: every reader of pull requests and CI asks the code repository, and every reader of the ticket its own. */
import { mkdirSync, rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ gh: vi.fn<(args: string[]) => Promise<{ stdout: string }>>() }));
vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: calls.gh }));
vi.mock('../../github-app-installations.js', async (original) => ({ ...(await original<object>()), appCoversRepo: async () => false }));

import { Effect } from 'effect';
import { pullRequestRepositoryOf } from '../../../cli/commands/task.js';
import { defaultGetIssueLabels, isAutoMergeEligible, locateTrackerIssue } from '../../cloister/auto-merge-eligibility.js';
import { listClosedByReferenceIssues, resetClosedByReferenceForTests } from '../../cloister/closed-by-reference.js';
import { verifyMergedBeforeLifecycle } from '../../cloister/merge-verification.js';
import { emptyPrFacts } from '../../cloister/pr-facts.js';
import { listVerifyingOnMainIssues, resetVerifyingListingForTests } from '../../cloister/verifying-on-main-listing.js';
import { isPlanPullRequestBody, issueReferenceLine, saysPartOfIssue } from '../../issue-pr-reference.js';
import { OVERDECK_HOME } from '../../paths.js';
import { PROJECTS_CONFIG_FILE, saveProjectsConfig, type ProjectConfig } from '../../projects.js';
import { closeIssue } from '../close-issue.js';
import { codeRepositoryOfPrefix } from '../../projects/issues-repo.js';
import { codeRepositoryFor } from '../code-repository.js';
import { readClosingPullRequest } from '../dod-closing-pr.js';
import { defaultMainVerifyRowDeps } from '../dod-gate.js';
import { defaultMainProvenanceDeps } from '../dod-main-provenance.js';

const ctx = { issueId: 'ABC-12', projectPath: '/nowhere/app', github: { owner: 'o', repo: 'tickets', number: 12 } };
const register = (extra: Partial<ProjectConfig> = {}) => saveProjectsConfig({ projects: { app: { name: 'App', path: '/nowhere/app', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets', ...extra } } });
const lines = () => calls.gh.mock.calls.map(([args]) => args.join(' '));
const answer = (reply: (line: string) => unknown) => calls.gh.mockImplementation(async (args) => {
  const value = reply(args.join(' '));
  return { stdout: typeof value === 'string' ? value : JSON.stringify(value ?? []) };
});

beforeEach(() => {
  mkdirSync(OVERDECK_HOME, { recursive: true });
  calls.gh.mockReset();
  register();
});
afterEach(() => rmSync(PROJECTS_CONFIG_FILE, { force: true }));

describe('codeRepositoryFor', () => {
  it('is the code repository of a split project, and the ticket\'s repository otherwise', () => {
    expect(codeRepositoryFor(ctx)).toEqual({ owner: 'o', repo: 'code' });
    register({ issues_repo: undefined });
    expect(codeRepositoryFor({ ...ctx, github: { owner: 'o', repo: 'code', number: 12 } })).toEqual({ owner: 'o', repo: 'code' });
  });

  it('is nothing without a ticket on GitHub, and for a project that opens no pull requests', () => {
    expect(codeRepositoryFor({ issueId: 'ABC-12' })).toBeNull();
    register({ push_policy: 'never' });
    expect(codeRepositoryFor(ctx)).toBeNull();
  });
});

describe('codeRepositoryOfPrefix', () => {
  const app = { name: 'App', path: '/nowhere/app', issue_prefix: 'ABC', github_repo: 'o/code', issues_repo: 'o/tickets' };
  const of = (...projects: Partial<ProjectConfig>[]) => {
    saveProjectsConfig({ projects: Object.fromEntries(projects.map((extra, index) => [`app${index}`, { ...app, path: `/nowhere/app${index}`, ...extra }])) });
    return codeRepositoryOfPrefix('ABC');
  };

  it('is the one code repository of a split prefix', () => {
    expect(of({})).toBe('o/code');
    expect(of({}, { github_repo: 'O/Code' })).toBe('o/code');
  });

  it('is nothing when the projects do not have the same, and without a split', () => {
    expect(of({}, { github_repo: 'o/api' })).toBeNull();
    expect(of({ issues_repo: undefined })).toBeNull();
    expect(codeRepositoryOfPrefix('XYZ')).toBeNull();
  });
});

describe('a split project', () => {
  it('does not close the ticket over an open pull request of the code repository', async () => {
    answer((line) => (line.startsWith('pr list --repo o/code') ? [{ number: 44, mergedAt: null, mergeCommit: null, isCrossRepository: false }] : line.startsWith('issue view') ? { number: 12, title: 'x', state: 'OPEN' } : []));
    const steps = await Effect.runPromise(closeIssue(ctx));
    expect(steps.find(({ step }) => step === 'close-issue:transition')).toMatchObject({ success: false, error: expect.stringContaining('open PR #44 on feature/abc-12') });
    expect(lines().filter((line) => line.startsWith('issue close'))).toEqual([]);
  });

  it('finds the merge in the code repository', async () => {
    answer(() => [{ number: 44, state: 'MERGED', mergedAt: '2026-12-26T10:00:00Z', headRefOid: 'a', isCrossRepository: false }]);
    expect(await verifyMergedBeforeLifecycle('ABC-12', '/nowhere/app')).toMatchObject({ merged: true, reason: 'GitHub PR #44 is merged' });
    expect(lines().every((line) => line.includes('--repo o/code'))).toBe(true);
  });

  it('reads checks, required checks and push runs of the code repository', async () => {
    answer((line) => (line.includes('/actions/runs') ? { total_count: 1 } : { check_runs: [], contexts: ['test'] }));
    await defaultMainVerifyRowDeps.readCheckRuns(ctx, 'abc');
    await defaultMainVerifyRowDeps.readRequiredChecks!(ctx);
    expect(await defaultMainProvenanceDeps.countMainPushRuns(ctx, 'abc')).toBe(1);
    expect(lines()).toHaveLength(3);
    expect(lines().every((line) => line.includes('repos/o/code/'))).toBe(true);
  });

  it('counts a closing pull request only from the code repository, and asks for it at the ticket', async () => {
    const listClosingPullRequests = vi.fn(async () => ['o/tickets', 'stranger/code'].map((nameWithOwner) => ({ number: 44, state: 'MERGED', mergedAt: '2026-12-26T10:00:00Z', repository: { nameWithOwner } })));
    const fetchPullRequest = vi.fn();
    expect(await readClosingPullRequest(ctx, { listClosingPullRequests, fetchPullRequest, resolveRepos: () => null })).toEqual({ pr: null });
    expect(listClosingPullRequests).toHaveBeenCalledWith(ctx.github);
    expect(fetchPullRequest).not.toHaveBeenCalled();
  });

  it('looks up `pan task block --on #44` in the code repository', () => {
    expect(pullRequestRepositoryOf('ABC-12')).toBe('o/code');
  });

  it('sees hold-for-uat on the private ticket, so nothing merges by itself', async () => {
    answer((line) => (line.startsWith('issue view 12 --repo o/tickets') ? 'hold-for-uat\n' : ''));
    expect(locateTrackerIssue('ABC-12')).toMatchObject({ owner: 'o', repo: 'tickets', number: 12 });
    expect(await defaultGetIssueLabels('ABC-12')).toEqual(['hold-for-uat']);
    const facts = { ...emptyPrFacts('ABC-12'), forge: 'github' as const, exists: true, open: true, url: 'https://github.com/o/code/pull/44', number: 44, headSha: 'abc1234', headBranch: 'feature/abc-12', reviewDecision: 'APPROVED' as const, approved: true, approvedAtHead: true, mergeable: true, mergeableState: 'mergeable' as const, checks: 'green' as const };
    expect(await isAutoMergeEligible('ABC-12', {
      getFacts: async () => facts, getProjectDefault: () => undefined, isGlobalUatRequired: () => false, ciTestsRequired: () => false, isTrainOn: () => false, droppedFromBatch: () => false,
      readReviews: async () => ({ headRefOid: facts.headSha, reviews: [] }),
    } as never)).toMatchObject({ eligible: false, reason: expect.stringMatching(/uat/i) });
  });

  it('names the ticket by its id in a pull request, and takes no number for it', () => {
    expect(issueReferenceLine('abc-12')).toBe('**Issue:** ABC-12');
    expect(isPlanPullRequestBody('**Issue:** ABC-12\n\ntext', 'ABC-12')).toBe(true);
    expect(isPlanPullRequestBody('**Issue:** #12\n\ntext', 'ABC-12')).toBe(false);
    expect([saysPartOfIssue('Part of ABC-12.', 'ABC-12'), saysPartOfIssue('Part of #12.', 'ABC-12'), saysPartOfIssue('Part of ABC-123.', 'ABC-12')]).toEqual([true, false, false]);
    register({ issues_repo: 'O/Code' });
    expect(issueReferenceLine('ABC-12')).toBe('**Issue:** #12');
    expect(saysPartOfIssue('Part of #12.', 'ABC-12')).toBe(true);
  });
});

describe('the lists of the automatic close-out', () => {
  const repos = () => [{ owner: 'o', repo: 'tickets', prefix: 'ABC' }];
  beforeEach(() => { resetClosedByReferenceForTests(); resetVerifyingListingForTests(); });

  it.each([['o/code', ['ABC-12']], ['o/tickets', []]])('take a merge of %s for a ticket that is still open', async (nameWithOwner, found) => {
    const search = async () => JSON.stringify({ data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{
      number: 12, state: 'OPEN', labels: { nodes: [] }, closedByPullRequestsReferences: { nodes: [{ number: 44, state: 'MERGED', mergedAt: '2026-12-26T10:00:00Z', headRefName: 'feature/abc-9', repository: { nameWithOwner } }] },
    }] } } });
    const look = () => listClosedByReferenceIssues(0, { repos, gh: search, hasWorkspace: () => false, changeMark: () => undefined, kept: { get: () => null, set: () => {} } });
    const listed = await look();
    expect(listed.map(({ issueId }) => issueId)).toEqual(found);
    // A project that stays on this computer has no pull requests in its code repository.
    register({ push_policy: 'never' });
    resetClosedByReferenceForTests();
    if (nameWithOwner === 'o/code') expect(await look()).toEqual([]);
  });

  it('look again after a merge that changed only the code repository, and read its pull requests there', async () => {
    const marks: Record<string, string> = { 'o/tickets': 't1', 'o/code': 'c1' };
    const gh = vi.fn(async (args: string[]) => JSON.stringify(args.some((arg) => arg.includes('filterBy'))
      ? { data: { r0: { issues: { pageInfo: { hasNextPage: false }, nodes: [] } }, c0: { merged: { nodes: [{ updatedAt: '2099-01-01T00:00:00Z', closingIssuesReferences: { nodes: [{
        number: 12, state: 'OPEN', repository: { nameWithOwner: 'o/tickets' }, labels: { nodes: [] }, closedByPullRequestsReferences: { nodes: [{ number: 44, state: 'MERGED', headRefName: 'feature/abc-9', repository: { nameWithOwner: 'o/code' } }] },
      }] } }] } } } }
      : { data: { search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } }));
    const deps = { repos, gh, hasWorkspace: () => false, changeMark: (slug: string) => marks[slug], kept: { get: () => null, set: () => {} } };
    const hour = 60 * 60_000;
    expect(await listClosedByReferenceIssues(0, deps)).toEqual([]);
    expect(await listClosedByReferenceIssues(hour, deps)).toEqual([]);
    expect(gh).toHaveBeenCalledTimes(1);
    marks['o/code'] = 'c2';
    expect((await listClosedByReferenceIssues(2 * hour, deps)).map(({ issueId }) => issueId)).toEqual(['ABC-12']);
    expect(gh.mock.calls[1]![0].join(' ')).toMatch(/r0: repository\(owner: "o", name: "tickets"\)[\s\S]*c0: repository\(owner: "o", name: "code"\)/);
  });

  it.each([['o/code', 1], ['o/tickets', 0]])('take a ticket that a merge of %s closed', async (nameWithOwner, count) => {
    const now = Date.parse('2026-12-26T12:00:00Z');
    const run = async () => JSON.stringify({ data: { r0: { issues: { nodes: [] }, closed: { nodes: [{
      number: 12, closedAt: '2026-12-26T10:00:00Z', labels: { nodes: [{ name: 'verifying-on-main' }] }, timelineItems: { nodes: [{ closer: { number: 44, merged: true, repository: { nameWithOwner } } }] },
    }] } } } });
    expect(await listVerifyingOnMainIssues(now, { repos, run, changedAt: () => 'a', kept: { get: () => null, set: () => {} } })).toHaveLength(count);
  });
});
