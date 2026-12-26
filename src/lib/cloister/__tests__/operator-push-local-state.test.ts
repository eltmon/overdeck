/** PAN-7396: an issue that waits for the operator's pull request costs GitHub nothing until there is one to review. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ discover: vi.fn(), readiness: vi.fn() }));
vi.mock('../../forge.js', () => ({ getForgeAdapter: () => ({ forge: 'github', discoverArtifact: mocks.discover, readMergeReadiness: mocks.readiness }) }));
vi.mock('../../git/trusted-git-env.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../git/trusted-git-env.js')>()),
  resolveTrustedWorkspaceRepoRoots: async () => [{ repoKey: 'app', dir: '/ws', sourceBranch: 'feature/pan-1', gitEnv: {} }],
}));
vi.mock('../../overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: async () => 'O/Repo' }));
vi.mock('../../project-repos.js', () => ({ resolveProjectReposForIssue: () => [{ repoKey: 'app', forge: 'github' }] }));

import { resetDecisionReadsForTests } from '../../github-state/decision-read.js';
import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../github-state/local-state.js';
import { resetBreakersForTests } from '../../network/breaker.js';
import { networkCall, resetNetworkCallsForTests } from '../../network/network-call.js';
import { __resetOperatorPushTickStateForTests, OPERATOR_PUSH_INTERVAL_MS, tickOperatorPush } from '../operator-push-tick.js';

const refresh = vi.fn(async () => undefined);
const startReview = vi.fn(async () => ({ started: true }));
let open: Array<Partial<LocalPullRequest>> | null;
let withdraw: () => void;

beforeEach(() => {
  vi.useFakeTimers();
  for (const reset of [__resetOperatorPushTickStateForTests, resetDecisionReadsForTests, resetNetworkCallsForTests]) reset();
  resetBreakersForTests(() => 0.5);
  for (const mock of [mocks.discover, mocks.readiness, refresh, startReview]) mock.mockClear();
  mocks.discover.mockResolvedValue({ url: 'https://github.com/O/Repo/pull/7', id: '7' });
  mocks.readiness.mockResolvedValue({ state: 'ready' });
  withdraw = setGitHubLocalState({
    openPullRequests: () => open && { value: open, confirmedAt: 0, restored: false },
    finishedPullRequests: () => null, pullRequest: () => null, pullRequestByHead: () => null,
    issuesChangedAt: () => null, defaultBranch: () => null, refresh, hold: () => () => undefined, onChange: () => () => undefined,
  } as unknown as GitHubLocalState);
});
afterEach(() => { withdraw(); vi.useRealTimers(); });

async function anHour(): Promise<void> {
  for (let minute = 0; minute < 60; minute += 1) {
    await tickOperatorPush({
      listWorkspaces: () => [{ issueId: 'PAN-1', path: '/ws' }],
      readWait: () => ({ status: 'pull-request', at: '2026-12-23T00:00:00Z', repos: [] }),
      getIssuePause: () => ({ status: 'unpaused' }),
      linkPullRequest: () => undefined, startReview, log: () => undefined,
    });
    vi.advanceTimersByTime(OPERATOR_PUSH_INTERVAL_MS);
  }
}
const pull = (isDraft: boolean) => ({ fromFork: false, headBranch: 'feature/pan-1', isDraft });

describe('the wait for the operator\'s pull request', () => {
  it.each([['no pull request', []], ['a draft', [pull(true)]]])('reads nothing for an hour with %s', async (_name, prs) => {
    open = prs;
    await anHour();
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('asks for a pulse while the pull requests are not known', async () => {
    open = null;
    await anHour();
    expect(refresh).toHaveBeenCalledWith({ repository: 'O/Repo' });
    expect(mocks.discover).not.toHaveBeenCalled();
  });

  it('starts review from a live read once one is ready', async () => {
    open = [pull(false)];
    await anHour();
    expect(startReview).toHaveBeenCalledWith('PAN-1');
  });

  it('tries at most seven times in an offline hour and starts nothing', async () => {
    open = [pull(false)];
    let attempts = 0;
    mocks.discover.mockImplementation(() => networkCall({ host: 'api.github.com' }, async () => {
      attempts += 1;
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) });
    }));
    await anHour();
    expect(attempts).toBeGreaterThan(0);
    expect(attempts).toBeLessThanOrEqual(7);
    expect(startReview).not.toHaveBeenCalled();
  });
});
