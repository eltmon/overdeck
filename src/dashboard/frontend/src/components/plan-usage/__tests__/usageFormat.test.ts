import { describe, expect, it } from 'vitest';

import {
  accountGroup,
  balanceText,
  evenPaceLeft,
  formatBalance,
  formatClock,
  formatDuration,
  headline,
  health,
  initials,
  overageSuffix,
  pace,
  paceTick,
  redactEmail,
  shownPercent,
  sortProvidersByTightest,
} from '../usageFormat';
import { NOW, account, provider, win } from './fixtures';

// PAN-6054 WI-12: plan-usage formatting.

describe('usageFormat', () => {
  it('rounds used before deriving remaining', () => {
    expect(shownPercent(19.9, 'used')).toBe(20);
    expect(shownPercent(19.9, 'left')).toBe(80);
    expect(shownPercent(0.4, 'left')).toBe(100);
  });

  it('classifies pace with ±5 boundaries', () => {
    // 5-hour window resetting in 210 min → 30 % elapsed.
    expect(pace(win({ id: 'session', usedPercent: 70 }, 210), NOW)?.word).toBe('Ahead of pace');
    expect(pace(win({ id: 'session', usedPercent: 35 }, 210), NOW)?.key).toBe('on');
    expect(pace(win({ id: 'session', usedPercent: 25 }, 210), NOW)?.key).toBe('on');
    expect(pace(win({ id: 'session', usedPercent: 24 }, 210), NOW)?.key).toBe('under');
    expect(pace(win({ id: 'session', usedPercent: 36 }, 210), NOW)?.key).toBe('ahead');
    expect(paceTick(win({ id: 'session', usedPercent: 10 }, 210), 'used', NOW)).toBeCloseTo(30);
    expect(paceTick(win({ id: 'session', usedPercent: 10 }, 210), 'left', NOW)).toBeCloseTo(70);
    expect(evenPaceLeft(win({ id: 'session', usedPercent: 10 }, 210), NOW)).toBe(70);
    expect(pace(win({ id: 'session', usedPercent: 10, resetsAt: null }), NOW)).toBeNull();
  });

  it('applies the health thresholds', () => {
    expect(health(79.9, false)).toBe('ok');
    expect(health(80, false)).toBe('warn');
    expect(health(90, false)).toBe('crit');
    expect(health(99.5, false)).toBe('exhausted');
    expect(health(40, true)).toBe('exhausted');
  });

  it('formats durations and clock times', () => {
    expect(formatDuration(0.5)).toBe('now');
    expect(formatDuration(5)).toBe('5m');
    expect(formatDuration(234)).toBe('3h 54m');
    expect(formatDuration(2 * 1440 + 4 * 60 + 30)).toBe('2d 4h');
    expect(formatDuration(null)).toBe('');
    const later = new Date(NOW);
    later.setHours(16, 12, 0, 0);
    expect(formatClock(later.toISOString(), later.getTime() - 60_000)).toBe('4:12 PM');
    const nextDay = new Date(later.getTime() + 2 * 86_400_000);
    expect(formatClock(nextDay.toISOString(), later.getTime())).toMatch(/^[A-Z][a-z]{2} 4:12 PM$/);
  });

  it('picks the headline across scoped windows and sorts providers tightest first', () => {
    const claude = account({ key: 'claude:native', windows: [win({ id: 'weekly', usedPercent: 20 }), win({ id: 'scoped:fable', usedPercent: 92 })] });
    expect(headline(claude)?.id).toBe('scoped:fable');
    const sorted = sortProvidersByTightest([
      provider('claude', [claude]),
      provider('codex', [account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 61 })] })]),
    ]);
    // Scoped windows do not count toward tightness: Codex 61 beats Claude's weekly 20.
    expect(sorted.map((p) => p.id)).toEqual(['codex', 'claude']);
    const withError = sortProvidersByTightest([
      provider('claude', [account({ key: 'claude:native', status: 'error', windows: [win({ id: 'session', usedPercent: 99 })] })]),
      provider('codex', [account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 5 })] })]),
    ]);
    expect(withError.map((p) => p.id)).toEqual(['codex', 'claude']);
  });

  it('shows what pays for more use at the limit', () => {
    const full = [win({ id: 'session', usedPercent: 100, limitReached: true })];
    const credits = { title: 'Credits', enabled: true, currency: null, used: null, limit: null, balance: 1200, unlimited: false, percent: null };
    expect(overageSuffix(account({ key: 'codex:native', windows: full, credits }))).toBe(' · 1,200 credits');
    expect(overageSuffix(account({ key: 'codex:native', windows: full, credits: { ...credits, currency: 'USD', balance: 12.34 } }))).toBe(' · $12.34 bal');
    expect(overageSuffix(account({ key: 'codex:native', windows: full, credits: { ...credits, unlimited: true } }))).toBe(' · Unlimited');
    expect(overageSuffix(account({ key: 'codex:native', windows: [win({ id: 'session', usedPercent: 50 })], credits }))).toBe('');
    expect(overageSuffix(account({ key: 'codex:native', windows: full, credits: { ...credits, enabled: false } }))).toBe('');
  });

  it('redacts emails and builds initials', () => {
    expect(redactEmail('dana@overdeck.local')).toBe('d•••@overdeck.local');
    expect(redactEmail(null)).toBe('');
    expect(initials('Claude Code sign-in')).toBe('CC');
    expect(initials('work')).toBe('W');
  });
});

