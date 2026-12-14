import { describe, expect, it } from 'vitest';
import {
  bookScopeKey,
  effectiveLimits,
  evaluateScope,
  hasLimits,
  holdReasonText,
  inFlightFor,
  parseBookBudget,
  parseProjectBudget,
  parseRunBudget,
  pausedMessage,
  periodStart,
  projectScopeKey,
  runScopeKey,
  type ScopeUsage,
} from '../factory-limits.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

function usage(overrides: Partial<ScopeUsage> = {}): ScopeUsage {
  return { settled: 0, inFlight: 0, estimate: 0, isRetry: false, retriesUsed: 0, now: NOW, ...overrides };
}

describe('limits contract', () => {
  describe('parseProjectBudget', () => {
    it('accepts a period with spend and retry limits', () => {
      expect(parseProjectBudget({ period: 'week', max_usd: 50 })).toEqual({ ok: true, limits: { period: 'week', max_usd: 50 } });
      expect(parseProjectBudget({ period: 'day', max_retries: 0 })).toEqual({ ok: true, limits: { period: 'day', max_retries: 0 } });
    });

    it('refuses max_minutes, unknown keys, a missing period and non-positive spend, naming the field', () => {
      expect(parseProjectBudget({ period: 'week', max_minutes: 30 })).toEqual({ ok: false, field: 'max_minutes' });
      expect(parseProjectBudget({ period: 'week', max_cost: 5 })).toEqual({ ok: false, field: 'max_cost' });
      expect(parseProjectBudget({ max_usd: 50 })).toEqual({ ok: false, field: 'period' });
      expect(parseProjectBudget({ period: 'year', max_usd: 50 })).toEqual({ ok: false, field: 'period' });
      expect(parseProjectBudget({ period: 'week', max_usd: 0 })).toEqual({ ok: false, field: 'max_usd' });
      expect(parseProjectBudget({ period: 'week', max_retries: 1.5 })).toEqual({ ok: false, field: 'max_retries' });
      expect(parseProjectBudget('week')).toEqual({ ok: false, field: 'budget' });
      expect(parseProjectBudget(null)).toEqual({ ok: false, field: 'budget' });
    });
  });

  describe('parseRunBudget and parseBookBudget', () => {
    it('accept the three metrics and an empty budget', () => {
      const all = { max_usd: 12.5, max_minutes: 30, max_retries: 0 };
      expect(parseRunBudget(all)).toEqual({ ok: true, limits: all });
      expect(parseBookBudget(all)).toEqual({ ok: true, limits: all });
      expect(parseRunBudget({})).toEqual({ ok: true, limits: {} });
    });

    it('refuse bad values and unknown keys', () => {
      expect(parseBookBudget({ max_usd: -1 })).toEqual({ ok: false, field: 'max_usd' });
      expect(parseBookBudget({ max_usd: Number.POSITIVE_INFINITY })).toEqual({ ok: false, field: 'max_usd' });
      expect(parseBookBudget({ max_minutes: 0 })).toEqual({ ok: false, field: 'max_minutes' });
      expect(parseBookBudget({ max_minutes: 2.5 })).toEqual({ ok: false, field: 'max_minutes' });
      expect(parseRunBudget({ max_retries: -1 })).toEqual({ ok: false, field: 'max_retries' });
      expect(parseRunBudget({ max_retries: '3' })).toEqual({ ok: false, field: 'max_retries' });
      expect(parseRunBudget({ period: 'day' })).toEqual({ ok: false, field: 'period' });
      expect(parseRunBudget([])).toEqual({ ok: false, field: 'budget' });
    });
  });

  it('hasLimits is true only when a metric is set', () => {
    expect(hasLimits({})).toBe(false);
    expect(hasLimits({ max_retries: 0 })).toBe(true);
  });

  describe('periodStart', () => {
    it('starts the ISO week on Monday 00:00 UTC', () => {
      expect(periodStart('week', Date.UTC(2026, 11, 13, 23, 59))).toBe(Date.UTC(2026, 11, 7));
      expect(periodStart('week', Date.UTC(2026, 11, 14, 0, 0))).toBe(Date.UTC(2026, 11, 14));
    });

    it('starts the day and the month in UTC', () => {
      expect(periodStart('day', Date.UTC(2026, 11, 14, 23, 59, 59))).toBe(Date.UTC(2026, 11, 14));
      expect(periodStart('month', Date.UTC(2026, 11, 31, 23, 59))).toBe(Date.UTC(2026, 11, 1));
      expect(periodStart('week', Date.UTC(2027, 0, 2))).toBe(Date.UTC(2026, 11, 28));
    });
  });

  it('builds scope keys', () => {
    expect(runScopeKey('pan-6517')).toBe('run:PAN-6517');
    expect(projectScopeKey('overdeck', 'week', Date.UTC(2026, 11, 13, 23, 59))).toBe('project:overdeck:2026-12-07');
    expect(bookScopeKey('overdeck', '2026-12-14-factory')).toBe('book:overdeck:2026-12-14-factory');
  });

  describe('effectiveLimits', () => {
    it('takes the smaller of stored and current, then adds grants', () => {
      expect(effectiveLimits({ max_usd: 10 }, { max_usd: 20 }, [{ metric: 'usd', amount: 5 }])).toEqual({ max_usd: 15 });
      expect(effectiveLimits({ max_usd: 10 }, { max_usd: 8 }, [{ metric: 'usd', amount: 5 }])).toEqual({ max_usd: 13 });
    });

    it('keeps a stored field that is absent now and uses a field that is new now', () => {
      expect(effectiveLimits({ max_minutes: 30 }, { max_retries: 2 }, [])).toEqual({ max_minutes: 30, max_retries: 2 });
      expect(effectiveLimits(undefined, { max_usd: 4 }, [])).toEqual({ max_usd: 4 });
    });

    it('adds only grants of the matching metric and never creates a limit', () => {
      const grants = [{ metric: 'retries' as const, amount: 2 }, { metric: 'retries' as const, amount: 1 }, { metric: 'unpriced' as const, amount: 1 }];
      expect(effectiveLimits({ max_retries: 1 }, {}, grants)).toEqual({ max_retries: 4 });
      expect(effectiveLimits(undefined, {}, [{ metric: 'usd', amount: 5 }])).toEqual({});
    });
  });

  it('inFlightFor never goes below zero', () => {
    expect(inFlightFor(2, 0.5)).toBe(1.5);
    expect(inFlightFor(2, 3)).toBe(0);
  });

  describe('evaluateScope', () => {
    const tenDollars = { ok: true as const, limits: { max_usd: 10 } };

    it('applies the strict spend rules', () => {
      expect(evaluateScope(tenDollars, usage({ settled: 8, estimate: 2 }))).toEqual([]);
      expect(evaluateScope(tenDollars, usage({ settled: 8, estimate: 3 })).map((f) => f.reason)).toEqual(['spend-exhausted']);
      expect(evaluateScope(tenDollars, usage({ settled: 10, estimate: 0 })).map((f) => f.reason)).toEqual(['spend-exhausted']);
      expect(evaluateScope(tenDollars, usage({ settled: 9.99, estimate: 0 }))).toEqual([]);
      expect(evaluateScope(tenDollars, usage({ settled: 8, inFlight: 2 }))[0]).toEqual({
        reason: 'spend-exhausted',
        detail: { metric: 'usd', settled: 8, inFlight: 2, limit: 10, estimate: 0 },
      });
    });

    it('tolerates floating-point dollar sums', () => {
      expect(evaluateScope({ ok: true, limits: { max_usd: 0.3 } }, usage({ settled: 0.1, inFlight: 0.2 - 1e-12 })).map((f) => f.reason)).toEqual(['spend-exhausted']);
      expect(evaluateScope({ ok: true, limits: { max_usd: 0.3 } }, usage({ settled: 0.1, estimate: 0.2 }))).toEqual([]);
    });

    it('counts retries only on a retry', () => {
      const oneRetry = { ok: true as const, limits: { max_retries: 1 } };
      expect(evaluateScope(oneRetry, usage({ isRetry: true, retriesUsed: 1 })).map((f) => f.reason)).toEqual(['retries-exhausted']);
      expect(evaluateScope(oneRetry, usage({ isRetry: false, retriesUsed: 1 }))).toEqual([]);
      expect(evaluateScope(oneRetry, usage({ isRetry: true, retriesUsed: 0 }))).toEqual([]);
      expect(evaluateScope({ ok: true, limits: { max_retries: 0 } }, usage({ isRetry: true })).map((f) => f.reason)).toEqual(['retries-exhausted']);
    });

    it('expires the time limit at the boundary and needs an anchor', () => {
      const thirty = { ok: true as const, limits: { max_minutes: 30 } };
      expect(evaluateScope(thirty, usage({ anchor: NOW - 30 * 60_000 + 1 }))).toEqual([]);
      expect(evaluateScope(thirty, usage({ anchor: NOW - 30 * 60_000 }))).toEqual([
        { reason: 'time-exhausted', detail: { metric: 'minutes', used: 30, limit: 30 } },
      ]);
      expect(evaluateScope(thirty, usage())).toEqual([]);
    });

    it('reports an unreadable budget and nothing else', () => {
      expect(evaluateScope({ ok: false, field: 'max_usd' }, usage({ settled: 100 }))).toEqual([
        { reason: 'limits-unreadable', detail: { field: 'max_usd' } },
      ]);
    });

    it('returns every failing metric', () => {
      const all = { ok: true as const, limits: { max_usd: 1, max_minutes: 1, max_retries: 0 } };
      expect(evaluateScope(all, usage({ settled: 2, isRetry: true, anchor: NOW - 60_000 })).map((f) => f.reason))
        .toEqual(['retries-exhausted', 'time-exhausted', 'spend-exhausted']);
    });
  });

  describe('holdReasonText and pausedMessage', () => {
    it('prints each reason with dollars to two decimals', () => {
      expect(holdReasonText('book', 'spend-exhausted', { settled: 8, inFlight: 2, limit: 10 })).toBe('spent $8.00 plus $2.00 in flight of $10.00');
      expect(holdReasonText('run', 'time-exhausted', { used: 31, limit: 30 })).toBe('31 of 30 minutes used');
      expect(holdReasonText('project', 'retries-exhausted', { used: 3, limit: 3 })).toBe('3 of 3 retries used');
      expect(holdReasonText('run', 'pricing-unknown', { model: 'mystery-1' })).toBe('model mystery-1 has no price, so spend cannot be counted');
      expect(holdReasonText('project', 'limits-unreadable', { field: 'period' })).toBe('the project budget is invalid: period');
    });

    it('names the issue, scope and resume command', () => {
      expect(pausedMessage('PAN-1', { holdId: 'h1', kind: 'run', scopeKey: 'run:PAN-1', reason: 'retries-exhausted', detail: { used: 1, limit: 1 } }))
        .toBe('PAN-1 is paused by its run budget (1 of 1 retries used). An operator resumes it from Needs you, or with: pan cost resume h1 --reason "<why>"');
    });
  });
});
