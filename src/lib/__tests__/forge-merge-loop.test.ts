import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const app = vi.hoisted(() => ({ state: vi.fn(), merge: vi.fn() }));
vi.mock('../github-app-installations.js', () => ({ appCoversRepo: async () => true }));
vi.mock('../github-app.js', () => ({
  getPullRequestState: app.state, mergePullRequestWithApp: app.merge,
  parsePullRequestRef: () => ({ owner: 'O', repo: 'r', number: 1 }), listPullRequestsForHead: vi.fn(), isGitHubAppConfigured: () => true,
}));

import { getForgeAdapter, GITHUB_MERGE_TIMEOUT_MS } from '../forge.js';
import { setGitHubLocalState, type GitHubLocalState } from '../github-state/local-state.js';

const waiting = { state: 'OPEN', merged: false, draft: false, checksFailed: false, checksPending: true, mergeable: true, mergeableState: 'blocked', headSha: 'a' };
const ready = { ...waiting, checksPending: false, mergeableState: 'clean' };
const merge = () => getForgeAdapter('github').mergeReviewArtifact({ forge: 'github', url: 'https://github.com/O/r/pull/1', cwd: '/tmp' });

const listeners = new Set<(repositories: readonly string[]) => void>();
let held = 0;
let unregister: () => void;
const change = (repository: string) => { for (const listener of listeners) listener([repository]); };

beforeEach(() => {
  vi.useFakeTimers();
  app.state.mockReset().mockResolvedValue(waiting);
  app.merge.mockReset().mockResolvedValue({ merged: true });
  unregister = setGitHubLocalState({
    hold: () => { held += 1; return () => { held -= 1; }; },
    onChange: (listener: (repositories: readonly string[]) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  } as unknown as GitHubLocalState);
});
afterEach(() => { unregister(); vi.useRealTimers(); });

describe('the merge loop (PAN-7396)', () => {
  it('reads at most once a minute while nothing changes, and once more before it gives up', async () => {
    const result = merge().then(() => 'merged', (error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(GITHUB_MERGE_TIMEOUT_MS - 1);
    expect(app.state).toHaveBeenCalledTimes(15);
    app.state.mockResolvedValue(ready);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe('merged');
    expect([held, listeners.size]).toEqual([0, 0]);
  });

  it('answers a change of its repository within seconds, and a burst of changes with one read', async () => {
    const result = merge();
    await vi.advanceTimersByTimeAsync(10_000);
    change('other/repo');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(app.state).toHaveBeenCalledTimes(1);
    app.state.mockResolvedValue(ready);
    for (let check = 0; check < 5; check += 1) change('o/r');
    await vi.advanceTimersByTimeAsync(0);
    await result;
    expect(app.state).toHaveBeenCalledTimes(2);
  });

  it('does not miss a change that arrives while it reads, and says when time is up', async () => {
    app.state.mockImplementationOnce(async () => { change('o/r'); return waiting; });
    const result = merge().catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.state).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(GITHUB_MERGE_TIMEOUT_MS);
    expect(await result).toContain('Timed out');
    expect([held, listeners.size]).toEqual([0, 0]);
  });
});
