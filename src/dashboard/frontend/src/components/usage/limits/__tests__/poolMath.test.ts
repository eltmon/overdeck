import { describe, expect, it } from 'vitest';

import { NOW, account, win } from '../../../plan-usage/__tests__/fixtures';
import { poolWindow, poolWindows } from '../poolMath';

describe('poolWindow', () => {
  it('weights a Max 20x account against a Pro account', () => {
    const accounts = [
      account({ key: 'claude:native', plan: 'Max 20x', windows: [win({ id: 'session', usedPercent: 10 }, 120)] }),
      account({ key: 'claude:pool:alt', plan: 'Pro', windows: [win({ id: 'session', usedPercent: 90 }, 60)] }),
    ];
    const pool = poolWindow('claude', accounts, 'session', NOW)!;
    expect(pool.usedPercent).toBe(Math.round(((20 * 10 + 1 * 90) / 21) * 10) / 10);
    expect(pool.segments.map((segment) => segment.share)).toEqual([20 / 21, 1 / 21]);
    expect(pool.segments.map((segment) => segment.refillsSoonest)).toEqual([false, true]);
    expect(pool.refillPercent).toBe(Math.round((90 / 21) * 10) / 10);
    expect(pool.refillInMinutes).toBe(60);
  });

  it('weights equal plans equally', () => {
    const accounts = [
      account({ key: 'codex:native', plan: 'Pro 200', windows: [win({ id: 'session', usedPercent: 40 })] }),
      account({ key: 'codex:pool:b', plan: 'Pro 200', windows: [win({ id: 'session', usedPercent: 60 })] }),
    ];
    const pool = poolWindow('codex', accounts, 'session', NOW)!;
    expect(pool.usedPercent).toBe(50);
    expect(pool.segments.map((segment) => segment.share)).toEqual([0.5, 0.5]);
    expect(pool.segments.every((segment) => segment.weightInferred)).toBe(true);
  });

  it('shows the session of an account whose weekly window is spent at 100 %', () => {
    const accounts = [
      account({ key: 'claude:native', plan: 'Pro', windows: [win({ id: 'session', usedPercent: 5 }), win({ id: 'weekly', usedPercent: 100 })] }),
    ];
    expect(poolWindow('claude', accounts, 'session', NOW)!.segments[0]!.usedPercent).toBe(100);
  });

  it('keeps a pace tick per segment from its own window', () => {
    const accounts = [account({ key: 'claude:native', plan: 'Pro', windows: [win({ id: 'session', usedPercent: 5 }, 150)] })];
    // a 300-minute window with 150 minutes left is half elapsed
    expect(poolWindow('claude', accounts, 'session', NOW)!.segments[0]!.paceTick).toBe(50);
  });
});

describe('poolWindows', () => {
  it('keeps a Claude scoped window apart from the weekly window', () => {
    const accounts = [
      account({ key: 'claude:native', plan: 'Max 20x', windows: [win({ id: 'weekly', usedPercent: 18 }), win({ id: 'scoped:fable', usedPercent: 3 })] }),
      account({ key: 'claude:pool:alt', plan: 'Pro', windows: [win({ id: 'weekly', usedPercent: 50 })] }),
    ];
    const pools = poolWindows('claude', accounts, NOW);
    expect(pools.map((pool) => [pool.key, pool.segments.length])).toEqual([['weekly', 2], ['scoped:fable', 1]]);
  });

  it('pools Codex windows by kind', () => {
    const accounts = [
      account({ key: 'codex:native', plan: 'Plus', windows: [win({ id: 'session', usedPercent: 10 })] }),
      account({ key: 'codex:pool:b', plan: 'Plus', windows: [win({ id: 'primary', kind: 'session', usedPercent: 30 })] }),
    ];
    expect(poolWindows('codex', accounts, NOW).map((pool) => [pool.key, pool.usedPercent])).toEqual([['session', 20]]);
  });
});
