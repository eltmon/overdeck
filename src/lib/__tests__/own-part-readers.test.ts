/**
 * PAN-7902: the readers of an issue or a branch, over the real store and reader, in a repository with more than 1000
 * open pull requests. None of them takes "not in the own part" for "closed" or "none", unless its branch was asked for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HUGE = 'acme/huge';
const PATH = '/projects/huge';
const OTHER = '/projects/other';
const mocks = vi.hoisted(() => ({
  runGh: vi.fn(), discover: vi.fn(), committed: new Map<string, string>(), repository: 'acme/huge', members: [] as unknown[],
}));
vi.mock('../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../github-quota/github-rest.js', () => ({
  commitEtags: (entries: Array<{ etagKey: string; etag: string }>) => entries.forEach(({ etagKey, etag }) => mocks.committed.set(etagKey, etag)),
  forgetEtags: (keys: string[]) => keys.forEach((key) => mocks.committed.delete(key)),
}));
vi.mock('../projects.js', async (original) => ({
  ...(await original<typeof import('../projects.js')>()),
  findProjectByPath: (path: string) => (path === PATH ? { name: 'huge', path, github_repo: mocks.repository, tracker: 'github' } : path === OTHER ? { name: 'other', path, github_repo: 'acme/other', tracker: 'github' } : null),
  resolveProjectFromIssueSync: () => ({ projectKey: 'huge', projectName: 'huge', projectPath: PATH }),
}));
vi.mock('../background-exec.js', async (original) => ({
  ...(await original<typeof import('../background-exec.js')>()), backgroundExecFile: vi.fn(async () => ({ stdout: 'origin\n', stderr: '' })),
}));
vi.mock('../tracker-utils.js', async (original) => ({
  ...(await original<typeof import('../tracker-utils.js')>()), resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: mocks.repository.split('/')[1] }),
}));
vi.mock('../project-repos.js', async (original) => ({
  ...(await original<typeof import('../project-repos.js')>()),
  resolveProjectReposForIssue: (id: string) => [{ repoKey: 'huge', repoPath: PATH, forge: 'github', required: true, sourceBranch: `feature/${id.toLowerCase()}` }],
}));
vi.mock('../workspace-manager/issue-members.js', async (original) => ({
  ...(await original<typeof import('../workspace-manager/issue-members.js')>()),
  hasRegisteredMembers: () => mocks.members.length > 0, resolveIssueMembers: () => mocks.members,
  adoptedHomePullRequest: (id: string) => ({ 'ACME-8': 8, 'ACME-9': 999 })[id] ?? null, reviewBranchFor: (id: string) => `feature/${id.toLowerCase()}`,
}));
vi.mock('../git/trusted-git-env.js', async (original) => ({
  ...(await original<typeof import('../git/trusted-git-env.js')>()),
  resolveTrustedWorkspaceRepoRoots: async (id: string) => [{ repoKey: 'huge', dir: PATH, sourceBranch: `feature/${id.toLowerCase()}`, gitEnv: {} }],
}));
vi.mock('../forge.js', async (original) => ({
  ...(await original<typeof import('../forge.js')>()), getForgeAdapter: () => ({ forge: 'github', discoverArtifact: mocks.discover }),
}));

import { closeOutChangeMark } from '../cloister/auto-close-out-deps.js';
import { __resetBlockerWakeStateForTests, defaultIsMerged } from '../cloister/blocker-wake.js';
import { __resetOperatorPushTickStateForTests, tickOperatorPush } from '../cloister/operator-push-tick.js';
import { __resetOutOfBandMergeStateForTests, tickOutOfBandMerges } from '../cloister/out-of-band-merge-sweep.js';
import { hasOpenPullRequest, locateIssuePr } from '../cloister/pr-facts-preview.js';
import { startLocalReader, type LocalReaderWorld } from '../github-state/__tests__/local-reader-world.js';
import { SimulatedGitHub, type SimulatedPr } from '../github-state/__tests__/simulated-github.js';
import { resetDecisionReadsForTests } from '../github-state/decision-read.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { resetBreakersForTests } from '../network/breaker.js';
import { resetNetworkCallsForTests } from '../network/network-call.js';
import { choosePrForBranch, getDerivedIssueState, loadIssueStatesForProject, prFromGhRow } from '../overdeck/derived-issue-state.js';
import { loadGitHubMemberPrsForIssues } from '../overdeck/github-member-prs.js';
import { invalidateRepoPullRequests, isPartialListing, mayMissOpen, peekRepoPullRequests, readOpenRepoPullRequests, readRepoPullRequests } from '../overdeck/pr-listing.js';
import { resetLocalListingForTests } from '../overdeck/pr-listing-local.js';
import { localOpenPullRequests } from '../pipeline-membership-local.js';

const SECOND = 1_000;
const strangers = (count: number): SimulatedPr[] => Array.from({ length: count }, (_, at) => ({ number: 10_000 + at, branch: `topic-${at}`, updatedAt: '2026-12-25T11:30:00Z' }));
/** ACME-1 is open on a branch here, and ACME-5 on one that nobody asked for. */
const ISSUES: SimulatedPr[] = [
  { number: 1, branch: 'feature/acme-1' },
  { number: 4, branch: 'feature/acme-4', state: 'merged' },
  { number: 5, branch: 'feature/acme-5' },
  { number: 6, branch: 'feature/acme-6', state: 'closed' },
  { number: 7, branch: 'feature/acme-7', state: 'closed' },
  { number: 8, branch: 'feature/acme-8' },
];
/** ACME-2 and ACME-9 have no pull request on their branch. */
const ASKED = ['feature/acme-1', 'feature/acme-2', 'feature/acme-6', 'feature/acme-8', 'feature/acme-9'];
const NOT_KNOWN = 'feature/acme-5';

