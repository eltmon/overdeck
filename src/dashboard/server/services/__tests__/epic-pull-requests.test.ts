import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parsePullRequestRef, type DerivedIssueState, type ParsedPullRequestRef, type PullRequestSnapshot } from '@overdeck/contracts';

import type { GhPrRow } from '../../../../lib/overdeck/derived-issue-state.js';
import type { GlabMrRow } from '../../../../lib/overdeck/gitlab-mr-listing.js';
import {
  _resetEpicPullRequestHoldsForTests,
  isOwnSearchResult,
  ownSourcesFor,
  readConfirmedPullRequest,
  readCountingPullRequests,
  type EpicPullRequestDeps,
  type OwnSource,
  type OwnSourceDeps,
  type OwnSources,
} from '../epic-pull-requests.js';

const BRANCH = 'feature/abc-12';
const web: OwnSource = { forge: 'github', repoPath: '/code/web', branch: BRANCH };
const api: OwnSource = { forge: 'gitlab', repoPath: '/code/api', branch: BRANCH };

function ghRow(number: number, over: Partial<GhPrRow> = {}): GhPrRow {
  return {
    number, url: `https://github.com/acme/web/pull/${number}`, title: `PR ${number}`, state: 'OPEN', mergedAt: null,
    mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', headRefName: BRANCH, isDraft: false,
    statusCheckRollup: [{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }] as GhPrRow['statusCheckRollup'],
    ...over,
  };
}
const mergedRow = (number: number, over: Partial<GhPrRow> = {}) =>
  ghRow(number, { state: 'MERGED', mergedAt: '2026-01-01T00:00:00Z', statusCheckRollup: undefined, ...over });
