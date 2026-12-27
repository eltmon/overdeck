/** PAN-7656: one question for the numbers of all repositories. */
import { describe, expect, it, vi } from 'vitest';

import { askIssueCounts, countedSince, countsFit } from '../github-issue-counts.js';

const NOW = Date.UTC(2026, 11, 27, 20, 25);
const answerOf = (open: number, closed: number, updatedAt: string | null) => ({ open: { totalCount: open }, closed: { totalCount: closed }, newest: { nodes: updatedAt ? [{ updatedAt }] : [] } });

describe('askIssueCounts', () => {
  it('asks for all repositories in one question, and leaves out those that GitHub did not answer for', async () => {
    const ask = vi.fn(async () => ({ data: { r0: answerOf(807, 566, '2026-12-27T20:24:52Z'), r1: null, r2: { ...answerOf(1, 0, null), closed: null }, r3: answerOf(0, 0, null) }, errors: [{ message: 'gone' }] }));
    const counts = await askIssueCounts(['o/a', 'o/b', 'o/c', 'o/d'], '2026-12-14T00:00:00.000Z', ask as never);
    expect(counts).toEqual(new Map([['o/a', { open: 807, closed: 566, newest: '2026-12-27T20:24:52Z' }], ['o/d', { open: 0, closed: 0, newest: null }]]));
    expect(ask).toHaveBeenCalledTimes(1);
    const [query, variables, options] = ask.mock.calls[0] as unknown as [string, unknown, unknown];
    expect(query).toContain('r3: repository(owner: "o", name: "d")');
    expect(variables).toEqual({ since: '2026-12-14T00:00:00.000Z' });
    expect(options).toEqual({ caller: 'issue-poller' });
  });

  it('asks nothing for no repository, and in parts for very many', async () => {
    const ask = vi.fn(async () => ({ data: {}, errors: [] }));
    await askIssueCounts([], '', ask as never);
    expect(ask).not.toHaveBeenCalled();
    await askIssueCounts(Array.from({ length: 51 }, (_, index) => `o/r${index}`), '', ask as never);
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

describe('what is counted', () => {
  const row = (number: number, updatedAt: string) => ({ identifier: `R-${number}`, updatedAt });

  it('closed ones from the first day that is wholly inside the window', () => {
    // Events cut the window at 20:25 on December 13.
    expect(countedSince(14, NOW)).toBe('2026-12-14T00:00:00.000Z');
    expect(countedSince(1, NOW)).toBe('2026-12-27T00:00:00.000Z');
    expect(countedSince(0, NOW)).toBe('2026-12-27T00:00:00.000Z');
    const known = { open: [row(1, '2026-01-01T00:00:00Z')], closed: [row(2, '2026-12-13T23:59:59Z'), row(3, '2026-12-14T00:00:00Z')] };
    const fits = (open: number, closed: number) => countsFit(known, { open, closed, newest: null }, countedSince(14, NOW));
    expect([fits(1, 1), fits(1, 2), fits(0, 1), fits(2, 0)]).toEqual([true, false, false, false]);
  });
});
