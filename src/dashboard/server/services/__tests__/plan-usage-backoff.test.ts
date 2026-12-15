import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PoolSnapshot } from '../../../../lib/cliproxy-pool.js';
import {
  markPlanUsageDue,
  refreshPlanUsage,
  resetPlanUsageServiceForTests,
  startPlanUsageService,
  type PlanUsageServiceDeps,
} from '../plan-usage-service.js';

/**
 * PAN-6606 WI-3: manual refresh and markPlanUsageDue enforce failure backoff
 * for every unit (native claude/codex/pool), not only collector/hub/HTTP
 * units. Fake timers only; every dep injected — no real network or sleeps.
 */

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const FAR = '2026-12-12T12:00:00.000Z';

const CLAUDE_OK = { five_hour: { utilization: 40, resets_at: FAR }, seven_day: { utilization: 20, resets_at: FAR } };
const CODEX_OK = {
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
function throttled() {
  return { status: 429, retryAfterSec: null, body: null };
}
function serverError() {
  return { status: 500, retryAfterSec: null, body: null };
}

interface Harness {
  deps: PlanUsageServiceDeps;
  fetchClaude: ReturnType<typeof vi.fn>;
  fetchCodex: ReturnType<typeof vi.fn>;
  readPool: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<PlanUsageServiceDeps> = {}): Harness {
  const fetchClaude = vi.fn(async () => ok(CLAUDE_OK));
  const fetchCodex = vi.fn(async () => ok(CODEX_OK));
  const readPool = vi.fn(async (): Promise<PoolSnapshot> => NO_POOL);
  const deps: PlanUsageServiceDeps = {
    now: () => Date.now(),
    emit: () => {},
    readConfig: () => ({
      claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], warnPercent: 80, notify: true,
      autoContinue: true, snoozeLimited: false, fallbackModel: null, idleCompaction: 'on_return',
      preferredAccounts: { claude: null, codex: null }, modelPrices: {},
    }),
    readClaudeToken: async () => ({ accessToken: 'test-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', expiresAt: null }),
    readClaudeEmail: async () => null,
    fetchClaude,
    readCodexToken: async () => ({ mode: 'oauth', accessToken: 'test-token', accountId: 'acct-1', email: null }),
    fetchCodex,
    readPool,
    listPoolAccounts: async () => ({ managementAvailable: false, accounts: [] }),
    applyPoolRouting: async (snapshot) => snapshot,
    setPoolSnapshot: () => {},
    hasActiveWork: async () => true,
    readLiveRollouts: async () => null,
    listLiveDrops: async () => [],
    writeClaudeCache: async () => {},
    fixturePath: () => undefined,
    readFile: async () => '',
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
    ...overrides,
  };
  // Return the (possibly overridden) functions actually wired into deps, not the defaults above.
  return { deps, fetchClaude: deps.fetchClaude as typeof fetchClaude, fetchCodex: deps.fetchCodex as typeof fetchCodex, readPool: deps.readPool as typeof readPool };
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

describe('manual refresh preserves failure backoff after sixty seconds', () => {
  it('claude: a throttled unit stays held past the 60 s floor, until its backoff deadline', async () => {
    let calls = 0;
    const h = harness({ fetchClaude: vi.fn(async () => { calls += 1; return calls <= 3 ? throttled() : ok(CLAUDE_OK); }) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0); // t=0 s: 1st failure
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000); // t=30 s: 2nd failure
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000); // t=90 s: 3rd failure, backoff now 120 s (deadline t=210 s)
    expect(calls).toBe(3);

    // t=151 s: past the 60 s manual floor since the last attempt, but before the 210 s deadline.
    await vi.advanceTimersByTimeAsync(61_000);
    await refreshPlanUsage({ manual: true });
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(59_000); // t=210 s: the deadline — one retry is now permitted.
    expect(calls).toBe(4);
  });

  it('codex: a non-throttled failure still holds back a manual refresh via its backoff', async () => {
    // Retry-After is absent, so retryNotBefore is immediate; only the nextDueAt backoff
    // (previously skipped for native units, PAN-6606) can be holding this back.
    let calls = 0;
    const h = harness({ fetchCodex: vi.fn(async () => { calls += 1; return calls <= 3 ? serverError() : ok(CODEX_OK); }) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(61_000); // t=151 s
    await refreshPlanUsage({ manual: true });
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(59_000); // t=210 s
    expect(calls).toBe(4);
  });

  it('pool: a rejecting read still holds back a manual refresh via its backoff', async () => {
    let calls = 0;
    const h = harness({
      readPool: vi.fn(async (): Promise<PoolSnapshot> => {
        calls += 1;
        if (calls <= 3) throw new Error('pool unavailable');
        return NO_POOL;
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(61_000); // t=151 s
    await refreshPlanUsage({ manual: true });
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(59_000); // t=210 s
    expect(calls).toBe(4);
  });
});

it('healthy units still refresh after sixty seconds', async () => {
  const h = harness();
  startPlanUsageService(h.deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.fetchClaude).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(61_000);
  await refreshPlanUsage({ manual: true });
  expect(h.fetchClaude).toHaveBeenCalledTimes(2);
});

it('markPlanUsageDue waits out a throttled native unit but reads a failed one at once', async () => {
  const h1 = harness({ fetchClaude: vi.fn(async () => throttled()) });
  startPlanUsageService(h1.deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(h1.fetchClaude).toHaveBeenCalledTimes(1);

  markPlanUsageDue({ provider: 'claude' });
  await refreshPlanUsage({ manual: false });
  expect(h1.fetchClaude).toHaveBeenCalledTimes(1); // still held by the throttled floor

  resetPlanUsageServiceForTests();

  const h2 = harness({ fetchCodex: vi.fn(async () => serverError()) });
  startPlanUsageService(h2.deps);
  await vi.advanceTimersByTimeAsync(0);
  expect(h2.fetchCodex).toHaveBeenCalledTimes(1);

  markPlanUsageDue({ provider: 'codex' });
  await refreshPlanUsage({ manual: false });
  expect(h2.fetchCodex).toHaveBeenCalledTimes(2); // config-change recovery (Decision 5): reads at once
});

it('concurrent refreshes share pending unit reads', async () => {
  let resolveFetch!: (value: ReturnType<typeof ok>) => void;
  const pending = new Promise<ReturnType<typeof ok>>((resolve) => { resolveFetch = resolve; });
  let calls = 0;
  const h = harness({
    fetchClaude: vi.fn(() => {
      calls += 1;
      return calls === 1 ? pending : Promise.resolve(ok(CLAUDE_OK));
    }),
  });
  startPlanUsageService(h.deps);
  await vi.advanceTimersByTimeAsync(0); // startup tick starts the still-pending claude read
  expect(calls).toBe(1);

  const refresh1 = refreshPlanUsage({ manual: true });
  await vi.advanceTimersByTimeAsync(0);
  const refresh2 = refreshPlanUsage({ manual: true });
  resolveFetch(ok(CLAUDE_OK));
  await Promise.all([refresh1, refresh2]);
  expect(calls).toBe(1);
});