const glRow = (iid: number, over: Partial<GlabMrRow> = {}): GlabMrRow => ({
  iid, web_url: `https://gitlab.test/acme/team/api/-/merge_requests/${iid}`, title: `MR ${iid}`, state: 'opened', source_branch: BRANCH, ...over,
});
const derivedWith = (pr: Partial<NonNullable<DerivedIssueState['pr']>>): DerivedIssueState => ({
  issueId: 'ABC-12', state: 'in-review', pr: { url: '', number: 1, reviewState: 'none', checks: 'green', mergeable: true, ...pr },
});
const snapshot = (over: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot => ({
  state: 'open', isDraft: false, title: 'Adopted', headBranch: 'their-branch', baseBranch: 'main', reviewState: 'approved', checks: 'green',
  mergeable: true, additions: null, deletions: null, changedFiles: null, author: null, updatedAt: null, mergedAt: null, closedAt: null,
  syncedAt: '2026-01-01T00:00:00Z', ...over,
});

function depsFor(sources: OwnSource[], over: Partial<EpicPullRequestDeps> & { own?: Partial<OwnSources> } = {}) {
  const { own, ...deps } = over;
  return {
    ownSourcesFor: () => ({ sources, incomplete: false, recorded: false, ...own }),
    readPullRequests: vi.fn(async (_repoPath: string): Promise<readonly GhPrRow[] | null> => []),
    readMergeRequests: vi.fn(async (_repoPath: string): Promise<readonly GlabMrRow[] | null> => []),
    readSnapshot: vi.fn(async (_url: string): Promise<PullRequestSnapshot | null> => null),
    ...deps,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  _resetEpicPullRequestHoldsForTests();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('readCountingPullRequests', () => {
  it('returns every PR on the own branch, newest first, and no PR on another branch', async () => {
    const deps = depsFor([web], {
      readPullRequests: async () => [mergedRow(3), ghRow(8), ghRow(9, { headRefName: 'spike/ABC-12-try' }), ghRow(2, { state: 'CLOSED' })],
    });

    const { pullRequests, incomplete, sources } = await readCountingPullRequests('ABC-12', undefined, deps);

    expect(pullRequests.map(({ number, state }) => [number, state])).toEqual([[8, 'open'], [3, 'merged'], [2, 'closed']]);
    expect(pullRequests[0]).toEqual({
      url: 'https://github.com/acme/web/pull/8', repository: 'acme/web', number: 8, title: 'PR 8', state: 'open', isDraft: false,
      headRef: BRANCH, adopted: false, checks: 'passing', review: 'approved', mergeable: true,
    });
    expect(pullRequests[1]).toMatchObject({ checks: null, review: null, mergeable: null });
    expect(incomplete).toBe(false);
    expect(sources).toEqual([web]);
  });

  it('reads failing, running and unread checks as what they are, and no checks as passing only for ci: none', async () => {
    const checksOf = async (row: Partial<GhPrRow>, source: OwnSource = web) =>
      (await readCountingPullRequests('ABC-12', undefined, depsFor([source], { readPullRequests: async () => [ghRow(1, row)] }))).pullRequests[0]!.checks;

    expect(await checksOf({ statusCheckRollup: [{ name: 't', status: 'COMPLETED', conclusion: 'FAILURE' }] as GhPrRow['statusCheckRollup'] })).toBe('failing');
    expect(await checksOf({ statusCheckRollup: [] })).toBe('running');
    expect(await checksOf({ statusCheckRollup: [] }, { ...web, ciNone: true })).toBe('passing');
    expect(await checksOf({ statusCheckRollup: undefined })).toBe('unknown');
  });

  const adopted: OwnSource = { ...web, branch: 'their-branch', adopted: { number: 40, url: 'https://github.com/acme/web/pull/40' } };

  it('takes an adopted PR from the listing without a read of its own', async () => {
    const deps = depsFor([adopted], { own: { recorded: true }, readPullRequests: async () => [ghRow(40, { headRefName: 'their-branch' })] });

    const { pullRequests } = await readCountingPullRequests('ABC-12', undefined, deps);

    expect(pullRequests.map(({ number, adopted: isAdopted }) => [number, isAdopted])).toEqual([[40, true]]);
    expect(deps.readSnapshot).not.toHaveBeenCalled();
  });

  it('reads an adopted PR outside the listing once, and not again within 60 seconds', async () => {
    const deps = depsFor([adopted], { own: { recorded: true }, readSnapshot: vi.fn(async () => snapshot()) });
    const read = () => readCountingPullRequests('ABC-12', undefined, deps);

    expect((await read()).pullRequests).toEqual([expect.objectContaining({
      number: 40, state: 'open', title: 'Adopted', adopted: true, checks: 'passing', review: 'approved', repository: 'acme/web',
    })]);
    await vi.advanceTimersByTimeAsync(59_000);
    await read();
    expect(deps.readSnapshot).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await read();
    expect(deps.readSnapshot).toHaveBeenCalledTimes(2);
  });

  it('runs at most four single reads at once', async () => {
    const waiting: Array<() => void> = [];
    let started = 0;
    const readSnapshot = () => {
      started += 1;
      return new Promise<PullRequestSnapshot>((resolve) => waiting.push(() => resolve(snapshot())));
    };
    const pending = Promise.all(Array.from({ length: 9 }, (_, i) => {
      const source = { ...adopted, adopted: { number: i + 1, url: `https://github.com/acme/web/pull/${i + 1}` } };
      return readCountingPullRequests(`ABC-${i}`, undefined, depsFor([source], { own: { recorded: true }, readSnapshot }));
    }));

    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(4);
    waiting.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(8);
    waiting.splice(0).forEach((release) => release());
    await vi.advanceTimersByTimeAsync(0);
    waiting.splice(0).forEach((release) => release());
    expect(await pending).toHaveLength(9);
  });

  it('an adopted PR that does not answer is unknown; one the merge set recorded is merged', async () => {
    const stateOf = async (source: OwnSource) =>
      (await readCountingPullRequests('ABC-12', undefined, depsFor([source], { own: { recorded: true } }))).pullRequests[0];

    expect(await stateOf(adopted)).toMatchObject({ state: 'unknown', checks: null, review: null, mergeable: null });
    expect(await stateOf({ ...adopted, repoMerged: true })).toMatchObject({ state: 'merged' });
    expect(await stateOf({ ...api, adopted: { number: 5, url: 'https://gitlab.test/acme/team/api/-/merge_requests/5' } }))
      .toMatchObject({ state: 'unknown', repository: 'acme/team/api' });
  });

  it('is incomplete, and does not throw, when a listing or the membership record cannot be read', async () => {
    const unread = await readCountingPullRequests('ABC-12', undefined, depsFor([web, api], {
      readPullRequests: async () => null,
      readMergeRequests: async () => [glRow(4)],
    }));
    expect(unread).toMatchObject({ incomplete: true, pullRequests: [{ number: 4 }] });

    const damaged = depsFor([], { ownSourcesFor: () => { throw new Error('Membership of ABC-12 is incomplete'); } });
    expect(await readCountingPullRequests('ABC-12', undefined, damaged)).toEqual({ pullRequests: [], incomplete: true, sources: [] });
  });

  it('answers nothing for a key no project owns', async () => {
    expect(await readCountingPullRequests('ZZZ-1', undefined, depsFor([], { ownSourcesFor: () => null })))
      .toEqual({ pullRequests: [], incomplete: false, sources: [] });
  });

  describe('GitLab', () => {
    const readMr = (rows: GlabMrRow[], derived?: DerivedIssueState) =>
      readCountingPullRequests('ABC-12', derived, depsFor([api], { readMergeRequests: async () => rows })).then((read) => read.pullRequests);

    it('an open MR without a pipeline and without derived facts is unknown, never passing', async () => {
      expect(await readMr([glRow(4)])).toEqual([expect.objectContaining({
        number: 4, repository: 'acme/team/api', state: 'open', checks: 'unknown', review: 'unknown', mergeable: null,
      })]);
    });

    it('takes the checks of the only open MR from the derived state', async () => {
      const derived = derivedWith({ url: `${glRow(4).web_url!}/`, checks: 'red', mergeable: false });

      expect((await readMr([glRow(4), glRow(3, { state: 'merged' })], derived))[0]).toMatchObject({ checks: 'failing', mergeable: false });
      expect((await readMr([glRow(4), glRow(5)], derived)).map((pr) => pr.checks)).toEqual(['unknown', 'unknown']);
    });
  });

  it('adds the derived merged PR that no listing holds, only for a ticket without a membership record', async () => {
    const derived = derivedWith({ url: 'https://github.com/acme/web/pull/1', number: 1, merged: true });

    expect((await readCountingPullRequests('ABC-12', derived, depsFor([web]))).pullRequests)
      .toEqual([expect.objectContaining({ number: 1, state: 'merged', repository: 'acme/web', checks: null })]);
    expect((await readCountingPullRequests('ABC-12', derived, depsFor([web], { own: { recorded: true } }))).pullRequests).toEqual([]);
    expect((await readCountingPullRequests('ABC-12', derivedWith({ url: 'https://github.com/acme/web/pull/1' }), depsFor([web]))).pullRequests).toEqual([]);
  });

  it('lists a PR that two sources hold once', async () => {
    const deps = depsFor([web, { ...web, repoPath: '/code/web-copy' }], {
      readPullRequests: async (path) => [ghRow(8, path === '/code/web' ? {} : { url: 'https://github.com/Acme/Web/pull/8/' })],
    });

    expect((await readCountingPullRequests('ABC-12', undefined, deps)).pullRequests).toHaveLength(1);
  });
});

describe('readConfirmedPullRequest', () => {
  const ref = (url: string): ParsedPullRequestRef => parsePullRequestRef(url)!;
  const nine = ref('https://github.com/acme/web/pull/9');
  const registered = (forge: 'github' | 'gitlab', repoPath: string) => async () => ({ projectKey: 'web', forge, repository: 'acme/web', repoPath });
  const depsWith = (over: Partial<EpicPullRequestDeps> = {}) => ({ ...depsFor([]), registeredRepository: vi.fn(async () => null), ...over });

  it('takes the row of its registered repository, on any branch, without a read of its own', async () => {
    const deps = depsWith({ registeredRepository: registered('github', '/code/web'), readPullRequests: vi.fn(async () => [ghRow(8), ghRow(9, { headRefName: 'try-it' })]) });
    expect(await readConfirmedPullRequest(nine, snapshot({ title: 'Old' }), deps)).toMatchObject({ number: 9, title: 'PR 9', headRef: 'try-it', checks: 'passing', adopted: false });
    expect(deps.readPullRequests).toHaveBeenCalledWith('/code/web');
    expect(deps.readSnapshot).not.toHaveBeenCalled();
  });

  it('reads no checks as passing only in a repository that declares ci: none', async () => {
    const readPullRequests = async () => [ghRow(9, { statusCheckRollup: [] })];
    const checksWith = async (ciNone: boolean) => (await readConfirmedPullRequest(nine, null, depsWith({
      readPullRequests, registeredRepository: async () => ({ projectKey: 'web', forge: 'github', repository: 'acme/web', repoPath: '/code/web', ciNone }),
    }))).checks;
    expect(await checksWith(true)).toBe('passing');
    expect(await checksWith(false)).toBe('running');
  });

  it('reads one that no listing holds once in 60 seconds, and never again once it is merged', async () => {
    const deps = depsWith();
    deps.readSnapshot.mockResolvedValueOnce(snapshot({ title: 'Read' })).mockResolvedValueOnce(snapshot({ state: 'merged' }));
    for (let i = 0; i < 3; i += 1) expect(await readConfirmedPullRequest(nine, null, deps)).toMatchObject({ state: 'open', title: 'Read', checks: 'passing' });
    expect(deps.readSnapshot).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await readConfirmedPullRequest(nine, snapshot(), deps)).toMatchObject({ state: 'merged', checks: null });
    }
    expect(deps.readSnapshot).toHaveBeenCalledTimes(2);
  });

  it('takes a stored merge without a read', async () => {
    const deps = depsWith();
    const pr = await readConfirmedPullRequest(nine, snapshot({ state: 'merged' }), deps);
    expect(pr).toMatchObject({ state: 'merged', title: 'Adopted', url: 'https://github.com/acme/web/pull/9' });
    expect(pr).not.toHaveProperty('stale');
    expect(deps.readSnapshot).not.toHaveBeenCalled();
  });

  it('keeps the stored state as stale when it cannot be read, never with passing checks', async () => {
    expect(await readConfirmedPullRequest(nine, snapshot(), depsWith()))
      .toMatchObject({ state: 'open', title: 'Adopted', stale: true, checks: 'unknown', review: 'unknown', mergeable: null });
    expect(await readConfirmedPullRequest(ref('https://github.com/acme/web/pull/10'), null, depsWith())).toMatchObject({ state: 'unknown', title: null });
  });

  it('reads a merge request only from its registered listing', async () => {
    const seven = ref('https://gitlab.test/acme/team/api/-/merge_requests/7');
    const listed = depsWith({ registeredRepository: registered('gitlab', '/code/api'), readMergeRequests: vi.fn(async () => [glRow(7)]) });
    expect(await readConfirmedPullRequest(seven, null, listed)).toMatchObject({ number: 7, state: 'open', checks: 'unknown' });
    const gone = depsWith({ registeredRepository: registered('gitlab', '/code/api') });
    expect(await readConfirmedPullRequest(seven, snapshot({ checks: 'pending' }), gone)).toMatchObject({ state: 'open', stale: true, checks: 'unknown' });
    expect(gone.readSnapshot).not.toHaveBeenCalled();
  });
});

describe('ownSourcesFor', () => {
  const ownDeps = (over: Partial<OwnSourceDeps> = {}): OwnSourceDeps => ({
    resolveIssueMembers: () => null,
    getMergeSet: () => null,
    resolveProject: () => ({ projectPath: '/code/web' }),
    isPolyrepoProject: () => false,
    forgeForProject: () => 'github',
    gitLabMrSources: () => [{ repoPath: '/code/poly/fe', branch: BRANCH, ciNone: true }],
    gitHubPrSources: () => [{ repoPath: '/code/poly/tools', branch: BRANCH, readOnly: true }],
    reviewBranchFor: () => 'team/branch',
    ...over,
  });
  const member = (key: string, repository: string, entry: Record<string, unknown> = {}, workspace?: { type: 'polyrepo' }) => ({
    key, checkout: `/code/${key}`, isHome: false,
    config: { name: key, path: `/code/${key}`, ...(workspace ? { workspace } : {}) },
    entry: { key, repository, defaultBranch: 'main', targetBranch: 'main', state: 'ready', ...entry },
  });
  const members = (...list: Array<ReturnType<typeof member>>) => () => list as unknown as ReturnType<OwnSourceDeps['resolveIssueMembers']>;

  it('is the project and its review branch for an ordinary ticket, and null when no project owns the key', () => {
    expect(ownSourcesFor('ABC-12', ownDeps())).toEqual({
      sources: [{ forge: 'github', repoPath: '/code/web', branch: 'team/branch' }], incomplete: false, recorded: false,
    });
    expect(ownSourcesFor('ABC-12', ownDeps({ resolveProject: () => null }))).toBeNull();
  });

  it('is every member repository of a polyrepo project', () => {
    expect(ownSourcesFor('ABC-12', ownDeps({ isPolyrepoProject: () => true }))!.sources).toEqual([
      { forge: 'gitlab', repoPath: '/code/poly/fe', branch: BRANCH, ciNone: true },
      { forge: 'github', repoPath: '/code/poly/tools', branch: BRANCH },
    ]);
  });

  it('is every member of the membership record, with its own branch, adoption and recorded merge', () => {
    const getMergeSet = (() => ({ repos: [{ repoKey: 'web', repoMerge: 'merged' }, { repoKey: 'api', repoMerge: 'pending' }] })) as unknown as OwnSourceDeps['getMergeSet'];
    const own = ownSourcesFor('ABC-12', ownDeps({
      getMergeSet,
      resolveIssueMembers: members(
        member('web', 'github:acme/web', { branch: 'their-branch', adopted: { number: 40, url: 'https://github.com/acme/web/pull/40', headSha: 's', adoptedAt: 't' } }),
        member('api', 'gitlab:acme/api'),
      ),
    }));

    expect(own).toEqual({
      sources: [
        { forge: 'github', repoPath: '/code/web', branch: 'their-branch', adopted: { number: 40, url: 'https://github.com/acme/web/pull/40' }, repoMerged: true },
        { forge: 'gitlab', repoPath: '/code/api', branch: BRANCH },
      ],
      incomplete: false,
      recorded: true,
    });
  });

  it('is incomplete for a member on another host and for an unreadable merge set', () => {
    expect(ownSourcesFor('ABC-12', ownDeps({ resolveIssueMembers: members(member('web', 'git:acme/web')) }))).toEqual({ sources: [], incomplete: true, recorded: true });
    expect(ownSourcesFor('ABC-12', ownDeps({
      resolveIssueMembers: members(member('web', 'github:acme/web')),
      getMergeSet: () => { throw new Error('database is locked'); },
    }))).toMatchObject({ sources: [{ repoPath: '/code/web' }], incomplete: true });
  });

  it('uses the member repositories of a member that is a polyrepo', () => {
    const own = ownSourcesFor('ABC-12', ownDeps({ resolveIssueMembers: members(member('poly', 'gitlab:acme/poly', {}, { type: 'polyrepo' })) }));
    expect(own!.sources.map((source) => source.repoPath)).toEqual(['/code/poly/fe', '/code/poly/tools']);
  });
});

describe('isOwnSearchResult', () => {
  const work = { forge: 'github' as const, repository: 'acme/web', repoPath: '/elsewhere/web' };
  const pr = { headRef: BRANCH, isCrossRepository: false };
  const repoFor = { gitHubRepoForListing: async () => 'Acme/Web' };

  it('is true on the exact repository and branch, by checkout or by GitHub name', async () => {
    expect(await isOwnSearchResult({ ...work, repoPath: '/code/web' }, pr, [web], { gitHubRepoForListing: async () => null })).toBe(true);
    expect(await isOwnSearchResult(work, pr, [web], repoFor)).toBe(true);
    expect(await isOwnSearchResult({ forge: 'gitlab', repository: 'acme/api', repoPath: '/code/api' }, pr, [web, api], repoFor)).toBe(true);
  });

  it('is false for a fork, another branch or another repository', async () => {
    expect(await isOwnSearchResult(work, { ...pr, isCrossRepository: true }, [web], repoFor)).toBe(false);
    expect(await isOwnSearchResult(work, { ...pr, headRef: 'spike/ABC-12-try' }, [web], repoFor)).toBe(false);
    expect(await isOwnSearchResult({ ...work, repository: 'acme/other' }, pr, [web], repoFor)).toBe(false);
    expect(await isOwnSearchResult(work, pr, [web], { gitHubRepoForListing: () => Promise.reject(new Error('git failed')) })).toBe(false);
  });
});
