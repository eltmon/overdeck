/** PAN-7164: a limit that holds when the work never settles, and shared reads that do not outlive theirs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSettledTtlPromiseCache, SHARED_LOAD_LIMIT_MS, SharedLoadLimitError } from '../concurrency.js';
import { msUntilRequestLimit, RequestTimeLimitError, withRequestLimit } from '../time-limit.js';

const never = <T>() => new Promise<T>(() => {});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('withRequestLimit', () => {
  it('rejects at the limit and aborts the request when the body never settles', async () => {
    let signal!: AbortSignal;
    const read = withRequestLimit('GET thing', 1_000, (given) => { signal = given; return never(); });
    const outcome = expect(read).rejects.toBeInstanceOf(RequestTimeLimitError);
    await vi.advanceTimersByTimeAsync(1_000);
    await outcome;
    expect(signal.aborted).toBe(true);
  });

  it('gives the answer or the request\'s own error, and leaves no timer', async () => {
    await expect(withRequestLimit('GET thing', 1_000, async () => 7)).resolves.toBe(7);
    await expect(withRequestLimit('GET thing', 1_000, async () => { throw new Error('HTTP 500'); })).rejects.toThrow('HTTP 500');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('says what is left of the limit, and nothing once it is over', async () => {
    const seen: Array<number | undefined> = [msUntilRequestLimit()];
    const startedAt = Date.now();
    await withRequestLimit('GET thing', 1_000, async () => {
      for (const after of [0, 400, 1_000]) {
        vi.setSystemTime(startedAt + after);
        seen.push(msUntilRequestLimit());
      }
    });
    expect(seen).toEqual([undefined, 1_000, 600, undefined]);
  });
});

describe('createSettledTtlPromiseCache', () => {
  it('releases every caller of a load that never settles, names it, and loads again for the next one', async () => {
    const load = vi.fn<() => Promise<string>>().mockReturnValueOnce(never()).mockResolvedValue('fresh');
    const cache = createSettledTtlPromiseCache<string, string>(1_000, undefined, undefined, { step: 'MR listing', limitMs: 5_000 });
    const joined = Promise.allSettled([cache('/myn/api', load), cache('/myn/api', load)]);
    expect(load).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    for (const outcome of await joined) expect(outcome).toMatchObject({ status: 'rejected', reason: expect.any(SharedLoadLimitError) });
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/MR listing for \/myn\/api/));
    await expect(cache('/myn/api', load)).resolves.toBe('fresh');
  });

  it('answers with onLimit, which is not cached, and ignores the late answer', async () => {
    let answer!: (value: string) => void;
    const load = vi.fn<() => Promise<string | null>>().mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValue('fresh');
    const cache = createSettledTtlPromiseCache<string, string | null>(60_000, undefined, undefined, { limitMs: 5_000, onLimit: () => null });
    const first = cache('k', load);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(first).resolves.toBeNull();
    await expect(cache('k', load)).resolves.toBe('fresh');
    answer('late');
    await vi.advanceTimersByTimeAsync(0);
    await expect(cache('k', load)).resolves.toBe('fresh');
  });

  it('limits a cache that asks for no limit of its own', async () => {
    const cache = createSettledTtlPromiseCache<string, string>(1_000);
    const outcome = expect(cache('k', never)).rejects.toBeInstanceOf(SharedLoadLimitError);
    await vi.advanceTimersByTimeAsync(SHARED_LOAD_LIMIT_MS);
    await outcome;
    expect(vi.getTimerCount()).toBe(0);
  });
});
