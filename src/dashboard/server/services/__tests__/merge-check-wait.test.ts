import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubPullRequestState } from '../../../../lib/github-app.js';
import { checksWaitNote, settledPullRequestState } from '../merge-check-wait.js';

describe('checksWaitNote (PAN-7238)', () => {
  it.each([
    [{ checks: 'pending', pendingChecks: 20 }, 'waits for 20 checks of #7227'],
    [{ checks: 'pending', pendingChecks: 1 }, 'waits for 1 check of #7227'],
    [{ checks: 'none' }, 'waits for the checks of #7227'],
    [{ checks: 'green', mergeable: null }, 'waits until GitHub knows whether #7227 can merge'],
  ] as const)('%j reads "%s"', (facts, note) => expect(checksWaitNote(7227, facts)).toBe(note));
});

describe('settledPullRequestState (PAN-7238)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const state = (mergeable: boolean | null, merged = false) => ({ state: 'OPEN', mergeable, merged }) as GitHubPullRequestState;

  it('reads again while mergeability is not known, at most three times', async () => {
    const read = vi.fn(async () => state(null));
    const settled = settledPullRequestState(read);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await settled).mergeable).toBeNull();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each([state(true), state(false), state(null, true)])('reads once when there is an answer', async (answer) => {
    const read = vi.fn(async () => answer);
    await expect(settledPullRequestState(read)).resolves.toBe(answer);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
