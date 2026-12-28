/** PAN-7747: a chain of names reaches across a timer, and a chain of general names names nobody. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { callSite, namesAsker, withCallersOf } from '../call-site.js';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('withCallersOf', () => {
  it('names who set a timer, and not who came later', async () => {
    const seen: Array<string | undefined> = [];
    let waiting = false;
    function askTogether(): void {
      if (waiting) return;
      waiting = true;
      setTimeout(withCallersOf(() => { seen.push(callSite()); }), 100);
    }
    function boardOfTheTrain(): void { askTogether(); }
    function somebodyLater(): void { askTogether(); }
    boardOfTheTrain();
    somebodyLater();
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.split('<').slice(0, 2)).toEqual(['askTogether', 'boardOfTheTrain']);
  });

  it('gives arguments and answer through', () => {
    expect(withCallersOf((a: number, b: number) => a + b)(2, 3)).toBe(5);
  });
});

describe('namesAsker', () => {
  it.each([
    ['askGitHub', false], ['ask<read', false], ['networkCall<askGitHub', false], ['listRows<read', false], ['', false], [undefined, false],
    ['askGitHub<listUnresolvedThreadCounts', true], ['readIssueMrUrl', true],
  ])('%s: %s', (chain, says) => { expect(namesAsker(chain)).toBe(says); });
});
