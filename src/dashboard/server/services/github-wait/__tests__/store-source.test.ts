import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InterestSet } from '../../../../../lib/github-state/interest.js';
import type { LocalPullRequest } from '../../../../../lib/github-state/local-state.js';
import type { RepositoryView } from '../../../../../lib/github-state/local-view.js';
import { GitHubStateStore } from '../../../../../lib/github-state/store.js';
import type { ConfirmChecks } from '../../pr-checks-confirm.js';
import { type GitHubStateSource, GitHubStateUnavailable, prInterestKey } from '../sources.js';
import { storeSource } from '../store-source.js';

const KEY = { host: 'github.com', repository: 'O/R', number: 7 };
const release = vi.fn();
const existing = {
  readPr: vi.fn(async () => null), readCi: vi.fn(async () => null), onChange: vi.fn(() => () => undefined),
  holdInterest: vi.fn(() => () => undefined), findIssuePr: vi.fn(async () => null),
};
const confirm = vi.fn<ConfirmChecks>(async (_key, _row, snapshot) => snapshot);
let store: GitHubStateStore;
let interest: InterestSet;
let source: GitHubStateSource;
const reader = {
  tracks: (repository: string) => repository.toLowerCase() === 'o/r',
  refresh: vi.fn(async () => undefined), wantChecks: vi.fn(async () => undefined), wantCi: vi.fn(async () => undefined), hold: vi.fn(() => release),
  view: (repository: string): RepositoryView => ({
    open: { value: store.listOpenPrs(repository).filter((record) => record.key.number !== 9) as LocalPullRequest[], confirmedAt: 1, restored: false },
    finished: null, issuesChangedAt: null, defaultBranch: null,
  }),
};
const readChecks = () => store.applyChecksRead('o/r', 'sha-1', {
  runs: [{ id: 1, suiteId: 1, name: 'lint', status: 'completed', conclusion: 'success', completedAt: null }], statuses: [],
}, Date.now());

beforeEach(() => {
  vi.clearAllMocks();
  store = new GitHubStateStore();
  interest = new InterestSet();
  source = storeSource(store, interest, reader, existing, confirm);
  store.applyPr('o/r', { number: 7, state: 'open', headSha: 'sha-1' });
});

describe('storeSource (PAN-6698 WI-14, PAN-7396)', () => {
  it('asks the reader for a repository GitHub has not confirmed, and is unavailable when that fails', async () => {
    await expect(source.readPr(KEY)).rejects.toThrow(GitHubStateUnavailable);
    expect(reader.refresh).toHaveBeenCalledWith('O/R');
    reader.refresh.mockImplementationOnce(async () => { store.markSeeded('o/r'); });
    expect(await source.readPr(KEY)).toMatchObject({ headSha: 'sha-1' });
    expect(existing.readPr).not.toHaveBeenCalled();
  });

  it('answers from the store, and has checks that were not read read first', async () => {
    store.markSeeded('o/r');
    expect((await source.readPr(KEY))?.snapshot).toMatchObject({ state: 'open', checks: 'pending' });
    reader.wantChecks.mockImplementationOnce(async () => { readChecks(); });
    expect((await source.readPr(KEY))?.snapshot.checks).toBe('green');
    await source.readPr(KEY);
    expect(reader.wantChecks).toHaveBeenCalledTimes(2);
    expect(confirm.mock.calls.at(-1)![1]).toMatchObject({ headRefOid: 'sha-1', statusCheckRollup: [{ name: 'lint' }] });
    expect(existing.readPr).not.toHaveBeenCalled();
  });

  it('a PR that left the open ones is unavailable, not open, until its end is known', async () => {
    store.markSeeded('o/r');
    store.applyPr('o/r', { number: 9, state: 'open', headSha: 'sha-9' });
    await expect(source.readPr({ ...KEY, number: 9 })).rejects.toThrow(GitHubStateUnavailable);
  });

  it('leaves an untracked repository, another host and a PR the store does not hold to the existing source', async () => {
    store.markSeeded('o/r');
    for (const key of [{ ...KEY, repository: 'o/other' }, { ...KEY, host: 'github.example.com' }, { ...KEY, number: 1 }]) await source.readPr(key);
    expect(existing.readPr).toHaveBeenCalledTimes(3);
  });

  it('has the reader keep the CI branch of a tracked repository while a wait holds it', async () => {
    await source.readCi('O/R', 'main');
    await source.readCi('o/other', 'main');
    expect(reader.wantCi.mock.calls).toEqual([['O/R']]);
    expect(existing.readCi).toHaveBeenCalledTimes(2);
    const letGo = source.holdInterest('ci:o/r@main');
    source.holdInterest('ci:o/other@main')();
    expect(reader.hold.mock.calls).toEqual([['o/r']]);
    letGo();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('holds a waited-on PR in the interest set, counted', () => {
    const woken = vi.fn();
    interest.onHold = woken;
    const releases = [source.holdInterest(prInterestKey(KEY)), source.holdInterest(prInterestKey(KEY))];
    expect(interest.heldNumbers('O/R')).toEqual([7]);
    expect(interest.heldRepositories()).toEqual(['o/r']);
    expect(woken.mock.calls).toEqual([['o/r']]);
    releases[0]!();
    releases[0]!();
    expect(interest.heldNumbers('o/r')).toEqual([7]);
    releases[1]!();
    expect(interest.heldRepositories()).toEqual([]);
  });
});
