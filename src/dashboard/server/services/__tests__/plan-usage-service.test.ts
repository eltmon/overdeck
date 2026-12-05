import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageAccount, PlanUsageSnapshot } from '@overdeck/contracts';
import type { PoolSnapshot } from '../../../../lib/cliproxy-pool.js';
import {
  PLAN_USAGE_TICK_MS,
  getPlanUsageSnapshot,
  redactSnapshotEmails,
  refreshPlanUsage,
  resetPlanUsageServiceForTests,
  startPlanUsageService,
  type PlanUsageServiceDeps,
} from '../plan-usage-service.js';

// PAN-6054 WI-6: the plan-usage service. Fake timers only; every dep injected.

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const FAR = '2026-12-12T12:00:00.000Z';
const MIN = 60_000;

function claudeBody(weekly = 20, sessionResetsAt = FAR): unknown {
  return {
    five_hour: { utilization: 40, resets_at: sessionResetsAt },
    seven_day: { utilization: weekly, resets_at: FAR },
  };
}

const CODEX_BODY = {
  plan_type: 'pro',
  rate_limit: {
    primary_window: { used_percent: 61, limit_window_seconds: 18000, reset_at: Date.parse(FAR) / 1000 },
    secondary_window: { used_percent: 34, limit_window_seconds: 604800, reset_at: Date.parse(FAR) / 1000 },
  },
};

const NO_POOL: PoolSnapshot = { checkedAt: new Date(T0).toISOString(), managementAvailable: false, accounts: [] };

function ok(body: unknown) {
  return { status: 200, retryAfterSec: null, body };
}

interface Harness {
  deps: PlanUsageServiceDeps;
  emitted: PlanUsageSnapshot[];
  fetchClaude: ReturnType<typeof vi.fn>;
  fetchCodex: ReturnType<typeof vi.fn>;
  readPool: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<PlanUsageServiceDeps> = {}): Harness {
  const emitted: PlanUsageSnapshot[] = [];
  const fetchClaude = vi.fn(async () => ok(claudeBody()));
  const fetchCodex = vi.fn(async () => ok(CODEX_BODY));
  const readPool = vi.fn(async () => NO_POOL);
  const deps: PlanUsageServiceDeps = {
    now: () => Date.now(),
    emit: (snapshot) => { emitted.push(snapshot); },
    readConfig: () => ({ claudePolling: true, refreshMinutes: 5 }),
    readClaudeToken: async () => ({
      accessToken: 'test-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', expiresAt: null,
    }),
    readClaudeEmail: async () => 'someone@example.com',
    fetchClaude,
    readCodexToken: async () => ({ mode: 'oauth', accessToken: 'test-token', accountId: 'acct-1', email: 'codex@example.com' }),
    fetchCodex,
    readPool,
    applyPoolRouting: async (snapshot) => snapshot,
    setPoolSnapshot: () => {},
    hasActiveWork: async () => true,
    fixturePath: () => undefined,
    readFile: async () => '',
    ...overrides,
  };
  return { deps, emitted, fetchClaude, fetchCodex, readPool };
}

function account(snapshot: PlanUsageSnapshot | null, key: string): PlanUsageAccount {
  const found = snapshot?.providers.flatMap((provider) => provider.accounts).find((entry) => entry.key === key);
  if (!found) throw new Error(`no account ${key}`);
  return found;
}

/** Times (ms after T0) at which a mock was called. */
function callTimes(times: number[]): () => void {
  return () => { times.push(Date.now() - T0); };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetPlanUsageServiceForTests();
});

afterEach(() => {
  resetPlanUsageServiceForTests();
  vi.useRealTimers();
});

