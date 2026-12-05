import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageResetCredits, PlanUsageSnapshot } from '@overdeck/contracts';
import type { CodexAccountReading } from '../../../../lib/plan-usage/codex-account-rpc.js';
import type { NativeCodexToken } from '../../../../lib/plan-usage/codex.js';
import {
  CODEX_RESET_CREDIT_DROP,
  CODEX_RESET_CREDITS_MAX_AGE_MS,
  getCodexResetCreditsOverlay,
  RedeemLoginError,
  RedeemTransportError,
  redeemCodexResetCredit,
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
    consume: vi.fn(async () => 'reset' as const),
    getSnapshot: () => null,
    publishOverride: vi.fn(),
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
      readConfig: () => ({ claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], preferredAccounts: { claude: null, codex: null } }),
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
      // PAN-6055: no collector, source or marker write here.
      collectors: [],
      collectorIo: {
        fetch: async () => { throw new Error('no network in tests'); },
        readCredential: async () => null,
        execFile: async () => { throw new Error('no processes in tests'); },
        resolveBinary: async () => null,
        home: '/nonexistent-home',
      },
      sourcePollers: {},
      routedProviders: () => [],
      setClaudeAccessMarker: async () => {},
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

// PAN-6058 WI-13: the redeem coordinator. consume is always injected; nothing reaches a real app-server.
describe('redeemCodexResetCredit', () => {
  const KEY = '0f8fad5b-d9cb-469f-a165-70867728950e';

  async function primed(overrides: Partial<PlanUsageResetCreditsDeps> = {}) {
    const d = deps(overrides);
    resetPlanUsageResetCreditsForTests(d.all);
    await refreshCodexResetCredits();
    expect(getCodexResetCreditsOverlay()?.availableCount).toBe(2);
    d.readAccount.mockClear();
    return d;
  }

  it('calls consume once for two concurrent redeems with one key, and both get the same outcome', async () => {
    let release!: (outcome: 'nothingToReset') => void;
    const consume = vi.fn(() => new Promise<'nothingToReset'>((resolve) => { release = resolve; }));
    await primed({ consume });
    const first = redeemCodexResetCredit(KEY);
    const second = redeemCodexResetCredit(KEY);
    await vi.advanceTimersByTimeAsync(0);
    release('nothingToReset');
    const [a, b] = await Promise.all([first, second]);
    expect(consume).toHaveBeenCalledOnce();
    expect(a).toEqual(b);
    expect(a.outcome).toBe('nothingToReset');
  });

  it('answers a completed key from memory without a second consume', async () => {
    const consume = vi.fn(async () => 'noCredit' as const);
    await primed({ consume });
    expect((await redeemCodexResetCredit(KEY)).message).toBe('No reset credit is left on this account.');
    expect((await redeemCodexResetCredit(KEY)).outcome).toBe('noCredit');
    expect(consume).toHaveBeenCalledOnce();
  });

  it('stores nothing on a transport error, so the retry sends the same key again', async () => {
    const consume = vi.fn<(key: string) => Promise<'alreadyRedeemed'>>()
      .mockRejectedValueOnce(new Error('request timed out'))
      .mockResolvedValueOnce('alreadyRedeemed');
    await primed({ consume });
    await expect(redeemCodexResetCredit(KEY)).rejects.toBeInstanceOf(RedeemTransportError);
    const retry = redeemCodexResetCredit(KEY);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await retry).outcome).toBe('alreadyRedeemed');
    expect(consume.mock.calls).toEqual([[KEY], [KEY]]);
  });

  it.each(['reset', 'alreadyRedeemed'] as const)('after %s re-reads at +1 s and +3 s and stops once the count drops', async (outcome) => {
    const d = await primed({ consume: vi.fn(async () => outcome) });
    d.readAccount.mockResolvedValueOnce(reading(2)).mockResolvedValueOnce(reading(1));
    const pending = redeemCodexResetCredit(KEY);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(d.readAccount).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(d.readAccount).toHaveBeenCalledTimes(2);
    expect((await pending).outcome).toBe(outcome);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(d.readAccount).toHaveBeenCalledTimes(2);
    expect(getCodexResetCreditsOverlay()?.availableCount).toBe(1);
    expect(d.writeDrop).toHaveBeenCalledWith(CODEX_RESET_CREDIT_DROP, RAW);
    expect(d.republish).toHaveBeenCalled();
  });

  it('refuses without consuming when the Codex login changed since the count was read', async () => {
    const consume = vi.fn(async () => 'reset' as const);
    const d = await primed({ consume });
    d.setToken({ ...OAUTH, accountId: 'acct-2' });
    await expect(redeemCodexResetCredit(KEY)).rejects.toBeInstanceOf(RedeemLoginError);
    expect(consume).not.toHaveBeenCalled();
    expect(getCodexResetCreditsOverlay()).toBeNull();
    d.setToken({ mode: 'api-key' });
    await expect(redeemCodexResetCredit(KEY)).rejects.toThrow('Codex is not signed in with a ChatGPT account');
  });

  it('in fixture mode drops the published count by one, answers a repeated key alreadyRedeemed, and never consumes', async () => {
    const consume = vi.fn(async () => 'reset' as const);
    let published: PlanUsageSnapshot = {
      generatedAt: new Date(T0).toISOString(), refreshMinutes: 5, claudePolling: true,
      providers: [{
        id: 'codex', name: 'Codex', plan: null, planLong: null, manageUsageUrl: null, activeAccountKey: 'codex:native', preferredAccountKey: null,
        accounts: [{
          key: 'codex:native', provider: 'codex', label: 'Codex sign-in', email: null, isNative: true, plan: null, status: 'ok',
          error: null, stale: false, source: 'fixture', checkedAt: null, lastGoodAt: null, windows: [], credits: null, breakdown: [],
          routingRank: 1, resetCredits: credits(2), needsSignIn: false,
        }],
      }],
    };
    const d = deps({
      isFixtureMode: () => true,
      consume,
      getSnapshot: () => published,
      publishOverride: vi.fn((snapshot: PlanUsageSnapshot) => { published = snapshot; }),
    });
    resetPlanUsageResetCreditsForTests(d.all);
    expect((await redeemCodexResetCredit(KEY)).outcome).toBe('reset');
    expect(published.providers[0]!.accounts[0]!.resetCredits).toMatchObject({ availableCount: 1, options: [{ availableCount: 1 }] });
    expect((await redeemCodexResetCredit(KEY)).outcome).toBe('alreadyRedeemed');
    expect(consume).not.toHaveBeenCalled();
    expect(d.readAccount).not.toHaveBeenCalled();
  });
});
