/**
 * PAN-5701: each caller gets at most TURN_MINTS_PER_WINDOW TURN credentials per window.
 */
import { describe, expect, it } from 'vitest';
import { TURN_MINT_WINDOW_MS, TURN_MINTS_PER_WINDOW, TurnMintLimiter } from '../../../../services/connect/src/turn-mint-limit.ts';

describe('TurnMintLimiter (connect)', () => {
  it('allows the cap per caller, then refuses until the window passes', () => {
    const limiter = new TurnMintLimiter<string>();
    const t0 = 1_000_000;
    for (let i = 0; i < TURN_MINTS_PER_WINDOW; i++) expect(limiter.allow('a', t0 + i)).toBe(true);
    expect(limiter.allow('a', t0 + 100)).toBe(false);
    expect(limiter.allow('b', t0 + 100)).toBe(true);
    expect(limiter.allow('a', t0 + TURN_MINT_WINDOW_MS + 10)).toBe(true);
  });

  it('forgets a caller', () => {
    const limiter = new TurnMintLimiter<string>(1, 60_000);
    expect(limiter.allow('a', 0)).toBe(true);
    expect(limiter.allow('a', 1)).toBe(false);
    limiter.forget('a');
    expect(limiter.allow('a', 2)).toBe(true);
  });
});
