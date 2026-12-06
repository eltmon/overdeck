import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageWindow } from '@overdeck/contracts';
import {
  PLAN_USAGE_AUTH_PARK_MS,
  PLAN_USAGE_BACKOFF_MAX_MS,
  failAccount,
  httpError,
  nativeRecord,
  nextAttempt,
  setNoUsage,
  toAccount,
  type UnitState,
} from '../plan-usage-records.js';

const NOW = Date.parse('2026-12-05T10:00:00.000Z');

describe('nextAttempt', () => {
  it('backs off 30 s, 60 s, 120 s … capped at 15 min, and resets on success', () => {
    let state: Pick<UnitState, 'failures' | 'retryNotBefore'> = { failures: 0, retryNotBefore: 0 };
    const delays: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const next = nextAttempt(state, { ok: false, retryAfterSec: null }, NOW, 5);
      delays.push(next.nextDueAt - NOW);
      state = next;
    }
    expect(delays).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000]);
    expect(delays.at(-1)).toBe(PLAN_USAGE_BACKOFF_MAX_MS);

    const ok = nextAttempt(state, { ok: true }, NOW, 5);
    expect(ok.failures).toBe(0);
    expect(ok.nextDueAt).toBe(NOW + 5 * 60_000);
  });

  it('lets a 120 s Retry-After win over a 30 s backoff', () => {
    const next = nextAttempt({ failures: 0, retryNotBefore: 0 }, { ok: false, retryAfterSec: 120 }, NOW, 5);
    expect(next.failures).toBe(1);
    expect(next.nextDueAt).toBe(NOW + 120_000);
    expect(next.retryNotBefore).toBe(NOW + 120_000);
  });

  it('parks a unit after three consecutive 401/403 answers, and a success clears the count', () => {
    let state = { failures: 0, retryNotBefore: 0, authRejections: 0 };
    const rejected = { ok: false as const, retryAfterSec: null, authRejected: true };
    state = nextAttempt(state, rejected, NOW, 5);
    state = nextAttempt(state, rejected, NOW, 5);
    expect(state.authRejections).toBe(2);
    const parked = nextAttempt(state, rejected, NOW, 5);
    expect(parked.nextDueAt).toBe(NOW + PLAN_USAGE_AUTH_PARK_MS);
    expect(nextAttempt(parked, { ok: false, retryAfterSec: null }, NOW, 5).authRejections).toBe(0);
    expect(nextAttempt(parked, { ok: true }, NOW, 5).authRejections).toBe(0);
  });

  it('keeps the Retry-After deadline on success', () => {
    const next = nextAttempt({ failures: 2, retryNotBefore: NOW + 5_000 }, { ok: true }, NOW, 15);
    expect(next.retryNotBefore).toBe(NOW + 5_000);
  });
});

describe('toAccount keep-good expiry', () => {
  const window: PlanUsageWindow = {
    id: 'session',
    kind: 'session',
    label: '5-hour',
    shortLabel: '5h',
    usedPercent: 40,
    resetsAt: '2026-12-07T00:00:00.000Z',
    windowMinutes: 300,
    modelScope: null,
    limitReached: false,
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function goodRecord() {
    const record = nativeRecord('kimi', 'Kimi Code sign-in');
    record.status = 'ok';
    record.good = { windows: [window], credits: null, breakdown: [], at: Date.now() };
    return record;
  }

  it('keeps the last good reading 30 min after a failure, then drops it', () => {
    const record = goodRecord();
    failAccount(record, 'request failed');

    vi.advanceTimersByTime(30 * 60_000);
    const kept = toAccount(record, Date.now());
    expect(kept.stale).toBe(true);
    expect(kept.windows).toHaveLength(1);

    vi.advanceTimersByTime(1);
    const dropped = toAccount(record, Date.now());
    expect(dropped.stale).toBe(false);
    expect(dropped.windows).toEqual([]);
  });

  it('keeps the last good reading 24 h after a 429', () => {
    const record = goodRecord();
    failAccount(record, httpError({ providerName: 'Moonshot', signInApp: 'Kimi Code' }, 429), 429);
    expect(record.error).toBe('Rate limited by Moonshot');

    vi.advanceTimersByTime(23 * 60 * 60_000);
    // The window resets later than this, so only the keep-good rule decides.
    const at23h = toAccount(record, Date.now());
    expect(at23h.stale).toBe(true);
    expect(at23h.windows).toHaveLength(1);

    vi.advanceTimersByTime(2 * 60 * 60_000);
    expect(toAccount(record, Date.now()).windows).toEqual([]);
  });
});

// PAN-6058 (review): a missing login needs a sign-in; usage access turned off does not.
describe('needsSignIn', () => {
  it('is set for a missing login and a 401, not for access turned off or a 429', () => {
    const missing = nativeRecord('codex', 'Codex sign-in');
    setNoUsage(missing, 'not_configured', null);
    expect(missing.needsSignIn).toBe(true);
    const off = nativeRecord('kimi', 'Kimi Code');
    setNoUsage(off, 'not_configured', 'Usage access is off');
    expect(off.needsSignIn).toBe(false);
    const expired = nativeRecord('claude', 'Claude Code sign-in');
    failAccount(expired, 'Sign-in expired', 401);
    expect(expired.needsSignIn).toBe(true);
    failAccount(expired, 'Rate limited', 429);
    expect(expired.needsSignIn).toBe(false);
  });
});
