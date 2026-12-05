import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageResetCredits, PlanUsageSnapshot } from '@overdeck/contracts';
import type { CodexAccountReading } from '../../../../lib/plan-usage/codex-account-rpc.js';
import type { NativeCodexToken } from '../../../../lib/plan-usage/codex.js';
import {
  CODEX_RESET_CREDIT_DROP,
  CODEX_RESET_CREDITS_MAX_AGE_MS,
  getCodexResetCreditsOverlay,
  refreshCodexResetCredits,
  resetPlanUsageResetCreditsForTests,
  type PlanUsageResetCreditsDeps,
} from '../plan-usage-reset-credits.js';
import {
  getPlanUsageSnapshot,
  refreshPlanUsage,
  resetPlanUsageServiceForTests,
  startPlanUsageService,
  type LiveDrop,
} from '../plan-usage-service.js';

// PAN-6058 WI-6: the Codex reset-credits overlay. Fake timers; every dep injected.

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;
const OAUTH: NativeCodexToken = { mode: 'oauth', accessToken: 'test-token', accountId: 'acct-1', email: null };

function credits(availableCount: number): PlanUsageResetCredits {
  return {
    availableCount, nextExpiresAt: '2026-12-07T12:00:00.000Z', redeemable: true, checkedAt: new Date(T0).toISOString(),
    options: [{ kind: 'full', label: 'Full reset', availableCount, expiresAt: '2026-12-07T12:00:00.000Z' }],
  };
}

const RAW = { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: Math.floor(T0 / 1000) + 3600 } };

function reading(count: number): CodexAccountReading {
  return { rateLimits: null, rawRateLimits: RAW, resetCredits: credits(count) };
}

function deps(overrides: Partial<PlanUsageResetCreditsDeps> = {}) {
  const readAccount = vi.fn(async () => reading(2));
  const writeDrop = vi.fn(async () => undefined);
  const republish = vi.fn(async () => null);
  let token: NativeCodexToken | null = OAUTH;
  const all: PlanUsageResetCreditsDeps = {
    readToken: async () => token,
    readAccount,
    writeDrop,
    republish,
    isFixtureMode: () => false,
    now: () => Date.now(),
    ...overrides,
  };
  return { all, readAccount, writeDrop, republish, setToken: (next: NativeCodexToken | null) => { token = next; } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});

afterEach(() => {
  resetPlanUsageResetCreditsForTests();
  resetPlanUsageServiceForTests();
  vi.useRealTimers();
});

describe('refreshCodexResetCredits', () => {
  it('reads once, then not again within 5 minutes, then again after', async () => {
    const d = deps();
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    expect(d.readAccount).toHaveBeenCalledTimes(1);
    expect(getCodexResetCreditsOverlay()?.availableCount).toBe(2);

    await vi.advanceTimersByTimeAsync(4 * MIN);
    await refreshCodexResetCredits({ maxAgeMs: CODEX_RESET_CREDITS_MAX_AGE_MS });
    expect(d.readAccount).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2 * MIN);
    await refreshCodexResetCredits({ maxAgeMs: CODEX_RESET_CREDITS_MAX_AGE_MS });
    expect(d.readAccount).toHaveBeenCalledTimes(2);
  });

  it('shares one read between concurrent calls', async () => {
    let release!: (value: CodexAccountReading) => void;
    const d = deps({ readAccount: vi.fn(() => new Promise<CodexAccountReading>((resolve) => { release = resolve; })) });
    resetPlanUsageResetCreditsForTests(d.all);
    const first = refreshCodexResetCredits();
    const second = refreshCodexResetCredits();
    await vi.advanceTimersByTimeAsync(0);
    release(reading(1));
    await Promise.all([first, second]);
    expect(d.all.readAccount).toHaveBeenCalledTimes(1);
    expect(getCodexResetCreditsOverlay()?.availableCount).toBe(1);
  });

  it('never reads for an API-key login and clears an existing overlay', async () => {
    const d = deps();
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    expect(getCodexResetCreditsOverlay()).not.toBeNull();

    d.setToken({ mode: 'api-key' });
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await refreshCodexResetCredits();
    expect(d.readAccount).toHaveBeenCalledTimes(1);
    expect(getCodexResetCreditsOverlay()).toBeNull();
  });

  it('clears the overlay and reads again inside 5 minutes when the login changes', async () => {
    const d = deps();
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    d.readAccount.mockResolvedValueOnce(reading(5));
    d.setToken({ ...OAUTH, accountId: 'acct-2' });
    await vi.advanceTimersByTimeAsync(MIN);
    await refreshCodexResetCredits();
    expect(d.readAccount).toHaveBeenCalledTimes(2);
    expect(getCodexResetCreditsOverlay()?.availableCount).toBe(5);
  });

  it('keeps the old overlay when a read fails, and never rejects', async () => {
    const d = deps();
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    d.readAccount.mockRejectedValueOnce(new Error('app-server down'));
    await vi.advanceTimersByTimeAsync(6 * MIN);
    await expect(refreshCodexResetCredits()).resolves.toBeUndefined();
    expect(getCodexResetCreditsOverlay()?.availableCount).toBe(2);
  });

  it('makes no read in fixture mode', async () => {
    const d = deps({ isFixtureMode: () => true });
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    expect(d.readAccount).not.toHaveBeenCalled();
  });

  it('writes the rate limits as a live drop and publishes the credits on codex:native', async () => {
    const drops = new Map<string, LiveDrop>();
    const emitted: PlanUsageSnapshot[] = [];
    startPlanUsageService({
      now: () => Date.now(),
      emit: (snapshot) => { emitted.push(snapshot); },
      readConfig: () => ({ claudePolling: true, refreshMinutes: 5, preferredAccounts: { claude: null, codex: null } }),
      readClaudeToken: async () => null,
      readClaudeEmail: async () => null,
      fetchClaude: vi.fn(),
      readCodexToken: async () => OAUTH,
      fetchCodex: vi.fn(async () => ({ status: 200, retryAfterSec: null, body: { plan_type: 'pro' } })),
      readPool: async () => ({ checkedAt: new Date(T0).toISOString(), managementAvailable: false, accounts: [] }),
      listPoolAccounts: async () => ({ managementAvailable: false, accounts: [] }),
      applyPoolRouting: async (snapshot) => snapshot,
      setPoolSnapshot: () => {},
      hasActiveWork: async () => true,
      readLiveRollouts: async () => null,
      listLiveDrops: async () => [...drops.values()],
      writeClaudeCache: async () => {},
      fixturePath: () => undefined,
      readFile: async () => '',
    });
    await vi.advanceTimersByTimeAsync(0);

    const d = deps({
      writeDrop: vi.fn(async (name: string, payload: unknown) => {
        drops.set(name, { name, mtimeMs: Date.now() + 1, read: async () => payload, remove: async () => { drops.delete(name); } });
      }),
      republish: () => refreshPlanUsage({ manual: false }),
    });
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    await vi.advanceTimersByTimeAsync(0);

    expect(d.all.writeDrop).toHaveBeenCalledWith(CODEX_RESET_CREDIT_DROP, RAW);
    const codexNative = getPlanUsageSnapshot()!.providers.find((p) => p.id === 'codex')!.accounts.find((a) => a.key === 'codex:native')!;
    expect(codexNative.resetCredits?.availableCount).toBe(2);
    expect(codexNative.windows.find((w) => w.usedPercent === 12)).toBeDefined();
  });
});