let github: SimulatedGitHub;
let world: LocalReaderWorld | null = null;

async function start(open = 1_001, name = HUGE): Promise<void> {
  mocks.repository = name;
  github.add(name, { prs: [...strangers(open), ...ISSUES] });
  github.add('acme/other', { prs: [] });
  // Nobody watches one: by default this world watches all it has seen.
  world = startLocalReader(github, { workBranches: async () => ASKED, interest: async () => new Set() });
  await vi.advanceTimersByTimeAsync(5 * SECOND);
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-25T12:00:00Z') });
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  for (const reset of [resetNetworkCallsForTests, resetLocalListingForTests, resetDecisionReadsForTests, __resetBlockerWakeStateForTests, __resetOperatorPushTickStateForTests, __resetOutOfBandMergeStateForTests]) reset();
  resetBreakersForTests(() => 0.5);
  for (const path of [PATH, OTHER]) invalidateRepoPullRequests(path);
  mocks.committed.clear();
  mocks.members = [];
  mocks.discover.mockReset().mockResolvedValue(null);
  mocks.runGh.mockReset().mockRejectedValue(new Error('nothing here may ask GitHub'));
  github = new SimulatedGitHub(mocks.committed);
});
afterEach(() => {
  world?.stop();
  world = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const numbers = (rows: ReadonlyArray<{ number?: number }> | null | undefined) => rows?.map((row) => row.number).sort((a, b) => a! - b!);
const quiet = {
  panes: [], readBranch: async () => null, readWorkStart: () => null, readPrOutsidePipeline: async () => undefined, isDeftPipeline: async () => false, approvalAtHead: () => true,
};
const issue = { open: true, labels: [] };
/** The state of an issue from both loaders, which must agree. */
async function stateOf(id: string) {
  const single = await getDerivedIssueState(id, { ...quiet, issue });
  const batch = (await loadIssueStatesForProject(PATH, [id], { ...quiet, issues: { [id]: issue } })).get(id)!;
  expect([batch.pr?.number, batch.prUnknown]).toEqual([single.pr?.number, single.prUnknown]);
  return { pr: single.pr?.number, prUnknown: single.prUnknown };
}

describe('the listing', () => {
  it('has the own ones, says for which branches it is complete, and is no list of all', async () => {
    await start();
    expect(gitHubLocalState()!.openPullRequests(HUGE)).toBeNull();
    const rows = (await readRepoPullRequests(PATH))!;
    expect(numbers(rows)).toEqual([1, 4, 6, 7, 8]);
    expect([isPartialListing(rows, 'feature/acme-2'), isPartialListing(rows, 'Feature/ACME-2'), isPartialListing(rows, NOT_KNOWN)]).toEqual([false, false, true]);
    expect(await readOpenRepoPullRequests(PATH)).toBeNull();
    expect(peekRepoPullRequests(PATH)).toBeNull();
  });

  it('forgets the complete one that was kept, once the repository has more than 1000', async () => {
    await start(10);
    await readRepoPullRequests(PATH);
    expect(peekRepoPullRequests(PATH)).toHaveLength(16);
    github.repositories.get(HUGE)!.prs.push(...strangers(1_100).slice(10));
    await vi.advanceTimersByTimeAsync(10 * 60 * SECOND);
    expect(gitHubLocalState()!.openPullRequests(HUGE)).toBeNull();
    expect(numbers(await readRepoPullRequests(PATH))).toContain(1);
    expect(peekRepoPullRequests(PATH)).toBeNull();
  });
});

describe('the state of an issue', () => {
  it('has the pull request, none, or says that it is not known', async () => {
    await start();
    expect(await stateOf('ACME-1')).toEqual({ pr: 1, prUnknown: undefined });
    expect(await stateOf('ACME-2')).toEqual({ pr: undefined, prUnknown: undefined });
    expect(await stateOf('ACME-5')).toEqual({ pr: undefined, prUnknown: true });
  });

  it('in a polyrepo project too, where a member that is not known leaves the merge open', async () => {
    await start();
    const load = async (id: string) => {
      const unread = new Set<string>();
      const prs = await loadGitHubMemberPrsForIssues('/projects', [id], { toPr: prFromGhRow, choose: choosePrForBranch }, {
        unread,
        resolveRepos: () => [PATH, OTHER].map((repoPath) => ({ repoKey: repoPath, repoPath, forge: 'github', sourceBranch: `feature/${id.toLowerCase()}`, required: true, readOnly: false })) as never,
      });
      return [prs.get(id)?.number, unread.has(id)];
    };
    expect(await load('ACME-1')).toEqual([1, false]);
    expect(await load('ACME-2')).toEqual([undefined, false]);
    expect(await load('ACME-5')).toEqual([undefined, true]);
    // Merged in the other repository: nobody knows whether the member here is still open.
    github.repositories.get('acme/other')!.prs.push({ number: 50, branch: NOT_KNOWN, state: 'merged' }, { number: 20, branch: 'feature/acme-2', state: 'merged' });
    await vi.advanceTimersByTimeAsync(10 * 60 * SECOND);
    expect(await load('ACME-2')).toEqual([20, false]);
    expect(await load('ACME-5')).toEqual([undefined, true]);
  });

  it('that spans projects shows a member as not known, not as one without an open pull request', async () => {
    await start();
    mocks.members = [['huge', PATH], ['other', OTHER]].map(([key, checkout]) => ({ key, checkout, isHome: key === 'huge', config: {}, entry: { key, repository: `github:acme/${key}` } }));
    expect(await stateOf('ACME-1')).toEqual({ pr: 1, prUnknown: undefined });
    expect(await stateOf('ACME-2')).toEqual({ pr: undefined, prUnknown: undefined });
    expect(await stateOf('ACME-5')).toEqual({ pr: undefined, prUnknown: true });
  });
});

describe('what the patrols see', () => {
  it('a pull request is listed, not listed, or not known', async () => {
    await start();
    const seen = (id: string) => {
      const located = locateIssuePr(id)!;
      return located.kind === 'found' ? located.pr.key.number : located.kind === 'not-listed' ? ['not-listed', located.closed?.key.number] : located.kind;
    };
    expect(['ACME-1', 'ACME-4', 'ACME-8'].map(seen)).toEqual([1, 4, 8]);
    expect(seen('ACME-2')).toEqual(['not-listed', undefined]);
    expect(seen('ACME-6')).toEqual(['not-listed', 6]);
    // Adopted by number, and its branch was asked for.
    expect(seen('ACME-9')).toEqual(['not-listed', undefined]);
    expect(['ACME-5', 'ACME-7'].map(seen)).toEqual(['unknown', 'unknown']);
    expect([await hasOpenPullRequest('ACME-1'), await hasOpenPullRequest('ACME-2'), await hasOpenPullRequest('ACME-5')]).toEqual([true, false, null]);
  });

  it('the search for merges outside Overdeck asks only about a branch without an open one', async () => {
    await start();
    const verifyMerged = vi.fn(async () => ({ merged: false, reason: 'not merged' }));
    const ids = ['ACME-1', 'ACME-2', 'ACME-5'];
    await tickOutOfBandMerges({
      listWorkspaces: () => ids.map((issueId) => ({ issueId, kind: 'issue' as const })), isGitHubTracked: () => false, spansProjects: () => false,
      resolveProjectPath: () => PATH, workspacePath: () => process.cwd(), readJournal: () => [{ type: 'review.requested' }] as never,
      verifyMerged, runLifecycle: async () => undefined, log: () => undefined,
    });
    expect(verifyMerged.mock.calls).toEqual([['ACME-2', PATH]]);
  });

  it('the wait for the pull request of the operator reads one that is there', async () => {
    await start();
    await tickOperatorPush({
      listWorkspaces: () => ['ACME-1', 'ACME-2', 'ACME-5'].map((issueId) => ({ issueId, path: PATH })),
      readWait: () => ({ status: 'pull-request', at: '2026-12-23T00:00:00Z', repos: [] }), getIssuePause: () => ({ status: 'unpaused' }),
      linkPullRequest: () => undefined, startReview: async () => ({ started: true }), log: () => undefined,
    });
    expect(mocks.discover.mock.calls.map(([{ sourceBranch }]) => sourceBranch)).toEqual(['feature/acme-1']);
  });

  it('the mark of a close-out has the pull requests of the issue', async () => {
    await start();
    const mark = closeOutChangeMark({ issueId: 'ACME-1', labels: [], updatedAt: 'u1' });
    expect(mark).toMatchObject({ updatedAt: 'u1', pullRequests: [expect.stringMatching(/^#1 open /)] });
  });

  it('a pull request of the own part that blocks is open, without a question', async () => {
    await start();
    expect(await defaultIsMerged({ kind: 'pr', repo: HUGE, number: 1 } as never)).toBe(false);
    expect(mocks.runGh).not.toHaveBeenCalled();
  });

  it('the pipeline membership gets the open ones', async () => {
    await start();
    expect(numbers(localOpenPullRequests('acme', 'huge'))).toEqual([1, 8]);
  });
});

it('nothing changes for a repository with a complete list', async () => {
  await start(20, 'acme/small');
  const rows = (await readRepoPullRequests(PATH))!;
  expect([rows.length, isPartialListing(rows, NOT_KNOWN), mayMissOpen(rows, NOT_KNOWN), mayMissOpen(rows, 'no-such-branch')]).toEqual([26, false, false, false]);
  expect(await readOpenRepoPullRequests(PATH)).toHaveLength(23);
  expect(peekRepoPullRequests(PATH)).toBe(rows);
  expect(await stateOf('ACME-5')).toEqual({ pr: 5, prUnknown: undefined });
  expect(await stateOf('ACME-3')).toEqual({ pr: undefined, prUnknown: undefined });
  expect(locateIssuePr('ACME-7')).toMatchObject({ kind: 'not-listed', closed: { key: { number: 7 } } });
  expect(locateIssuePr('ACME-3')).toMatchObject({ kind: 'not-listed' });
});
