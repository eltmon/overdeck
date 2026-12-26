/** PAN-7396: until the local GitHub state knows, "no pull request" is never said; code that acts asks GitHub once, or does not act. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), findProjectByPath: vi.fn(), origin: 'https://github.com/O/Repo.git' }));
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
vi.mock('../backend-inventory.js', () => ({ getBackendPanes: async () => [] }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ getTrackerIssue: () => ({ open: true, labels: [] }) }) }));
vi.mock('../../../../lib/overdeck/feature-branch-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/feature-branch-cache.js')>()),
  readFeatureBranchCached: async () => null, readFeatureBranchesCached: async () => new Map(),
}));

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { invalidateRepoPullRequests } from '../../../../lib/overdeck/pr-listing.js';
import { getDerivedIssueState, loadIssueStatesForProject } from '../derived-issue-state.js';
import { getIssueStateForDecision } from '../issue-state-for-decision.js';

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
