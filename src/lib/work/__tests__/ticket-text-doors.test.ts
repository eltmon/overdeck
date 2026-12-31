/**
 * PAN-8090: the other doors that publish the HEAD of a workspace, and the two that merge the target branch into it. Real
 * git with a bare origin; only `gh` is a stand-in. `pan task push` is in ticket-text-check.test.ts.
 */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../github-quota/run-gh.js', async (original) => ({ ...(await original<object>()), runGh: mocks.runGh }));

import { privateTicketRepo, ticketJson, type PrivateTicketRepo } from '../../../../tests/helpers/private-ticket-repo.js';
import { pushApprovedBranch } from '../../../dashboard/server/routes/workspaces/merge-branch-git.js';
import { checkBeforeUpdate } from '../../../cli/commands/done.js';
import { syncMainIntoWorkspace } from '../../cloister/merge-agent.js';
import { rebaseFeatureBranch } from '../../cloister/merge-rebase.js';
import { pushLocalReviewBranches } from '../../cloister/review-branch-push.js';
import { resolveTrustedWorkspaceRepoRoots } from '../../git/trusted-git-env.js';
import type { MergeSet } from '../../merge-set.js';
import { pushFeatureBranch } from '../../overdeck/feature-branch-push.js';
import { pushBranches } from '../../rebase-helper.js';

const REFUSED = 'the code repository must not show its text';
let number = 300;
let repo: PrivateTicketRepo;
const head = () => repo.git(repo.workspace, 'rev-parse', 'HEAD');

/** What each door says when it fails, or null. */
const doors: Array<[string, () => Promise<string | null>]> = [
  ['pan done', async () => {
    const mergeSet = {
      issueId: repo.id, projectKey: 'app', projectPath: repo.source, workspaceType: 'monorepo',
      repos: [{ repoKey: 'app', repoPath: repo.source, forge: 'github', sourceBranch: repo.branch, targetBranch: 'main' }],
    } as unknown as MergeSet;
    return (await pushBranches(repo.workspace, mergeSet, [{ repoKey: 'app', outcome: 'updated', head: head() }])).firstFailure?.message ?? null;
  }],
  ['a review request', () => pushLocalReviewBranches(repo.id, repo.workspace).then(() => null, (error: Error) => error.message)],
  ['the end of planning', async () => (await pushFeatureBranch({ cwd: repo.workspace, branch: repo.branch })).reason ?? null],
  ['the approve route', () => pushApprovedBranch(repo.id, repo.workspace, repo.branch, process.env)],
  ['the rebase of a merge', async () => {
    return Effect.runPromise(rebaseFeatureBranch(repo.workspace, repo.branch, 'main', repo.id).pipe(
      Effect.match({ onSuccess: () => null, onFailure: (error) => ('stderr' in error ? error.stderr ?? '' : error.message) }),
    ));
  }],
];

beforeEach(() => {
  repo = privateTicketRepo(`ABC-${++number}`);
  mocks.runGh.mockReset().mockResolvedValue({ stdout: ticketJson() });
  for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  repo.remove();
});

describe.each(doors)('%s', (_name, publish) => {
  it('publishes no commit with ticket text and leaves the workspace as it is', async () => {
    repo.commit('fix: store\n\nCloses #1');
    repo.mainMovesOn();
    const before = head();
    expect(await publish()).toContain(REFUSED);
    expect(repo.published()).toBeNull();
    expect(head()).toBe(before);
  });

  it('publishes clean commits', async () => {
    repo.commit('fix: store');
    repo.mainMovesOn();
    expect(await publish()).toBeNull();
    expect(repo.published()).toBe(head());
  });
});

describe('before the target branch is merged in', () => {
  it('pan sync-main refuses, and merges once the commit is clean', async () => {
    const start = head();
    repo.commit('fix: store\n\nCloses #1', { 'src/a.ts': 'one\n' });
    repo.mainMovesOn();
    const before = head();
    expect(await syncMainIntoWorkspace(repo.workspace, repo.id)).toMatchObject({ success: false, reason: expect.stringContaining(`git reset --soft ${start}`) });
    expect(head()).toBe(before);

    repo.git(repo.workspace, 'reset', '-q', '--soft', start);
    repo.git(repo.workspace, 'commit', '-q', '-m', 'fix: store');
    expect(await syncMainIntoWorkspace(repo.workspace, repo.id)).toMatchObject({ success: true });
    expect(repo.git(repo.workspace, 'rev-list', '--merges', '--count', `${start}..HEAD`)).toBe('1');
    // The commits of main that came with the merge are published, so the next push checks only the ticket's own.
    expect(await pushFeatureBranch({ cwd: repo.workspace, branch: repo.branch })).toEqual({ pushed: true });
  });

  it('pan done asks for each repository first', async () => {
    const roots = await resolveTrustedWorkspaceRepoRoots(repo.id, repo.workspace);
    repo.commit('fix: store');
    await expect(checkBeforeUpdate(repo.id, roots)).resolves.toEqual([]);
    repo.commit('fix: store\n\nCloses #1');
    await expect(checkBeforeUpdate(repo.id, roots)).resolves.toEqual([expect.stringContaining(REFUSED)]);
    repo.register({ issues_repo: undefined });
    await expect(checkBeforeUpdate(repo.id, roots)).resolves.toEqual([]);
  });
});
