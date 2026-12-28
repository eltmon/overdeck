/** PAN-7683: a kept "no merged pull request" while the repository waits for its first turn in the local GitHub state. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ repository: 'o/web' }));
vi.mock('../github-listing-repos.js', () => ({ gitHubRepoForListing: async () => mocks.repository }));
vi.mock('../feature-branch-cache.js', () => ({ readFeatureBranchCached: async () => null }));

import { setDeferred } from '../../github-state/deferred.js';
import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import { lookAtNoMerged, type NoMerged } from '../no-merged-pull-request.js';

const HOUR = 60 * 60_000;
let withdraw: () => void;
let none: NoMerged;
const look = () => lookAtNoMerged(none, true, '/repos/web', 'feature/pan-5', () => 'then');

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-28T12:00:00Z') });
  mocks.repository = 'o/web';
  none = { row: null, at: Date.now() - HOUR, repository: 'o/web', ticket: 'then', head: null };
  withdraw = setGitHubLocalState({ finishedPullRequests: () => null } as unknown as GitHubLocalState);
});
afterEach(() => {
  withdraw();
  setDeferred([], 0);
  vi.useRealTimers();
});

it('stands while the repository waits, and is asked for again once it does not and is still not known', async () => {
  setDeferred(['o/web'], HOUR);
  expect(await look()).toBe(none);
  setDeferred([], HOUR);
  expect(await look()).toBeNull();
});

it('does not stand for a checkout that has another repository now', async () => {
  mocks.repository = 'o/other';
  setDeferred(['o/web', 'o/other'], HOUR);
  expect(await look()).toBeNull();
});
