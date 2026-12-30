import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageWindow } from '@overdeck/contracts';
import {
  PLAN_USAGE_AUTH_PARK_MS,
  PLAN_USAGE_BACKOFF_MAX_MS,
  failAccount,
  httpError,
  mergeLive,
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

// PAN-6606 WI-2: a 429 holds retryNotBefore for the full backoff; other failures keep only
// Retry-After, so markPlanUsageDue still reads at once after a saved key or source change.
describe('nextAttempt throttled (429) retry floor', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('holds a throttled unit for the full backoff when Retry-After is absent or shorter', () => {
    let state: Pick<UnitState, 'failures' | 'retryNotBefore'> = { failures: 0, retryNotBefore: 0 };
    const retryAfterSecs: Array<number | null> = [null, 10, null, 10, null, null, null];
    const expectedSeconds = [30, 60, 120, 240, 480, 900, 900];
    for (let i = 0; i < expectedSeconds.length; i += 1) {
      const attemptAt = Date.now();
      const next = nextAttempt(state, { ok: false, retryAfterSec: retryAfterSecs[i], throttled: true }, attemptAt, 5);
      expect(next.nextDueAt - attemptAt).toBe(expectedSeconds[i] * 1000);
      expect(next.retryNotBefore - attemptAt).toBe(expectedSeconds[i] * 1000);
      state = next;
      vi.advanceTimersByTime(expectedSeconds[i] * 1000);
    }
  });

  it('honors Retry-After beyond the exponential cap', () => {
    const attemptAt = Date.now();
    const next = nextAttempt({ failures: 0, retryNotBefore: 0 }, { ok: false, retryAfterSec: 1800, throttled: true }, attemptAt, 5);
    expect(next.nextDueAt - attemptAt).toBe(1_800_000);
    expect(next.retryNotBefore - attemptAt).toBe(1_800_000);
  });

  it('keeps only Retry-After as the hard deadline for other failures', () => {
    const attemptAt = Date.now();
    const next = nextAttempt({ failures: 0, retryNotBefore: 0 }, { ok: false, retryAfterSec: null }, attemptAt, 5);
    expect(next.retryNotBefore).toBe(attemptAt);
    expect(next.nextDueAt).toBe(attemptAt + 30_000);
  });

  it('never turns authentication parking into a hard floor', () => {
    let state = { failures: 0, retryNotBefore: 0, authRejections: 0 };
    const attemptAt = Date.now();
    state = nextAttempt(state, { ok: false, retryAfterSec: null, authRejected: true }, attemptAt, 5);
    state = nextAttempt(state, { ok: false, retryAfterSec: null, authRejected: true }, attemptAt, 5);
    const parked = nextAttempt(state, { ok: false, retryAfterSec: null, authRejected: true, throttled: true }, attemptAt, 5);
    expect(parked.nextDueAt).toBe(attemptAt + PLAN_USAGE_AUTH_PARK_MS);
    expect(parked.retryNotBefore - attemptAt).toBeLessThanOrEqual(900_000);
  });

  it('resets failure count on success without shortening an existing throttled deadline', () => {
    const attemptAt = Date.now();
    const throttled = nextAttempt({ failures: 0, retryNotBefore: 0 }, { ok: false, retryAfterSec: null, throttled: true }, attemptAt, 5);
    const ok = nextAttempt(throttled, { ok: true }, attemptAt, 5);
    expect(ok.failures).toBe(0);
    expect(ok.retryNotBefore).toBe(throttled.retryNotBefore);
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

// PAN-8081: an idle session redraws the percentages of its last response.
describe('mergeLive', () => {
  const RESET = '2026-12-07T18:59:59.786Z';
  const HOUR = 60 * 60_000;

  function usageWindow(id: 'session' | 'weekly', usedPercent: number, resetsAt: string | null = RESET): PlanUsageWindow {
    return {
      id,
      kind: id,
      label: id,
      shortLabel: id,
      usedPercent,
      resetsAt,
      windowMinutes: id === 'session' ? 300 : 10_080,
      modelScope: null,
      limitReached: false,
    };
  }

  const shifted = (ms: number) => new Date(Date.parse(RESET) + ms).toISOString();

  function stored(...windows: PlanUsageWindow[]) {
    const record = nativeRecord('claude', 'Claude Code sign-in');
    mergeLive(record, windows, null, 'oauth', NOW);
    return record;
  }

  const used = (record: ReturnType<typeof stored>) =>
    record.good!.windows.map((window) => [window.id, window.usedPercent]);

  it('ignores a lower value with the same reset, also when the reset times differ by a second', () => {
    for (const offset of [0, 214, -786, 60_000, -60_000]) {
      const record = stored(usageWindow('weekly', 87));
      mergeLive(record, [usageWindow('weekly', 69, shifted(offset))], null, 'statusline', NOW + 1000);
      expect(used(record)).toEqual([['weekly', 87]]);
      expect([record.source, record.checkedAt, record.good!.at]).toEqual(['oauth', NOW, NOW]);
    }
  });

  it('takes a later reset with a lower value and ignores an earlier reset', () => {
    const later = stored(usageWindow('weekly', 87));
    mergeLive(later, [usageWindow('weekly', 3, shifted(60_001))], null, 'statusline', NOW + 1000);
    expect(used(later)).toEqual([['weekly', 3]]);

    for (const value of [3, 87, 99]) {
      const earlier = stored(usageWindow('weekly', 87));
      mergeLive(earlier, [usageWindow('weekly', value, shifted(-60_001))], null, 'statusline', NOW + 1000);
      expect(earlier.good!.windows).toEqual([usageWindow('weekly', 87)]);
      expect(earlier.checkedAt).toBe(NOW);
    }
  });

  it('takes a live value when a reset time is missing or unreadable on either side', () => {
    for (const [before, after] of [[null, RESET], [RESET, null], ['soon', RESET], [RESET, 'soon']]) {
      const record = stored(usageWindow('weekly', 87, before));
      mergeLive(record, [usageWindow('weekly', 69, after)], null, 'statusline', NOW + 1000);
      expect(used(record)).toEqual([['weekly', 69]]);
    }
  });

  it('takes a lower value from a direct reading', () => {
    const record = stored(usageWindow('weekly', 87));
    mergeLive(record, [usageWindow('weekly', 0)], null, 'app-server', NOW + 1000, true);
    expect(used(record)).toEqual([['weekly', 0]]);
    expect(record.checkedAt).toBe(NOW + 1000);
  });

  it('keeps a stale weekly window and takes the higher 5-hour window of the same reading', () => {
    const record = stored(usageWindow('session', 40, shifted(-HOUR)), usageWindow('weekly', 87));
    mergeLive(record, [usageWindow('session', 55, shifted(-HOUR)), usageWindow('weekly', 69)], null, 'statusline', NOW + 1000);
    expect(used(record)).toEqual([['session', 55], ['weekly', 87]]);
    expect([record.source, record.checkedAt]).toEqual(['statusline', NOW + 1000]);
  });

  it('keeps a stale 5-hour window and takes the higher weekly window of the same reading', () => {
    const record = stored(usageWindow('session', 40, shifted(-HOUR)), usageWindow('weekly', 87));
    mergeLive(record, [usageWindow('session', 12, shifted(-HOUR)), usageWindow('weekly', 90)], null, 'statusline', NOW + 1000);
    expect(used(record)).toEqual([['session', 40], ['weekly', 90]]);
    expect([record.source, record.checkedAt]).toEqual(['statusline', NOW + 1000]);
  });
});
