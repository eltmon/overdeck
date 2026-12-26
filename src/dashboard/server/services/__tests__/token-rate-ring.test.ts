import { describe, expect, it } from 'vitest';

import type { TokenRateRow } from '../../../../lib/overdeck/token-rate-rows.js';
import { TokenRateRing } from '../token-rate-ring.js';

const MINUTE = 60_000;
/** 25 s into a minute, so that a window that is off by one shows. */
const NOW = Date.parse('2026-12-24T12:00:25.000Z');

let nextId = 1;

/** A row `minutesAgo` minutes before the running minute (0 = the running minute itself). */
function row(minutesAgo: number, output: number, extra: Partial<TokenRateRow> = {}): TokenRateRow {
  return {
    id: nextId++, ts: NOW - minutesAgo * MINUTE, agentId: 'conv-a', sessionType: 'conversation', provider: 'anthropic',
    input: 0, output, cacheRead: 0, cacheWrite: 0, cost: 0, ...extra,
  };
}

function ringOf(rows: TokenRateRow[]): TokenRateRing {
  const ring = new TokenRateRing();
  ring.add(rows, NOW);
  return ring;
}

describe('TokenRateRing (PAN-7208)', () => {
  it('averages the five full minutes and leaves out the running one', () => {
    const ring = ringOf([
      row(0, 99_999, { input: 99_999, cacheRead: 99_999, cacheWrite: 99_999 }),
      ...[1, 2, 3, 4, 5].map((ago) => row(ago, ago * 100, { input: 10, cacheRead: 1_000, cacheWrite: 50 })),
      row(1, 0),
      row(6, 88_888),
    ]);

    const snapshot = ring.snapshot(NOW);

    expect(snapshot.lastMinute).toBe('2026-12-24T11:59:00.000Z');
    expect(snapshot.average).toEqual({ output: 300, input: 10, cacheRead: 1_000, cacheWrite: 50, requests: 1.2 });
    expect(snapshot.outputByMinute).toHaveLength(30);
    expect(snapshot.outputByMinute.slice(-6)).toEqual([88_888, 500, 400, 300, 200, 100]);
  });

  it('moves the window when the minute changes', () => {
    const ring = ringOf([row(0, 500), row(5, 1_000)]);

    expect(ring.snapshot(NOW).average.output).toBe(200);
    const next = ring.snapshot(NOW + MINUTE);
    expect(next.average.output).toBe(100);
    expect(next.outputByMinute.at(-1)).toBe(500);
  });

  it('counts a late row in its own past minute', () => {
    const ring = ringOf([row(1, 100)]);
    ring.add([row(20, 700)], NOW);

    const { outputByMinute, average } = ring.snapshot(NOW);
    expect(outputByMinute[30 - 20]).toBe(700);
    expect(outputByMinute.at(-1)).toBe(100);
    expect(average.output).toBe(20);
  });

  it('ignores a row older than 60 minutes, and sums the cost of the last 60', () => {
    const ring = ringOf([row(0, 1, { cost: 9 }), row(1, 100, { cost: 0.25 }), row(60, 100, { cost: 0.5 })]);
    const before = ring.snapshot(NOW);
    expect(before.costUsdLastHour).toBeCloseTo(0.75);

    ring.add([row(61, 700, { cost: 5 })], NOW);

    expect(ring.snapshot(NOW)).toEqual(before);
  });

  it('shows a row from the future only once its minute is full', () => {
    const ring = ringOf([row(-2, 500)]);

    expect(ring.snapshot(NOW).average.output).toBe(0);
    expect(ring.snapshot(NOW + 2 * MINUTE).average.output).toBe(0);
    expect(ring.snapshot(NOW + 3 * MINUTE).average.output).toBe(100);
  });

  it('gives zeros and empty lists with no rows, and again after clear()', () => {
    const empty = {
      lastMinute: '2026-12-24T11:59:00.000Z',
      outputByMinute: Array.from({ length: 30 }, () => 0),
      average: { output: 0, input: 0, cacheWrite: 0, cacheRead: 0, requests: 0 },
      sessions: [],
      providers: [],
      costUsdLastHour: 0,
    };
    expect(new TokenRateRing().snapshot(NOW)).toEqual(empty);

    const ring = ringOf([row(1, 100, { cost: 1 })]);
    ring.clear();
    expect(ring.snapshot(NOW)).toEqual(empty);
  });

  it('counts background work in the total but not as a session', () => {
    const { average, sessions } = ringOf([
      row(1, 1_000, { agentId: 'conv-a' }),
      row(1, 500, { agentId: 'background:title', sessionType: 'background' }),
      row(1, 500, { agentId: 'memory', sessionType: 'memory-extraction' }),
      row(1, 500, { agentId: 'unattributed' }),
      row(1, 500, { agentId: null }),
    ]).snapshot(NOW);

    expect(average.output).toBe(600);
    expect(sessions).toEqual([{ sessionId: 'conv-a', output: 200 }]);
  });

  it('lists sessions highest first and leaves out one that rounds to zero', () => {
    const { sessions } = ringOf([
      row(1, 2, { agentId: 'conv-tiny' }),
      row(1, 100, { agentId: 'conv-low' }),
      row(2, 400, { agentId: 'conv-high' }),
      row(3, 400, { agentId: 'conv-high' }),
    ]).snapshot(NOW);

    expect(sessions).toEqual([{ sessionId: 'conv-high', output: 160 }, { sessionId: 'conv-low', output: 20 }]);
  });

  it('merges claude-cli into anthropic and names a missing provider custom', () => {
    const { providers } = ringOf([
      row(1, 100, { provider: 'claude-cli' }),
      row(2, 200, { provider: 'anthropic' }),
      row(1, 50, { provider: null }),
    ]).snapshot(NOW);

    expect(providers).toEqual([{ provider: 'anthropic', output: 60 }, { provider: 'custom', output: 10 }]);
  });
});