describe('start and first tick', () => {
  it('emits natives fetching first, then polls claude, codex and the pool once each', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);

    expect(account(h.emitted[0]!, 'claude:native').status).toBe('fetching');
    expect(account(h.emitted[0]!, 'codex:native').status).toBe('fetching');
    expect(h.fetchClaude).toHaveBeenCalledTimes(1);
    expect(h.fetchCodex).toHaveBeenCalledTimes(1);
    expect(h.readPool).toHaveBeenCalledTimes(1);

    const snapshot = getPlanUsageSnapshot();
    expect(account(snapshot, 'claude:native')).toMatchObject({ status: 'ok', source: 'oauth', plan: 'Max 20x', email: 'someone@example.com' });
    expect(account(snapshot, 'claude:native').windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 40], ['weekly', 20]]);
    expect(account(snapshot, 'codex:native')).toMatchObject({ status: 'ok', plan: 'Pro 200' });
    expect(snapshot!.providers.map((p) => [p.id, p.plan, p.planLong, p.activeAccountKey])).toEqual([
      ['claude', 'Max 20x', 'Claude Max 20x', 'claude:native'],
      ['codex', 'Pro 200', 'ChatGPT Pro 200', 'codex:native'],
    ]);
  });

  it('marks a provider not_configured in the initial snapshot when it has no credential', async () => {
    const h = harness({ readCodexToken: async () => null });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(account(h.emitted[0]!, 'codex:native').status).toBe('not_configured');
    expect(h.fetchCodex).not.toHaveBeenCalled();
    expect(getPlanUsageSnapshot()!.providers[1]!.activeAccountKey).toBeNull();
  });

  it('emits the native readings before a hanging pool read settles', async () => {
    const h = harness({
      readPool: () => new Promise<PoolSnapshot>((resolve) => setTimeout(() => resolve(NO_POOL), 15_000)),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(10);

    const latest = h.emitted.at(-1)!;
    expect(account(latest, 'claude:native').status).toBe('ok');
    expect(account(latest, 'codex:native').status).toBe('ok');
    await vi.advanceTimersByTimeAsync(15_000);
  });
});

