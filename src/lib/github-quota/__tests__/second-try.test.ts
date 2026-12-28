/** PAN-7668: who is refused by the limit asks once more, and only once. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NetworkPausedError } from '../../network/network-call.js';
import { askOnceMore, resetSecondTriesForTests, SECOND_TRY_SPREAD_MS, secondTryAt } from '../second-try.js';

const START = Date.UTC(2026, 11, 27, 17, 0);
const refused = (inMs = 40_000) => new NetworkPausedError('api.github.com', 'budget', Date.now() + inMs);

beforeEach(() => { vi.useFakeTimers({ now: START }); });
afterEach(() => {
  resetSecondTriesForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the second try (PAN-7668)', () => {
  it('comes at the named time and up to 5 seconds later, also for an error inside another', () => {
    expect(secondTryAt(refused(), () => 0)).toBe(START + 40_000);
    expect(secondTryAt(new Error('lookup failed', { cause: refused() }), () => 1)).toBe(START + 40_000 + SECOND_TRY_SPREAD_MS);
    // A time that has passed by now means at once.
    expect(secondTryAt(refused(-10_000), () => 0)).toBe(START);
  });

  it('is only for the limit: what GitHub, the network or low-data mode says has its own rules', () => {
    for (const reason of ['offline', 'low-data', 'busy', 'not-yet'] as const) expect(secondTryAt(new NetworkPausedError('api.github.com', reason, START + 1))).toBeNull();
    expect(secondTryAt(new Error('HTTP 502'))).toBeNull();
    expect(askOnceMore('a', new Error('HTTP 502'), vi.fn())).toBeNull();
  });

  it('runs once for a key, however often it was refused, and does not leave in the same second as nine others', async () => {
    const at: number[] = [];
    for (let key = 0; key < 10; key += 1) for (let i = 0; i < 3; i += 1) expect(askOnceMore(`look ${key}`, refused(), () => { at.push(Date.now() - START); })).toEqual(expect.any(Number));
    await vi.advanceTimersByTimeAsync(39_999);
    expect(at).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_001);
    expect(at).toHaveLength(10);
    expect(new Set(at.map((ms) => Math.floor(ms / 1_000))).size).toBeGreaterThan(1);
  });

  it('there is no third one, also when it is refused deep inside, and a later refusal has its own', async () => {
    const run = vi.fn(async () => {
      await Promise.resolve();
      expect(askOnceMore('look', refused(), run)).toBeNull();
    });
    askOnceMore('look', refused(), run);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    expect(askOnceMore('look', refused(), run)).toEqual(expect.any(Number));
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('what is not there yet is tried at each time that a refusal names, until it is there (PAN-7499)', async () => {
    let refusals = 4;
    const run = vi.fn(async () => { if (refusals-- > 0) askOnceMore('look', refused(), run, { untilThere: true }); });
    askOnceMore('look', refused(), run, { untilThere: true });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(run).toHaveBeenCalledTimes(5);
  });

  it('a second try that fails is named, and breaks nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    askOnceMore('look', refused(), () => { throw new Error('gone'); });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(warn).toHaveBeenCalledWith('[github-budget] the second try of look failed:', 'gone');
  });

  it('what a second try leaves running gets a second try of its own later', async () => {
    const later = vi.fn();
    askOnceMore('look', refused(), () => { setTimeout(() => later(askOnceMore('look', refused(), vi.fn())), 5 * 60_000); });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(later).toHaveBeenCalledWith(expect.any(Number));
  });
});
