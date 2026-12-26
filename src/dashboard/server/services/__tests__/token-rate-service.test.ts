import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TokenRateSnapshot } from '@overdeck/contracts';

import type { TokenRateRead, TokenRateReadResult, TokenRateRow } from '../../../../lib/overdeck/token-rate-rows.js';
import { createTokenRateService } from '../token-rate-service.js';

const MINUTE = 60_000;
/** 25 s into a minute; the timer first fires 40 s later, 5 s into the next one. */
const START = Date.parse('2026-12-24T12:00:25.000Z');

describe('createTokenRateService (PAN-7208)', () => {
  let ledger: TokenRateRow[];
  /** Added to the wall clock only: a clock change. */
  let wallJump: number;
  let failReads: boolean;
  let reseedNextTail: boolean;
  let reads: TokenRateRead[];
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    ledger = [];
    wallJump = 0;
    failReads = false;
    reseedNextTail = false;
    reads = [];
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
    vi.useRealTimers();
  });

  const wall = () => Date.now() + wallJump;

  /** The two reads of token-rate-rows.ts, over an array. */
  async function read(request: TokenRateRead): Promise<TokenRateReadResult> {
    reads.push(request);
    if (failReads) throw new Error('database is locked');
    const lastId = ledger.at(-1)?.id ?? 0;
    if (request.kind === 'seed') return { rows: ledger.filter((row) => row.ts >= request.sinceMs), lastId, reseed: false };
    if (reseedNextTail) {
      reseedNextTail = false;
      return { rows: [], lastId: request.afterId, reseed: true };
    }
    return { rows: ledger.filter((row) => row.id > request.afterId), lastId, reseed: false };
  }

  const newService = () => createTokenRateService({ read, now: wall, monotonic: () => performance.now() });

  function write(output: number, ts = wall()): void {
    ledger.push({
      id: ledger.length + 1, ts, agentId: 'conv-a', sessionType: 'conversation', provider: 'anthropic',
      input: 0, output, cacheRead: 0, cacheWrite: 0, cost: 0,
    });
  }

  const settle = () => vi.advanceTimersByTimeAsync(0);
  const kinds = () => reads.map((request) => request.kind);

  it('reads nothing without a subscriber; the first one causes one seed and one snapshot', async () => {
    const service = newService();
    write(500, START - MINUTE);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(reads).toEqual([]);
    vi.setSystemTime(START);

    const listener = vi.fn();
    service.subscribe(listener);
    await settle();

    expect(reads).toEqual([{ kind: 'seed', sinceMs: Date.parse('2026-12-24T11:00:00.000Z') }]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener.mock.calls[0]![0]).toMatchObject({ lastMinute: '2026-12-24T11:59:00.000Z', average: { output: 100 } });
  });

  it('sends one snapshot from one tail a minute later, with a late row in its own minute', async () => {
    const listener = vi.fn();
    newService().subscribe(listener);
    await settle();
    write(1_000);
    write(300, START - 10 * MINUTE);

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(reads.slice(1)).toEqual([{ kind: 'tail', afterId: 0 }]);
    expect(listener).toHaveBeenCalledTimes(2);
    const snapshot = listener.mock.calls[1]![0] as TokenRateSnapshot;
    expect(snapshot.lastMinute).toBe('2026-12-24T12:00:00.000Z');
    expect(snapshot.outputByMinute.at(-1)).toBe(1_000);
    expect(snapshot.outputByMinute.at(-11)).toBe(300);
    expect(snapshot.average.output).toBe(200);
  });

  it('shares one read between subscribers and answers a later one from the newest snapshot', async () => {
    const service = newService();
    const [first, second, third] = [vi.fn(), vi.fn(), vi.fn()];
    service.subscribe(first);
    service.subscribe(second);
    await settle();
    service.subscribe(third);

    expect(kinds()).toEqual(['seed']);
    for (const listener of [first, second, third]) expect(listener).toHaveBeenCalledTimes(1);
  });

  it('stops the timer and the reads when the last subscriber leaves', async () => {
    const service = newService();
    const stopFirst = service.subscribe(vi.fn());
    const stopSecond = service.subscribe(vi.fn());
    await settle();

    stopFirst();
    stopFirst();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(kinds()).toEqual(['seed', 'tail']);

    stopSecond();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(kinds()).toEqual(['seed', 'tail']);

    service.subscribe(vi.fn());
    await settle();
    expect(kinds()).toEqual(['seed', 'tail', 'seed']);
  });

  it('rebuilds the same series from the ledger after a restart', async () => {
    const before = vi.fn();
    newService().subscribe(before);
    await settle();
    write(1_000);
    await vi.advanceTimersByTimeAsync(MINUTE);

    const after = vi.fn();
    newService().subscribe(after);
    await settle();

    expect(kinds()).toEqual(['seed', 'tail', 'seed']);
    expect(after.mock.calls[0]![0]).toEqual(before.mock.calls.at(-1)![0]);
  });

  it.each([['forward', 10], ['back', -10]])('seeds again when the clock jumps %s by 10 minutes', async (_way, minutes) => {
    const listener = vi.fn();
    newService().subscribe(listener);
    await settle();
    wallJump = minutes * MINUTE;
    write(500, wall());

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(kinds()).toEqual(['seed', 'seed']);
    expect((listener.mock.calls.at(-1)![0] as TokenRateSnapshot).average.output).toBe(100);
  });

  it('seeds after a tail that asks for it', async () => {
    const listener = vi.fn();
    write(500, START - 2 * MINUTE);
    newService().subscribe(listener);
    await settle();
    reseedNextTail = true;

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(kinds()).toEqual(['seed', 'tail', 'seed']);
    expect(listener).toHaveBeenCalledTimes(2);
    // Counted once: the ring was cleared before the second seed.
    expect((listener.mock.calls[1]![0] as TokenRateSnapshot).average.output).toBe(100);
  });

  it('sends nothing after a failed read, warns once, and sends again after a good one', async () => {
    const listener = vi.fn();
    newService().subscribe(listener);
    await settle();
    failReads = true;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(kinds()).toEqual(['seed', 'tail', 'tail']);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);

    failReads = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('keeps serving the others when one listener throws', async () => {
    const service = newService();
    const listener = vi.fn();
    service.subscribe(() => { throw new Error('closed'); });
    service.subscribe(listener);
    await settle();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
