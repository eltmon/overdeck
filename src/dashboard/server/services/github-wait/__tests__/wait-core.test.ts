import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { emitRepoChange, githubStateChanges, repoChangeKey } from '../changes.js';
import type { WaitOutcome } from '../predicates.js';
import { waitFor } from '../wait-core.js';

const REPO = 'eltmon/overdeck';
const KEY = repoChangeKey(REPO);
const done = (value: string): WaitOutcome | null => (value === 'green' ? { outcome: 'success', reason: 'checks-green' } : null);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  expect(githubStateChanges.listenerCount(KEY)).toBe(0);
  vi.useRealTimers();
});

describe('waitFor (PAN-6698 WI-6)', () => {
  it('resolves at once when the condition already holds, holding no interest', async () => {
    const read = vi.fn(async () => 'green');
    const holdInterest = vi.fn(() => () => undefined);
    await expect(waitFor({ read, done, changeKey: KEY, timeoutMs: 50_000, holdInterest })).resolves.toEqual({
      status: 'done', outcome: { outcome: 'success', reason: 'checks-green' }, value: 'green',
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(holdInterest).not.toHaveBeenCalled();
  });

  it('resolves on a change event, with one read per event, and releases its interest', async () => {
    let state = 'pending';
    const read = vi.fn(async () => state);
    const release = vi.fn();
    const waiting = waitFor({ read, done, changeKey: KEY, timeoutMs: 50_000, holdInterest: () => release });
    await vi.advanceTimersByTimeAsync(5_000);
    emitRepoChange(REPO);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(2);
    state = 'green';
    emitRepoChange('Eltmon/Overdeck');
    await expect(waiting).resolves.toMatchObject({ status: 'done', value: 'green' });
    expect(read).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('does not lose a change that lands while a read is running', async () => {
    let state = 'pending';
    const read = vi.fn(async () => {
      const seen = state;
      await new Promise((resolve) => setTimeout(resolve, 100)); // wall-clock-ok: simulated latency on fake timers
      return seen;
    });
    const waiting = waitFor({ read, done, changeKey: KEY, timeoutMs: 50_000 });
    await vi.advanceTimersByTimeAsync(50);
    state = 'green';
    emitRepoChange(REPO);
    await vi.advanceTimersByTimeAsync(150);
    await expect(waiting).resolves.toMatchObject({ status: 'done' });
  });

  it('never accepts a green whose read a change overlapped: a push may have replaced the head (PAN-6867)', async () => {
    let head = 'old';
    const read = vi.fn(async () => {
      const seen = { head, checks: head === 'old' || Date.now() >= pushedAt + 20_000 ? 'green' : 'pending' };
      await new Promise((resolve) => setTimeout(resolve, 2_000)); // wall-clock-ok: simulated latency on fake timers
      return seen;
    });
    const pushedAt = Date.now() + 1_000;
    const waiting = waitFor({ read, done: (value) => done(value.checks), changeKey: KEY, timeoutMs: 50_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    head = 'new';
    emitRepoChange(REPO);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    emitRepoChange(REPO);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(waiting).resolves.toMatchObject({ status: 'done', value: { head: 'new', checks: 'green' } });
  });

  it('answers pending when a change overlapped every read until the deadline (PAN-6867)', async () => {
    const read = vi.fn(async () => {
      setTimeout(() => emitRepoChange(REPO), 500); // wall-clock-ok: simulated webhook on fake timers
      await new Promise((resolve) => setTimeout(resolve, 1_000)); // wall-clock-ok: simulated latency on fake timers
      return 'green';
    });
    const waiting = waitFor({ read, done, changeKey: KEY, timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(waiting).resolves.toMatchObject({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(1_000);
  });

  it('re-reads after 30 s with no event and answers pending at the timeout', async () => {
    const read = vi.fn(async () => 'pending');
    const waiting = waitFor({ read, done, changeKey: KEY, timeoutMs: 50_000 });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(waiting).resolves.toEqual({ status: 'pending', value: 'pending' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('a slow re-check is abandoned, and its signal aborted, at the deadline', async () => {
    const signals: AbortSignal[] = [];
    const read = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length > 1) await new Promise((resolve) => setTimeout(resolve, 20_000)); // wall-clock-ok: simulated latency on fake timers
      return 'pending';
    });
    let settled = false;
    const waiting = waitFor({ read, done, changeKey: KEY, timeoutMs: 35_000 }).finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(34_999);
    expect(read).toHaveBeenCalledTimes(2);
    expect(settled).toBe(false);
    expect(signals[1]!.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toEqual({ status: 'pending', value: 'pending' });
    expect(signals[1]!.aborted).toBe(true);
  });

  it('answers at once when the request is aborted', async () => {
    const request = new AbortController();
    const waiting = waitFor({ read: async () => 'pending', done, changeKey: KEY, timeoutMs: 50_000, signal: request.signal });
    await vi.advanceTimersByTimeAsync(1_000);
    request.abort();
    await expect(waiting).resolves.toEqual({ status: 'pending', value: 'pending' });
  });

  it('keeps the last value when a later read fails', async () => {
    const read = vi.fn<() => Promise<string>>().mockResolvedValueOnce('pending').mockRejectedValue(new Error('rate limited'));
    const waiting = waitFor({ read, done, changeKey: KEY, timeoutMs: 40_000 });
    await vi.advanceTimersByTimeAsync(40_000);
    await expect(waiting).resolves.toEqual({ status: 'pending', value: 'pending' });
  });

  it('clamps the timeout to one wait chunk', async () => {
    const waiting = waitFor({ read: async () => 'pending', done, changeKey: KEY, timeoutMs: 10 * 60_000 });
    await vi.advanceTimersByTimeAsync(50_000);
    await expect(waiting).resolves.toMatchObject({ status: 'pending' });
  });
});
