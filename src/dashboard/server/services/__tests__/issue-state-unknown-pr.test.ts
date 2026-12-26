/** PAN-7396: until the local GitHub state knows, "no pull request" is never said; code that acts asks GitHub once, or does not act. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ confirmClosed: vi.fn(async (): Promise<string | null> => 'the tracker says that it is open'), runGh: vi.fn(), findProjectByPath: vi.fn(), origin: 'https://github.com/O/Repo.git' }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  findProjectByPath: mocks.findProjectByPath,
  resolveProjectFromIssueSync: () => ({ projectPath: '/projects/repo', projectName: 'repo' }),
}));
vi.mock('../../../../lib/background-exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/background-exec.js')>()),
  backgroundExecFile: vi.fn(async (_file: string, args: string[]) => ({ stdout: args.includes('get-url') ? mocks.origin : 'origin\n', stderr: '' })),
}));
vi.mock('../../../../lib/cloister/issue-closed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/issue-closed.js')>()),
  confirmClosedForRemoval: mocks.confirmClosed,
}));
vi.mock('../backend-inventory.js', () => ({ getBackendPanes: async () => [] }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ getTrackerIssue: () => ({ open: true, labels: [] }) }) }));
vi.mock('../../../../lib/overdeck/feature-branch-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/feature-branch-cache.js')>()),
  readFeatureBranchCached: async () => null, readFeatureBranchesCached: async () => new Map(),
}));

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { invalidateRepoPullRequests } from '../../../../lib/overdeck/pr-listing.js';
import { resetLocalListingForTests } from '../../../../lib/overdeck/pr-listing-local.js';
import { deleteResourceVenvEffect, resetReclaimForTests, setReclaimProjectRootForTests, setReclaimVenvDeleteForTests } from '../../routes/resources/reclaim.js';
import { getDerivedIssueState, loadIssueStatesForProject } from '../derived-issue-state.js';
import { getIssueStateBeforeMerge, getIssueStateForDecision, isIssueFinishedNow } from '../issue-state-for-decision.js';

const PATH = '/projects/repo';
const refresh = vi.fn(async () => undefined);
let withdraw: () => void;

const mergedRow = { number: 7, url: 'https://github.com/O/Repo/pull/7', state: 'MERGED', mergedAt: '2026-12-25T00:00:00Z', headRefName: 'feature/pan-7', isCrossRepository: false };

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  refresh.mockClear();
  mocks.runGh.mockReset();
  mocks.findProjectByPath.mockReturnValue({ name: 'repo', path: PATH, github_repo: 'O/Repo', tracker: 'github' });
  invalidateRepoPullRequests(PATH);
  withdraw = setGitHubLocalState({
    openPullRequests: () => null, finishedPullRequests: () => null, pullRequest: () => null, pullRequestByHead: () => null,
    issuesChangedAt: () => null, defaultBranch: () => null, refresh, hold: () => () => undefined, onChange: () => () => undefined,
  } as GitHubLocalState);
});
afterEach(() => { withdraw(); vi.restoreAllMocks(); });

const answerGh = (closed: unknown[]) => mocks.runGh.mockImplementation(async (args: string[]) => ({ stdout: JSON.stringify(args.includes('open') ? [] : closed), stderr: '' }));

describe('an issue whose pull requests are not known yet', () => {
  it('says so in the single and the batch read, and asks for a pulse instead of GitHub', async () => {
    const single = await getDerivedIssueState('PAN-7');
    expect(single).toMatchObject({ prUnknown: true });
    expect(single.pr).toBeUndefined();
    const batch = await loadIssueStatesForProject(PATH, ['PAN-7']);
    expect(batch.get('PAN-7')).toMatchObject({ prUnknown: true });
    expect(refresh).toHaveBeenCalledWith({ repository: 'O/Repo' });
    expect(mocks.runGh).not.toHaveBeenCalled();
  });

  it('a decision asks GitHub and learns that it merged', async () => {
    answerGh([mergedRow]);
    const state = await getIssueStateForDecision('PAN-7');
    expect(state.state).toBe('merged');
    expect(state.prUnknown).toBeUndefined();
  });

  it('a decision learns that there is none, and stays unknown when GitHub does not answer', async () => {
    answerGh([]);
    expect((await getIssueStateForDecision('PAN-7')).prUnknown).toBeUndefined();
    invalidateRepoPullRequests(PATH);
    mocks.runGh.mockRejectedValue(new Error('no route to host'));
    expect((await getIssueStateForDecision('PAN-7')).prUnknown).toBe(true);
  });

  it('a checkout of another host has no pull request to wait for', async () => {
    mocks.findProjectByPath.mockReturnValue({ name: 'repo', path: '/projects/elsewhere', tracker: 'github' });
    mocks.origin = 'https://git.example.org/o/repo.git';
    expect((await getDerivedIssueState('PAN-8')).prUnknown).toBeUndefined();
  });
});

describe('a merged pull request that is not in the local state (PAN-7425)', () => {
  const answer = <T>(value: T) => ({ value, confirmedAt: Date.now(), restored: false });
  const finished = (number: number) => ({ key: { repository: 'o/repo', number }, state: 'merged', headBranch: `feature/pan-${number}`, baseBranch: 'main', headSha: 'a', title: 'x', author: 'o', mergedAt: '2026-12-26T00:00:00Z', closedAt: '2026-12-26T00:00:00Z', updatedAt: '2026-12-26T00:00:00Z', isDraft: false, fromFork: false, mergeable: null, reviewRequested: false, mergeCommitSha: null, changedAt: 0, checks: 'pending', checksRead: false, checkRows: [] });
  const stored = { pr: { url: mergedRow.url, number: 7, reviewState: 'none', checks: 'green', mergeable: null, merged: true, headRef: 'feature/pan-7' }, title: null } as const;
  const readStoredMergedPrs = vi.fn(async (_path: string, ids: readonly string[]) => new Map(ids.filter((id) => id === 'PAN-7').map((id) => [id, stored])));
  const derive = async (issue: { open: boolean; labels: string[] }) =>
    (await loadIssueStatesForProject(PATH, ['PAN-7'], { issues: { 'PAN-7': issue }, panes: [], readStoredMergedPrs })).get('PAN-7');

  beforeEach(() => {
    withdraw();
    resetLocalListingForTests();
    // The first pulse: the newest 30. The older ones never arrive in these tests.
    mocks.runGh.mockImplementation(() => new Promise(() => undefined));
    withdraw = setGitHubLocalState({
      openPullRequests: () => answer([]), finishedPullRequests: () => answer(Array.from({ length: 30 }, (_, i) => finished(100 + i))), pullRequest: () => null, pullRequestByHead: () => null,
      issuesChangedAt: () => null, defaultBranch: () => null, refresh, hold: () => () => undefined, onChange: () => () => undefined,
    } as unknown as GitHubLocalState);
  });
  afterEach(() => resetLocalListingForTests());

  it('comes from what Overdeck stored, for a closed issue and for one that waits for its close-out', async () => {
    expect(await derive({ open: false, labels: [] })).toMatchObject({ state: 'closed', pr: { number: 7, merged: true } });
    expect(await derive({ open: true, labels: ['bug', 'Verifying-on-main'] })).toMatchObject({ state: 'merged', pr: { number: 7 } });
  });

  it('does not make an issue merged that was opened again; that one is not known', async () => {
    const state = await derive({ open: true, labels: ['in-progress'] });
    expect(state?.state).not.toBe('merged');
    expect(state).toMatchObject({ prUnknown: true });
  });

  it('is asked from GitHub by a decision, which does not take "not in the list" for "none"', async () => {
    expect(await getDerivedIssueState('PAN-7')).toMatchObject({ prUnknown: true });
    invalidateRepoPullRequests(PATH);
    answerGh([mergedRow]);
    expect((await getIssueStateForDecision('PAN-7')).state).toBe('merged');
  });
});

describe('a local state that knows an earlier merged pull request, and not the new one', () => {
  const openRow = { number: 8, url: 'https://github.com/O/Repo/pull/8', state: 'OPEN', headRefName: 'feature/pan-7', isCrossRepository: false, statusCheckRollup: [] };
  const known = { key: { repository: 'o/repo', number: 7 }, state: 'merged', headBranch: 'feature/pan-7', baseBranch: 'main', headSha: 'a', title: 'x', author: 'o', mergedAt: '2026-12-25T00:00:00Z', closedAt: null, updatedAt: '2026-12-25T00:00:00Z', isDraft: false, fromFork: false, mergeable: null, reviewRequested: false, mergeCommitSha: null, changedAt: 0, checks: 'pending', checksRead: false, checkRows: [] };
  const answer = <T>(value: T) => ({ value, confirmedAt: Date.now() - 9 * 60 * 60_000, restored: false });

  beforeEach(() => {
    withdraw();
    withdraw = setGitHubLocalState({
      openPullRequests: () => answer([]), finishedPullRequests: () => answer([known]), pullRequest: () => null, pullRequestByHead: () => null,
      issuesChangedAt: () => null, defaultBranch: () => null, refresh, hold: () => () => undefined, onChange: () => () => undefined,
    } as unknown as GitHubLocalState);
    mocks.confirmClosed.mockReset().mockResolvedValue('the tracker says that PAN-7 is open');
  });
  const answers = (open: unknown[]) => mocks.runGh.mockImplementation(async (args: string[]) => ({ stdout: JSON.stringify(args.includes('open') ? open : [mergedRow]), stderr: '' }));

  it('does not call the issue merged before a merge, or finished before a deletion', async () => {
    answers([openRow]);
    expect((await getDerivedIssueState('PAN-7')).state).toBe('merged');
    expect((await getIssueStateBeforeMerge('PAN-7')).state).not.toBe('merged');
    invalidateRepoPullRequests(PATH);
    await expect(isIssueFinishedNow('PAN-7')).resolves.toBe(false);
  });

  it('keeps the .venv while the new pull request is open or nobody answers, and deletes it for a finished issue', async () => {
    const removed = vi.fn(async (_path: string) => undefined);
    setReclaimVenvDeleteForTests(removed);
    setReclaimProjectRootForTests('/nowhere');
    const ask = async () => { invalidateRepoPullRequests(PATH); return (await Effect.runPromise(deleteResourceVenvEffect('PAN-7'))).status; };
    try {
      answers([openRow]);
      await expect(ask()).resolves.toBe(409);
      mocks.runGh.mockRejectedValue(new Error('no route to host'));
      await expect(ask()).resolves.toBe(409);
      expect(removed).not.toHaveBeenCalled();
      answers([]);
      await expect(ask()).resolves.toBe(200);
      expect(removed).toHaveBeenCalledWith('/nowhere/workspaces/feature-pan-7/.venv');
    } finally {
      resetReclaimForTests();
    }
  });

  it('is believed once GitHub says the same', async () => {
    answers([]);
    expect((await getIssueStateBeforeMerge('PAN-7')).state).toBe('merged');
    await expect(isIssueFinishedNow('PAN-7')).resolves.toBe(true);
  });

  it('silence is neither merged nor finished', async () => {
    mocks.runGh.mockRejectedValue(new Error('no route to host'));
    mocks.confirmClosed.mockResolvedValue('the tracker gave no clear answer about PAN-7');
    expect((await getIssueStateBeforeMerge('PAN-7')).state).not.toBe('merged');
    await expect(isIssueFinishedNow('PAN-7')).resolves.toBe(false);
  });

  it('a tracker that says closed now is enough, without a question about pull requests', async () => {
    mocks.confirmClosed.mockResolvedValue(null);
    await expect(isIssueFinishedNow('PAN-7')).resolves.toBe(true);
    expect(mocks.runGh).not.toHaveBeenCalled();
  });
});
