/** PAN-7164: the ratchet that keeps new unbounded body reads out. */
import { describe, expect, it } from 'vitest';

import { countUnlimitedFetches } from '../../../scripts/lint-fetch-limit.mjs';

describe('countUnlimitedFetches', () => {
  it('counts a fetch that has only an abort signal, whatever the fetch is called', () => {
    expect(countUnlimitedFetches('const r = await fetch(u, { signal: AbortSignal.timeout(9) }); return r.json();')).toBe(1);
    expect(countUnlimitedFetches('const r = await this.deps.fetchImpl(u, { method: "GET", signal }); await r.text();')).toBe(1);
  });

  it('accepts a fetch inside a limit helper, one with no signal, and one whose body nobody reads', () => {
    expect(countUnlimitedFetches('withRequestLimit("x", 9, async (signal) => (await fetch(u, { signal })).json());')).toBe(0);
    expect(countUnlimitedFetches('const signal = 1; (await fetch(u, { method: "GET" })).json();')).toBe(0);
    expect(countUnlimitedFetches('return (await fetch(u, { signal })).ok;')).toBe(0);
  });

  it('still counts a fetch beside a limit helper', () => {
    expect(countUnlimitedFetches('withRequestLimit("x", 9, run); (await fetch(u, { signal })).json();')).toBe(1);
  });
});