describe('backoff and retention', () => {
  it('backs off 30 s then 60 s after failures, then resets on success', async () => {
    const times: number[] = [];
    let calls = 0;
    const h = harness({
      fetchClaude: vi.fn(async () => {
        callTimes(times)();
        calls += 1;
        return calls <= 2 ? { status: 500, retryAfterSec: null, body: null } : ok(claudeBody());
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(3 * MIN);

    expect(times).toEqual([0, 30_000, 90_000]);
    expect(account(getPlanUsageSnapshot(), 'claude:native').status).toBe('ok');
  });

  it('waits at least Retry-After after a 429 and keeps the last good reading stale for 24 h', async () => {
    const times: number[] = [];
    let calls = 0;
    const h = harness({
      fetchClaude: vi.fn(async () => {
        callTimes(times)();
        calls += 1;
        return calls === 1 ? ok(claudeBody()) : { status: 429, retryAfterSec: 120, body: null };
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    expect(times).toEqual([0, 5 * MIN]);

    await vi.advanceTimersByTimeAsync(119_000);
    expect(times).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(times).toHaveLength(3);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(120_000);

    const failed = account(getPlanUsageSnapshot(), 'claude:native');
    expect(failed).toMatchObject({ status: 'error', error: 'Rate limited by Anthropic', stale: true });
    expect(failed.windows.length).toBe(2);

    await vi.advanceTimersByTimeAsync(5 * 60 * MIN);
    const later = account(getPlanUsageSnapshot(), 'claude:native');
    expect(later.stale).toBe(true);
    expect(later.windows.length).toBe(2);
  });

  it('drops the last good windows 30 min after a non-429 failure', async () => {
    let calls = 0;
    const h = harness({
      fetchClaude: vi.fn(async () => {
        calls += 1;
        return calls === 1 ? ok(claudeBody()) : { status: 500, retryAfterSec: null, body: null };
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(6 * MIN);
    const stale = account(getPlanUsageSnapshot(), 'claude:native');
    expect(stale).toMatchObject({ status: 'error', error: 'HTTP 500 from provider', stale: true });
    expect(stale.windows.length).toBe(2);

    await vi.advanceTimersByTimeAsync(30 * MIN);
    const dropped = account(getPlanUsageSnapshot(), 'claude:native');
    expect(dropped.windows).toEqual([]);
    expect(dropped.stale).toBe(false);
  });

  it('reports a timed-out request as such', async () => {
    const h = harness({ fetchClaude: vi.fn(() => new Promise(() => {})) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'error', error: 'request timed out' });
  });

  it('drops a window once its reset has passed', async () => {
    const h = harness({ fetchClaude: vi.fn(async () => ok(claudeBody(20, new Date(T0 + 40_000).toISOString()))) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(account(getPlanUsageSnapshot(), 'claude:native').windows.map((w) => w.id)).toEqual(['session', 'weekly']);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(account(getPlanUsageSnapshot(), 'claude:native').windows.map((w) => w.id)).toEqual(['weekly']);
  });
});

describe('idle, manual refresh and emits', () => {
  it('skips upstream polls while idle after the first tick', async () => {
    const h = harness({ hasActiveWork: async () => false });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(h.fetchClaude).toHaveBeenCalledTimes(1);
    expect(h.fetchCodex).toHaveBeenCalledTimes(1);
    expect(h.readPool).toHaveBeenCalledTimes(1);
  });

  it('polls again once a client shows interest', async () => {
    const h = harness({ hasActiveWork: async () => false });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await refreshPlanUsage({ manual: true });
    expect(h.fetchClaude).toHaveBeenCalledTimes(2);
  });

  it('makes no upstream call for a manual refresh within 60 s of the last attempt', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(20_000);
    const before = h.emitted.length;
    await refreshPlanUsage({ manual: true });
    expect(h.fetchClaude).toHaveBeenCalledTimes(1);
    expect(h.fetchCodex).toHaveBeenCalledTimes(1);
    expect(h.readPool).toHaveBeenCalledTimes(1);
    expect(h.emitted.length).toBe(before);
  });

  it('emits only when the snapshot changed, and on every successful poll', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    const settled = h.emitted.length;
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(h.emitted.length).toBe(settled);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(h.emitted.length).toBeGreaterThan(settled);
    expect(account(h.emitted.at(-1)!, 'claude:native').checkedAt).not.toBe(account(h.emitted[settled - 1]!, 'claude:native').checkedAt);
  });
});

describe('pool accounts', () => {
  function poolAccount(name: string, priority: number | null, extra: Partial<PoolSnapshot['accounts'][number]> = {}): PoolSnapshot['accounts'][number] {
    const windows = [
      { id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 30, resetsAt: FAR, windowMinutes: 10080, modelScope: null, limitReached: false },
    ];
    return {
      name, authIndex: name, provider: 'codex', email: `${name}@example.com`, plan: 'plus', disabled: false, priority,
      windows: [], weeklyResetsAt: FAR, exhausted: false,
      usage: { windows, credits: null, breakdown: [] }, error: null, usageRead: true,
      ...extra,
    };
  }

  it('lists pool accounts by routing rank and routes the same-tick reading', async () => {
    const reading: PoolSnapshot = {
      checkedAt: new Date(T0).toISOString(),
      managementAvailable: true,
      accounts: [poolAccount('work.json', 10), poolAccount('home.json', 20)],
    };
    const routed: PoolSnapshot[] = [];
    const stored: PoolSnapshot[] = [];
    const h = harness({
      readCodexToken: async () => null,
      readPool: vi.fn(async () => reading),
      applyPoolRouting: async (snapshot) => { routed.push(snapshot); return snapshot; },
      setPoolSnapshot: (snapshot) => { stored.push(snapshot); },
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);

    expect(routed).toEqual([reading]);
    expect(routed[0]).toBe(reading);
    expect(stored[0]).toBe(reading);
    const codex = getPlanUsageSnapshot()!.providers[1]!;
    expect(codex.accounts.map((a) => [a.key, a.label, a.routingRank, a.plan])).toEqual([
      ['codex:native', 'Codex sign-in', null, null],
      ['codex:pool:home.json', 'home', 1, 'Plus'],
      ['codex:pool:work.json', 'work', 2, 'Plus'],
    ]);
    expect(codex.activeAccountKey).toBe('codex:pool:home.json');
    expect(account(getPlanUsageSnapshot(), 'codex:pool:home.json')).toMatchObject({ status: 'ok', source: 'pool' });
  });

  it('keeps an errored pool account\'s prior windows as stale', async () => {
    let calls = 0;
    const h = harness({
      readPool: vi.fn(async () => {
        calls += 1;
        return {
          checkedAt: new Date().toISOString(),
          managementAvailable: true,
          accounts: [calls === 1 ? poolAccount('work.json', 10) : poolAccount('work.json', 10, { usage: null, error: 'HTTP 500 from provider' })],
        };
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    expect(calls).toBe(2);
    const failed = account(getPlanUsageSnapshot(), 'codex:pool:work.json');
    expect(failed).toMatchObject({ status: 'error', error: 'HTTP 500 from provider', stale: true });
    expect(failed.windows.map((w) => w.id)).toEqual(['weekly']);
  });
});

describe('login changes', () => {
  it('forgets the old reading when the login disappears', async () => {
    let signedIn = true;
    const h = harness({
      readClaudeToken: async () => (signedIn
        ? { accessToken: 'test-token', subscriptionType: 'max', rateLimitTier: null, expiresAt: null }
        : null),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(account(getPlanUsageSnapshot(), 'claude:native').windows.length).toBe(2);

    signedIn = false;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({
      status: 'not_configured', windows: [], checkedAt: null, email: null, plan: null, stale: false,
    });
  });

  it('checks for active work only on ticks with a due unit', async () => {
    const hasActiveWork = vi.fn(async () => true);
    const h = harness({ hasActiveWork });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(hasActiveWork).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(hasActiveWork).toHaveBeenCalledTimes(1);
  });
});

describe('fixture mode and redaction', () => {
  const fixture: PlanUsageSnapshot = {
    generatedAt: '2026-12-05T03:00:00.000Z',
    refreshMinutes: 5,
    claudePolling: true,
    providers: [{
      id: 'claude', name: 'Claude', plan: 'Max 20x', planLong: 'Claude Max 20x',
      manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native',
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: 'someone@example.com',
        isNative: true, plan: 'Max 20x', status: 'ok', error: null, stale: false, source: 'oauth',
        checkedAt: '2026-12-05T02:59:00.000Z', lastGoodAt: '2026-12-05T02:59:00.000Z',
        windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 20, resetsAt: FAR, windowMinutes: 10080, modelScope: null, limitReached: false }],
        credits: null, breakdown: [], routingRank: null,
      }],
    }],
  };

  it('publishes the fixture and makes no upstream call', async () => {
    const h = harness({ fixturePath: () => '/fixtures/plan-usage.json', readFile: async () => JSON.stringify(fixture) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    await refreshPlanUsage({ manual: true });

    expect(h.fetchClaude).not.toHaveBeenCalled();
    expect(h.fetchCodex).not.toHaveBeenCalled();
    expect(h.readPool).not.toHaveBeenCalled();
    expect(h.emitted.length).toBeGreaterThanOrEqual(1);
    expect(account(h.emitted[0]!, 'claude:native')).toMatchObject({ source: 'fixture', windows: fixture.providers[0]!.accounts[0]!.windows });
  });

  it('redactSnapshotEmails nulls every email and leaves the input alone', () => {
    const redacted = redactSnapshotEmails(fixture);
    expect(redacted.providers.flatMap((p) => p.accounts).every((a) => a.email === null)).toBe(true);
    expect(fixture.providers[0]!.accounts[0]!.email).toBe('someone@example.com');
  });
});

it('ticks every PLAN_USAGE_TICK_MS', () => {
  expect(PLAN_USAGE_TICK_MS).toBe(15_000);
});
