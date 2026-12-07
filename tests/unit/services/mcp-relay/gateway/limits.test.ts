import { describe, expect, it } from 'vitest';
import { createConcurrency, createGatewayLimits } from '../../../../../services/mcp-relay/src/gateway/limits.ts';
import type { Scheduler } from '../../../../../services/mcp-relay/src/tunnels.ts';

/** A clock the test moves by hand; the limits use only now(). */
function fakeScheduler(): Scheduler & { advance(ms: number): void } {
  let now = Date.UTC(2026, 11, 7, 12, 0, 0);
  return {
    setTimeout: () => undefined,
    clearTimeout: () => {},
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('gateway limits (PAN-6243 WI-6)', () => {
  it('refuses the 21st register hit in 10 minutes and allows a hit after the window', () => {
    const scheduler = fakeScheduler();
    const limits = createGatewayLimits({ scheduler });
    for (let i = 0; i < 20; i++) expect(limits.hit('register', '203.0.113.7')).toEqual({ allowed: true });
    scheduler.advance(60_000);
    const refused = limits.hit('register', '203.0.113.7');
    expect(refused.allowed).toBe(false);
    if (refused.allowed) return;
    expect(refused.retryAfterSeconds).toBe(540);
    // A refused hit does not count, and another IP has its own window.
    expect(limits.hit('register', '203.0.113.8')).toEqual({ allowed: true });
    scheduler.advance(540_000);
    expect(limits.hit('register', '203.0.113.7')).toEqual({ allowed: true });
  });

  it('keeps bucket counts independent', () => {
    const limits = createGatewayLimits({ scheduler: fakeScheduler() });
    for (let i = 0; i < 20; i++) limits.hit('register', 'ip');
    expect(limits.hit('register', 'ip').allowed).toBe(false);
    expect(limits.hit('token', 'ip')).toEqual({ allowed: true });
    expect(limits.hit('sign_in', 'ip')).toEqual({ allowed: true });
  });

  it('applies overrides', () => {
    const limits = createGatewayLimits({ scheduler: fakeScheduler(), overrides: { mcp: { limit: 2, windowMs: 1_000 } } });
    expect(limits.hit('mcp', 'h').allowed).toBe(true);
    expect(limits.hit('mcp', 'h').allowed).toBe(true);
    expect(limits.hit('mcp', 'h')).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });

  it('refuses a new key on a full bucket until a window expires', () => {
    const scheduler = fakeScheduler();
    const limits = createGatewayLimits({ scheduler, maxKeys: 3 });
    for (const ip of ['a', 'b', 'c']) expect(limits.hit('status', ip).allowed).toBe(true);
    expect(limits.hit('status', 'd')).toEqual({ allowed: false, retryAfterSeconds: 60 });
    expect(limits.hit('status', 'a').allowed).toBe(true);
    scheduler.advance(60_000);
    expect(limits.hit('status', 'd').allowed).toBe(true);
  });

  it('refuses the 17th concurrent acquire and allows one after a release', () => {
    const concurrency = createConcurrency(16);
    for (let i = 0; i < 16; i++) expect(concurrency.acquire('abcdefghijk2.mcp.overdeck.ai')).toBe(true);
    expect(concurrency.acquire('abcdefghijk2.mcp.overdeck.ai')).toBe(false);
    expect(concurrency.acquire('bbcdefghijk2.mcp.overdeck.ai')).toBe(true);
    concurrency.release('abcdefghijk2.mcp.overdeck.ai');
    expect(concurrency.acquire('abcdefghijk2.mcp.overdeck.ai')).toBe(true);
  });
});
