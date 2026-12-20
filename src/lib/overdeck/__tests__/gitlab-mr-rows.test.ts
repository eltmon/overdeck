/** PAN-5824: one open-MR listing per repo for every caller, and a merged page read only when it can have changed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { withGitHubCaller } from '../../github-quota/caller-context.js';
import { _resetGitLabGateForTests, gitLabCall, recordGitLabBudget, recordGitLabRefusal, waitForGitLab } from '../../gitlab-quota/gate.js';
import { listOpenGitLabMergeRequests } from '../../gitlab-merge-requests.js';
import { _resetGitLabMrListingCacheForTests, readRepoMergeRequests } from '../gitlab-mr-listing.js';
import { type GlabMrRow, listOpenRepoMergeRequests } from '../gitlab-mr-rows.js';

const REPO = '/rows/api';
let open: GlabMrRow[];
let merged: GlabMrRow[];
const api = vi.fn(async (_path: string, query: string): Promise<readonly GlabMrRow[]> =>
  gitLabCall({ op: 'GET merge_requests' }, async () => (query.startsWith('state=opened') ? open : merged)));
const queries = (state: string) => api.mock.calls.filter(([, query]) => query.startsWith(`state=${state}`)).length;

beforeEach(async () => {
  await _resetGitLabGateForTests();
  _resetGitLabMrListingCacheForTests();
  vi.useFakeTimers();
  api.mockClear();
  open = [{ iid: 1, state: 'opened', source_branch: 'feature/min-1' }];
  merged = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the shared open listing', () => {
  it('answers the ready set, membership and the merge gate from one request', async () => {
    await Promise.all([readRepoMergeRequests(REPO, api), listOpenRepoMergeRequests(REPO, api)]);

    expect(await listOpenGitLabMergeRequests(REPO)).toEqual(open);
    expect(queries('opened')).toBe(1);
  });

  it('throws on a refused read and caches nothing, so it never reads as no MR', async () => {
    recordGitLabRefusal('gitlab.com', new Headers({ 'retry-after': '10' }));
    await expect(listOpenRepoMergeRequests(REPO, api)).rejects.toThrow('GitLab rate limit');

    await vi.advanceTimersByTimeAsync(10_000);
    await expect(listOpenRepoMergeRequests(REPO, api)).resolves.toEqual(open);
  });

  it('a merge waits out a refusal a background read cached as unreadable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    recordGitLabRefusal('gitlab.com', new Headers({ 'retry-after': '10' }));
    expect(await readRepoMergeRequests(REPO, api)).toBeNull();

    const read = waitForGitLab(() => withGitHubCaller('merge', () => listOpenRepoMergeRequests(REPO, api)));
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(read).resolves.toEqual(open);
  });

  it('a merge that joins a background read stopped by the reserve asks again itself', async () => {
    recordGitLabBudget('gitlab.com', new Headers({ 'ratelimit-limit': '100', 'ratelimit-remaining': '5' }));

    const background = withGitHubCaller('pr-cache', () => listOpenRepoMergeRequests(REPO, api));
    const refused = expect(background).rejects.toMatchObject({ backgroundOnly: true });
    const merge = withGitHubCaller('merge', () => listOpenRepoMergeRequests(REPO, api));

    await refused;
    await expect(merge).resolves.toEqual(open);
  });
});

describe('the merged page', () => {
  it('is read once while no MR leaves the open listing', async () => {
    for (let tick = 0; tick < 5; tick += 1) {
      await readRepoMergeRequests(REPO, api);
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(queries('opened')).toBe(5);
    expect(queries('merged')).toBe(1);
  });

  it('is read again when an open MR leaves, and until GitLab finishes merging it', async () => {
    await readRepoMergeRequests(REPO, api);
    const was = open[0]!;
    open = [];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await readRepoMergeRequests(REPO, api)).toEqual([]);

    merged = [{ ...was, state: 'merged' }];
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await readRepoMergeRequests(REPO, api)).toEqual(merged);
  });
});
