import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InterestSet } from '../../../../../lib/github-state/interest.js';
import { GitHubStateStore } from '../../../../../lib/github-state/store.js';
import type { ConfirmChecks } from '../../pr-checks-confirm.js';
import { type GitHubStateSource, prInterestKey } from '../sources.js';
import { storeSource } from '../store-source.js';

const KEY = { host: 'github.com', repository: 'O/R', number: 7 };
const existing = {
  readPr: vi.fn(async () => null), readCi: vi.fn(async () => null), onChange: vi.fn(() => () => undefined),
  holdInterest: vi.fn(() => () => undefined), findIssuePr: vi.fn(async () => null),
};
const confirm = vi.fn<ConfirmChecks>(async (_key, _row, snapshot) => ({ ...snapshot, checks: 'pending' }));
let store: GitHubStateStore;
let interest: InterestSet;
let source: GitHubStateSource;

beforeEach(() => {
  vi.clearAllMocks();
  store = new GitHubStateStore();
  interest = new InterestSet();
  source = storeSource(store, interest, existing, confirm);
  store.applyPr('o/r', { number: 7, state: 'open', headSha: 'sha-1' });
});

describe('storeSource (PAN-6698 WI-14)', () => {
  it('leaves a PR the store has not fully read to the existing source', async () => {
    await source.readPr(KEY);
    store.markSeeded('o/r');
    await source.readPr(KEY);
    expect(existing.readPr).toHaveBeenCalledTimes(2);
  });

  it('answers a fully read PR from the store, with its checks confirmed', async () => {
    store.markSeeded('o/r');
    store.applyChecksRead('o/r', 'sha-1', { runs: [{ id: 1, suiteId: 1, name: 'lint', status: 'completed', conclusion: 'success', completedAt: null }], statuses: [] }, Date.now());
    expect(await source.readPr(KEY)).toMatchObject({ headSha: 'sha-1', snapshot: { state: 'open', checks: 'pending' } });
    expect(existing.readPr).not.toHaveBeenCalled();
    expect(confirm.mock.calls[0]![1]).toMatchObject({ headRefOid: 'sha-1', statusCheckRollup: [{ name: 'lint' }] });
  });

  it('holds a waited-on PR in the interest set, counted, and leaves CI keys to the existing source', () => {
    const woken = vi.fn();
    interest.onHold = woken;
    const releases = [source.holdInterest(prInterestKey(KEY)), source.holdInterest(prInterestKey(KEY))];
    expect(interest.heldNumbers('O/R')).toEqual([7]);
    expect(woken.mock.calls).toEqual([['o/r']]);
    releases[0]!();
    releases[0]!();
    expect(interest.heldNumbers('o/r')).toEqual([7]);
    releases[1]!();
    expect(interest.heldNumbers('o/r')).toEqual([]);
    source.holdInterest('ci:o/r@main');
    expect(existing.holdInterest).toHaveBeenCalledWith('ci:o/r@main');
  });
});