describe('accountGroup (PAN-6058 D-8)', () => {
  it('places each account by its status and needsSignIn', () => {
    expect(accountGroup(account({ key: 'codex:native', windows: [win({ id: 'weekly', usedPercent: 3 })] }))).toBe('main');
    expect(accountGroup(account({ key: 'codex:native', status: 'not_configured' }))).toBe('signed-out');
    expect(accountGroup(account({ key: 'kimi:native', status: 'not_configured', error: 'Usage access is off' }))).toBe('unavailable');
    expect(accountGroup(account({ key: 'codex:pool:a', status: 'error', needsSignIn: true, windows: [win({ id: 'weekly', usedPercent: 3 })] }))).toBe('signed-out');
    expect(accountGroup(account({ key: 'codex:pool:a', status: 'unavailable' }))).toBe('unavailable');
    expect(accountGroup(account({ key: 'codex:pool:a', status: 'error' }))).toBe('unavailable');
    expect(accountGroup(account({ key: 'codex:pool:a', status: 'error', stale: true, windows: [win({ id: 'weekly', usedPercent: 3 })] }))).toBe('main');
    expect(accountGroup(account({ key: 'codex:pool:a', status: 'fetching', checkedAt: null }))).toBe('not-checked');
  });
});

describe('S2 formatting (PAN-6055)', () => {
  it('headline prefers the provider-marked window over the most used', () => {
    const preferred = win({ id: 'pool:cursor-models', kind: 'pool', usedPercent: 20, preferred: true });
    const busier = win({ id: 'monthly', usedPercent: 90 });
    expect(headline(account({ key: 'cursor:key', windows: [busier, preferred] }))!.id).toBe('pool:cursor-models');
    expect(headline(account({ key: 'cursor:key', windows: [busier, win({ id: 'weekly', usedPercent: 10 })] }))!.id).toBe('monthly');
  });

  it('formats balances with narrow symbols, joined by a dot', () => {
    expect(formatBalance(110, 'CNY')).toBe('¥110.00');
    expect(formatBalance(4.2, 'usd')).toBe('$4.20');
    const balances = [
      { currency: 'CNY', total: 110, granted: 10, toppedUp: 100 },
      { currency: 'USD', total: 4.2, granted: null, toppedUp: null },
    ];
    expect(balanceText(account({ key: 'deepseek:key', balances }))).toBe('¥110.00 · $4.20');
    expect(balanceText(account({ key: 'kimi:native' }))).toBe('');
  });
});

