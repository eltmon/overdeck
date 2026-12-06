/** PAN-5495 W-5 (D-6): the CA choice rule and the counters after a failure. */
import { describe, expect, it } from 'vitest';

import {
  chooseAuthority,
  countersAfterFailure,
  FALLBACK_SWITCH_DELAY_MS,
  NO_CA_COUNTERS,
  type CaCounters,
} from '../../../../../src/lib/mcp/relay/ca-choice.js';

const c = (primaryFailures: number, primaryRateLimited: boolean): CaCounters => ({ primaryFailures, primaryRateLimited });

describe('chooseAuthority', () => {
  it('always answers primary while the fallback is disabled', () => {
    for (const counters of [c(0, false), c(3, false), c(1, true), c(9, true)]) {
      expect(chooseAuthority(counters, false)).toBe('primary');
    }
  });

  it.each([
    [c(0, false), 'primary'],
    [c(2, false), 'primary'],
    [c(3, false), 'fallback'],
    [c(1, true), 'fallback'],
  ] as const)('with the fallback enabled, %o → %s', (counters, expected) => {
    expect(chooseAuthority(counters, true)).toBe(expected);
  });

  it('starts from no counters and switches after 60 s', () => {
    expect(NO_CA_COUNTERS).toEqual(c(0, false));
    expect(FALLBACK_SWITCH_DELAY_MS).toBe(60_000);
  });
});

describe('countersAfterFailure', () => {
  it('counts a primary failure and remembers a rate limit', () => {
    expect(countersAfterFailure(c(2, false), 'primary', 'order_failed')).toEqual(c(3, false));
    expect(countersAfterFailure(c(0, false), 'primary', 'rate_limited')).toEqual(c(1, true));
    expect(countersAfterFailure(c(1, true), 'primary', 'order_timeout')).toEqual(c(2, true));
  });

  it('resets after a fallback fallback_unavailable, so the next order goes to the primary', () => {
    expect(countersAfterFailure(c(3, true), 'fallback', 'fallback_unavailable')).toEqual(c(0, false));
  });

  it('keeps the counters after any other fallback failure', () => {
    expect(countersAfterFailure(c(3, false), 'fallback', 'order_failed')).toEqual(c(3, false));
    expect(countersAfterFailure(c(1, true), 'fallback', 'rate_limited')).toEqual(c(1, true));
  });
});
