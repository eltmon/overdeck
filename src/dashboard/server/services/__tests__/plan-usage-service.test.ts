import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { readNewestRolloutRateLimits } from '../../../../lib/plan-usage/codex.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlanUsageAccount, PlanUsageSnapshot } from '@overdeck/contracts';
import type { PoolSnapshot } from '../../../../lib/cliproxy-pool.js';
import { planUsageAlertDecisions } from '@overdeck/contracts';
import {
  PLAN_USAGE_TICK_MS,
  getPlanUsageAccountEmails,
  getPlanUsageSnapshot,
  notePlanUsageInterest,
  isPlanUsageServiceRunning,
  publishPlanUsageOverride,
  refreshPoolNow,
  listLiveDropsIn,
  writeClaudeNativeCache,
  type LiveDrop,
  redactSnapshotEmails,
  refreshPlanUsage,
  resetPlanUsageServiceForTests,
  startPlanUsageService,
  type PlanUsageServiceDeps,
} from '../plan-usage-service.js';
import { resetDataModeForTests, setDataModeState } from '../../../../lib/network/data-mode.js';
import { withNetworkLane } from '../../../../lib/network/network-call.js';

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

let home: string;
/** In-memory live drops: file I/O would not settle under fake timers. */
const drops = new Map<string, LiveDrop>();

/** Put a live drop stamped with the (fake) current time. */
function writeDrop(name: string, payload: unknown): void {
  drops.set(name, { name, mtimeMs: Date.now(), read: async () => payload, remove: async () => { drops.delete(name); } });
}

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
    readConfig: () => ({ claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], warnPercent: 80, notify: true, autoContinue: true, snoozeLimited: false, fallbackModel: null, idleCompaction: 'on_return', preferredAccounts: { claude: null, codex: null }, modelPrices: {} }),
    readClaudeToken: async () => ({
      accessToken: 'test-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', expiresAt: null,
    }),
    readClaudeEmail: async () => 'someone@example.com',
    fetchClaude,
    readCodexToken: async () => ({ mode: 'oauth', accessToken: 'test-token', accountId: 'acct-1', email: 'codex@example.com' }),
    fetchCodex,
    readPool,
    listPoolAccounts: async () => ({ managementAvailable: false, accounts: [] }),
    applyPoolRouting: async (snapshot) => snapshot,
    setPoolSnapshot: () => {},
    hasActiveWork: async () => true,
    readLiveRollouts: async () => null,
    listLiveDrops: async () => [...drops.values()],
    writeClaudeCache: vi.fn(async () => {}),
    fixturePath: () => undefined,
    readFile: async () => '',
    // PAN-6055: no S2 collector, source or real marker write in the S1 tests.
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
  home = mkdtempSync(join(tmpdir(), 'pan-6054-plan-usage-'));
  drops.clear();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  resetPlanUsageServiceForTests();
});

afterEach(() => {
  resetPlanUsageServiceForTests();
  vi.useRealTimers();
  rmSync(home, { recursive: true, force: true });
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
    expect(account(snapshot, 'claude:native')).toMatchObject({ status: 'ok', source: 'oauth', plan: 'Max 20x', email: null });
    expect(getPlanUsageAccountEmails()).toMatchObject({ 'claude:native': 'someone@example.com', 'codex:native': 'codex@example.com' });
    expect(account(snapshot, 'claude:native').windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 40], ['weekly', 20]]);
    expect(account(snapshot, 'codex:native')).toMatchObject({ status: 'ok', plan: 'Pro 200' });
    expect(snapshot!.providers.slice(0, 2).map((p) => [p.id, p.plan, p.planLong, p.activeAccountKey])).toEqual([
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
    expect(failed).toMatchObject({ status: 'error', error: 'Rate limited by Anthropic', stale: true, needsSignIn: false });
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

  it('never polls before Retry-After, even on a manual refresh', async () => {
    let calls = 0;
    const h = harness({
      fetchClaude: vi.fn(async () => {
        calls += 1;
        return calls === 1 ? ok(claudeBody()) : { status: 429, retryAfterSec: 120, body: null };
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(61_000);
    await refreshPlanUsage({ manual: true });
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(75_000);
    expect(calls).toBe(3);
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

  it('reads nothing again for a page that opens within 5 minutes of the last read, however many open (PAN-7177)', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await Promise.all([1, 2, 3].map(() => refreshPlanUsage({ manual: true, minAgeMs: 5 * MIN })));
    expect(h.fetchClaude).toHaveBeenCalledTimes(1);
    await refreshPlanUsage({ manual: true });
    expect(h.fetchClaude).toHaveBeenCalledTimes(2);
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
      usage: { windows, credits: null, breakdown: [], resetCredits: null }, error: null, usageRead: true,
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

    // Routing gets exactly this tick's reading (duplicates of a native login filled from it).
    expect(routed).toEqual([reading]);
    expect(stored[0]).toBe(routed[0]);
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
    notePlanUsageInterest();
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    expect(calls).toBe(2);
    const failed = account(getPlanUsageSnapshot(), 'codex:pool:work.json');
    expect(failed).toMatchObject({ status: 'error', error: 'HTTP 500 from provider', stale: true });
    expect(failed.windows.map((w) => w.id)).toEqual(['weekly']);
  });

  it('marks a pool account that failed with HTTP 403 as needing sign-in (PAN-6058)', async () => {
    const h = harness({
      readPool: vi.fn(async () => ({
        checkedAt: new Date().toISOString(),
        managementAvailable: true,
        accounts: [
          poolAccount('work.json', 10, { usage: null, error: 'HTTP 403 from provider' }),
          poolAccount('home.json', 20, { usage: null, error: 'HTTP 429 from provider' }),
        ],
      })),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(account(getPlanUsageSnapshot(), 'codex:pool:work.json')).toMatchObject({ status: 'error', needsSignIn: true });
    expect(account(getPlanUsageSnapshot(), 'codex:pool:home.json')).toMatchObject({ status: 'error', needsSignIn: false });
  });
});

describe('pool read volume', () => {
  const usage = { windows: [], credits: null, breakdown: [] };
  const base = { provider: 'codex', email: null, plan: 'pro', disabled: false, priority: 10, windows: [], weeklyResetsAt: null, exhausted: false, usage, error: null, usageRead: true };

  it('with nobody looking, re-reads the pool only when routing needs it', async () => {
    const one = { checkedAt: new Date(T0).toISOString(), managementAvailable: true, accounts: [{ ...base, name: 'work.json', authIndex: 'a' }] };
    const readPool = vi.fn(async () => one);
    const listPoolAccounts = vi.fn(async () => ({ managementAvailable: true, accounts: one.accounts }));
    const h = harness({ readPool, listPoolAccounts });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(readPool).toHaveBeenCalledTimes(1); // the boot read always happens
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    expect(listPoolAccounts).toHaveBeenCalledTimes(1);
    expect(readPool).toHaveBeenCalledTimes(1);

    listPoolAccounts.mockResolvedValue({ managementAvailable: true, accounts: [{ ...base, name: 'work.json', authIndex: 'a' }, { ...base, name: 'home.json', authIndex: 'b' }] });
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(readPool).toHaveBeenCalledTimes(2);
  });

  it('reads a pool account that duplicates a native login from the native reading, not upstream', async () => {
    let skip: ((account: PoolSnapshot['accounts'][number]) => boolean) | undefined;
    const reading: PoolSnapshot = {
      checkedAt: new Date(T0).toISOString(),
      managementAvailable: true,
      accounts: [
        { ...base, name: 'codex-primary.json', authIndex: 'p', priority: 20, usage: null, usageRead: false },
        { ...base, name: 'codex-same.json', authIndex: 's', email: 'CODEX@example.com', priority: 5, usage: null, usageRead: false },
        { ...base, name: 'work.json', authIndex: 'w', email: 'work@example.com' },
      ],
    };
    const routed: PoolSnapshot[] = [];
    const h = harness({
      readPool: vi.fn(async (options?: { skipUsage?: (account: PoolSnapshot['accounts'][number]) => boolean }) => {
        skip = options?.skipUsage;
        return reading;
      }),
      applyPoolRouting: async (snapshot) => { routed.push(snapshot); return snapshot; },
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);

    expect(skip?.(reading.accounts[0]!)).toBe(true);
    expect(skip?.(reading.accounts[1]!)).toBe(true);
    expect(skip?.(reading.accounts[2]!)).toBe(false);
    const primary = routed.at(-1)!.accounts.find((a) => a.name === 'codex-primary.json')!;
    expect(primary).toMatchObject({ usageRead: true, error: null });
    expect(primary.usage?.windows.map((w) => w.id)).toEqual(['session', 'weekly']);
    const keys = getPlanUsageSnapshot()!.providers[1]!.accounts.map((a) => a.key);
    expect(keys).toEqual(['codex:native', 'codex:pool:work.json']);
    expect(account(getPlanUsageSnapshot(), 'codex:native').routingRank).toBe(1);
  });
});

describe('emails stay off the published snapshot (D-16)', () => {
  it('emits no email anywhere, pool file names included, and keeps them for the admin route', async () => {
    const usage = { windows: [], credits: null, breakdown: [] };
    const reading: PoolSnapshot = {
      checkedAt: new Date(T0).toISOString(),
      managementAvailable: true,
      accounts: [{
        name: 'claude-7b41f809-pool.user@example.org.json', authIndex: 'p1', provider: 'claude', email: 'pool.user@example.org',
        plan: null, disabled: false, priority: 10, windows: [], weeklyResetsAt: null, exhausted: false, usage, error: null, usageRead: true,
      }],
    };
    const h = harness({ readPool: vi.fn(async () => reading) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.emitted.length).toBeGreaterThan(0);
    for (const payload of h.emitted) expect(JSON.stringify(payload)).not.toMatch(/@/);
    expect(JSON.stringify(getPlanUsageSnapshot())).not.toMatch(/@/);
    const emails = getPlanUsageAccountEmails();
    expect(emails['claude:native']).toBe('someone@example.com');
    const poolKey = Object.keys(emails).find((key) => key.startsWith('claude:pool:'))!;
    expect(poolKey).toMatch(/^claude:pool:•••[0-9a-f]{8}$/);
    expect(emails[poolKey]).toBe('pool.user@example.org');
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

  it('drops the old reading when the native Codex login switches account', async () => {
    let accountId = 'acct-1';
    let calls = 0;
    const h = harness({
      readCodexToken: async () => ({ mode: 'oauth', accessToken: 'test-token', accountId, email: null }),
      fetchCodex: vi.fn(async () => {
        calls += 1;
        return calls === 1 ? ok(CODEX_BODY) : { status: 500, retryAfterSec: null, body: null };
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(account(getPlanUsageSnapshot(), 'codex:native').windows.length).toBe(2);

    accountId = 'acct-2';
    await vi.advanceTimersByTimeAsync(5 * MIN);
    const switched = account(getPlanUsageSnapshot(), 'codex:native');
    expect(switched).toMatchObject({ status: 'error', stale: false, windows: [] });
  });

  it('keeps polling the native accounts while a pool read hangs, and never starts a second pool read beside it', async () => {
    let finish: (snapshot: PoolSnapshot) => void = () => {};
    const readPool = vi.fn()
      .mockImplementationOnce(() => new Promise<PoolSnapshot>((resolve) => { finish = resolve; }))
      .mockImplementation(async () => NO_POOL);
    const h = harness({ readPool });
    startPlanUsageService(h.deps);
    notePlanUsageInterest();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchClaude).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    expect(h.fetchClaude).toHaveBeenCalledTimes(2);
    // The hung read was abandoned at 60 s and retried after backoff, but never beside the old one.
    expect(readPool).toHaveBeenCalledTimes(1);

    finish(NO_POOL);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(readPool).toHaveBeenCalledTimes(2);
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

  it('while idle, lists agent states at most once a minute', async () => {
    const hasActiveWork = vi.fn(async () => false);
    const h = harness({ hasActiveWork });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    hasActiveWork.mockClear();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    // 40 ticks with every unit due and skipped; the answer is reused for 60 s.
    expect(hasActiveWork.mock.calls.length).toBeLessThanOrEqual(11);
    expect(hasActiveWork.mock.calls.length).toBeGreaterThanOrEqual(9);
  });
});

describe('sources', () => {
  it('reports a 401 as an expired sign-in and keeps the last good windows stale', async () => {
    let calls = 0;
    const h = harness({
      fetchClaude: vi.fn(async () => {
        calls += 1;
        return calls === 1 ? ok(claudeBody()) : { status: 401, retryAfterSec: null, body: null };
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(5 * MIN + 1);
    const failed = account(getPlanUsageSnapshot(), 'claude:native');
    expect(failed).toMatchObject({ status: 'error', error: 'Sign-in expired — open Claude Code to refresh it', stale: true, needsSignIn: true });
    expect(failed.windows.length).toBe(2);
  });

  it('with Claude polling off, makes no Anthropic request and fills the account from the statusline drop', async () => {
    const h = harness({ readConfig: () => ({ claudePolling: false, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], warnPercent: 80, notify: true, autoContinue: true, snoozeLimited: false, fallbackModel: null, idleCompaction: 'on_return', preferredAccounts: { claude: null, codex: null }, modelPrices: {} }) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.fetchClaude).not.toHaveBeenCalled();
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'unavailable', error: 'Claude polling is off' });
    expect(getPlanUsageSnapshot()!.claudePolling).toBe(false);

    const resetsAt = Math.floor(Date.parse(FAR) / 1000);
    writeDrop('claude-statusline.json', { five_hour: { used_percentage: 61, resets_at: resetsAt } });
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    const filled = account(getPlanUsageSnapshot(), 'claude:native');
    expect(filled).toMatchObject({ status: 'ok', source: 'statusline', error: null });
    expect(filled.windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 61]]);

    const settled = h.emitted.length;
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    writeDrop('claude-statusline.json', { five_hour: { used_percentage: 61, resets_at: resetsAt } });
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    expect(h.emitted.length).toBe(settled);

    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(h.fetchClaude).not.toHaveBeenCalled();
    expect(account(getPlanUsageSnapshot(), 'claude:native').source).toBe('statusline');
  });

  it('hands the raw Claude usage body to the cache writer after a successful read', async () => {
    const body = claudeBody();
    const writeClaudeCache = vi.fn(async () => {});
    const h = harness({ fetchClaude: vi.fn(async () => ok(body)), writeClaudeCache });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(writeClaudeCache).toHaveBeenCalledWith(body, 5 * 60 + 60);
  });

  it('merges codex-primary.json into codex:native and routes the same-tick reading', async () => {
    const usage = { windows: [], credits: null, breakdown: [] };
    const base = { authIndex: 'x', provider: 'codex', email: null, plan: 'pro', disabled: false, windows: [], weeklyResetsAt: null, exhausted: false, usage, error: null, usageRead: true };
    const reading: PoolSnapshot = {
      checkedAt: new Date(T0).toISOString(),
      managementAvailable: true,
      accounts: [{ ...base, name: 'codex-primary.json', priority: 20 }, { ...base, name: 'work.json', priority: 10 }],
    };
    const routed: PoolSnapshot[] = [];
    const h = harness({
      readPool: vi.fn(async () => reading),
      applyPoolRouting: async (snapshot) => { routed.push(snapshot); return snapshot; },
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);

    expect(routed[0]!.checkedAt).toBe(reading.checkedAt);
    expect(routed[0]!.accounts.map((a) => a.name)).toEqual(['codex-primary.json', 'work.json']);
    const keys = getPlanUsageSnapshot()!.providers[1]!.accounts.map((a) => a.key);
    expect(keys).toEqual(['codex:native', 'codex:pool:work.json']);
    expect(account(getPlanUsageSnapshot(), 'codex:native').routingRank).toBe(1);
    expect(account(getPlanUsageSnapshot(), 'codex:pool:work.json').routingRank).toBe(2);
  });

  it('deletes a Codex drop older than the live window', async () => {
    const remove = vi.fn(async () => {});
    drops.set('codex-gone.json', { name: 'codex-gone.json', mtimeMs: T0 - 20 * MIN, read: async () => null, remove });
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it('merges a Codex app-server drop carrying only primary and keeps the weekly window', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);

    writeDrop('codex-agent-1.json', { primary: { usedPercent: 72, windowDurationMins: 300, resetsAt: Date.parse(FAR) / 1000 } });
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);

    const codex = account(getPlanUsageSnapshot(), 'codex:native');
    expect(codex.source).toBe('app-server');
    expect(codex.windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 72], ['weekly', 34]]);
  });

  it('merges newer live-rollout rate limits into codex:native', async () => {
    const resetsAt = Date.parse(FAR) / 1000;
    const rollout = {
      observedAt: new Date(T0 + 90_000).toISOString(),
      reading: {
        windows: [
          { id: 'session', kind: 'session' as const, label: '5-hour', shortLabel: '5h', usedPercent: 65, resetsAt: new Date(resetsAt * 1000).toISOString(), windowMinutes: 300, modelScope: null, limitReached: false },
          { id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 70, resetsAt: new Date(resetsAt * 1000).toISOString(), windowMinutes: 10080, modelScope: null, limitReached: false },
        ],
        credits: null,
        plan: 'Plus',
        limitReached: false,
      },
    };
    const h = harness({ readLiveRollouts: async () => rollout });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(75_000);

    const codex = account(getPlanUsageSnapshot(), 'codex:native');
    expect(codex.source).toBe('rollout');
    expect(codex.plan).toBe('Plus');
    expect(codex.windows.map((w) => [w.id, w.usedPercent])).toEqual([['session', 65], ['weekly', 70]]);
  });
});

// PAN-8081: an idle session redraws the percentages of its last response. A live
// reading not later than checkedAt is skipped before mergeLive, so every drop
// and rollout here is written one tick after the reading it has to beat.
describe('older live windows', () => {
  const DIRECT_RESET = '2026-12-12T11:59:59.786Z';
  const EPOCH = Date.parse('2026-12-12T12:00:00.000Z') / 1000;
  const WEEK_S = 7 * 24 * 60 * 60;

  const directClaude = (weekly: number) => ({
    five_hour: { utilization: 40, resets_at: DIRECT_RESET },
    seven_day: { utilization: weekly, resets_at: DIRECT_RESET },
  });
  const weeklyDrop = (used: number, resetsAt = EPOCH) =>
    ({ seven_day: { used_percentage: used, resets_at: resetsAt } });
  const weeklyOf = (key: string) =>
    account(getPlanUsageSnapshot(), key).windows.find((window) => window.id === 'weekly')!.usedPercent;
  const alerts = () => planUsageAlertDecisions(getPlanUsageSnapshot()!, 80, new Set()).map((row) => row.label);

  async function tickAndDrop(name: string, payload: unknown): Promise<void> {
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    writeDrop(name, payload);
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
  }

  it('keeps 87 % and the Needs-you row when an idle session redraws 69 %', async () => {
    const h = harness({ fetchClaude: vi.fn(async () => ok(directClaude(87))) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    const before = account(getPlanUsageSnapshot(), 'claude:native');
    const emits = h.emitted.length;

    await tickAndDrop('claude-statusline.json', weeklyDrop(69));

    expect(weeklyOf('claude:native')).toBe(87);
    expect(alerts()).toContain('Claude weekly at 87%');
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ source: 'oauth', checkedAt: before.checkedAt });
    expect(h.emitted.length).toBe(emits);

    await tickAndDrop('claude-statusline.json', weeklyDrop(3, EPOCH + WEEK_S));

    expect(weeklyOf('claude:native')).toBe(3);
    expect(alerts()).toEqual([]);
  });

  it('gives routing the kept value', async () => {
    const usage = { windows: [], credits: null, breakdown: [] };
    const pool: PoolSnapshot = {
      checkedAt: new Date(T0).toISOString(),
      managementAvailable: true,
      accounts: [{
        name: 'claude.json', authIndex: 'c1', provider: 'claude', email: 'someone@example.com', plan: 'max',
        disabled: false, priority: 10, windows: [], weeklyResetsAt: null, exhausted: false, usage, error: null, usageRead: true,
      }],
    };
    const stored: PoolSnapshot[] = [];
    const h = harness({
      fetchClaude: vi.fn(async () => ok(directClaude(87))),
      readPool: vi.fn(async () => pool),
      setPoolSnapshot: (snapshot) => { stored.push(snapshot); },
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);

    await tickAndDrop('claude-statusline.json', weeklyDrop(69));
    await refreshPoolNow();

    const routed = stored.at(-1)!.accounts[0]!.usage!.windows.find((window) => window.id === 'weekly')!;
    expect(routed.usedPercent).toBe(87);
  });

  it('keeps the higher Codex value for an older app-server drop and an older rollout, and takes a reset-credit drop', async () => {
    const resetsAt = Date.parse(FAR) / 1000;
    let rollout: Awaited<ReturnType<PlanUsageServiceDeps['readLiveRollouts']>> = null;
    const h = harness({ readLiveRollouts: async () => rollout });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    const primary = (used: number) => ({ primary: { usedPercent: used, windowDurationMins: 300, resetsAt } });
    const session = () => account(getPlanUsageSnapshot(), 'codex:native').windows.find((window) => window.id === 'session')!.usedPercent;

    await tickAndDrop('codex-agent-1.json', primary(20));
    expect(session()).toBe(61);

    await vi.advanceTimersByTimeAsync(75_000);
    rollout = {
      observedAt: new Date(Date.now()).toISOString(),
      reading: {
        windows: [{ id: 'session', kind: 'session', label: '5-hour', shortLabel: '5h', usedPercent: 10, resetsAt: FAR, windowMinutes: 300, modelScope: null, limitReached: false }],
        credits: null,
        plan: 'Team',
        limitReached: false,
      },
    };
    await vi.advanceTimersByTimeAsync(75_000);
    // The plan shows the rollout was read.
    expect(account(getPlanUsageSnapshot(), 'codex:native').plan).toBe('Team');
    expect(session()).toBe(61);
    rollout = null;

    await tickAndDrop('codex-reset-credit.json', primary(0));
    expect(session()).toBe(0);
  });

  it('takes a lower value from the next direct read', async () => {
    let weekly = 87;
    const h = harness({
      fetchClaude: vi.fn(async () => ok(directClaude(weekly))),
      fetchCodex: vi.fn(async () => ok({
        ...CODEX_BODY,
        rate_limit: {
          ...CODEX_BODY.rate_limit,
          secondary_window: { ...CODEX_BODY.rate_limit.secondary_window, used_percent: weekly },
        },
      })),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect([weeklyOf('claude:native'), weeklyOf('codex:native')]).toEqual([87, 87]);

    weekly = 12;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect([weeklyOf('claude:native'), weeklyOf('codex:native')]).toEqual([12, 12]);
  });
});

describe('file-backed defaults (real timers)', () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it('writes claude-native.json atomically with the upstream body and no token', async () => {
    const body = claudeBody();
    const dir = join(home, 'cache', 'plan-usage');
    await writeClaudeNativeCache(dir, body, 960);
    expect(readFileSync(join(dir, 'claude-native.ttl'), 'utf8').trim()).toBe('960');
    const text = readFileSync(join(dir, 'claude-native.json'), 'utf8');
    expect(JSON.parse(text)).toEqual(body);
    expect(text).not.toContain('Bearer');
    expect(text).not.toContain('test-token');
  });

  it('lists live drops with mtimes and reads their JSON', async () => {
    const dir = join(home, 'live');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'claude-statusline.json'), JSON.stringify({ five_hour: { used_percentage: 3 } }));
    writeFileSync(join(dir, 'codex-a.json'), '{not json');
    writeFileSync(join(dir, 'notes.txt'), 'ignored');
    utimesSync(join(dir, 'claude-statusline.json'), 1_800_000_000, 1_800_000_000);

    const listed = await listLiveDropsIn(dir);
    expect(listed.map((drop) => drop.name).sort()).toEqual(['claude-statusline.json', 'codex-a.json']);
    const statusline = listed.find((drop) => drop.name === 'claude-statusline.json')!;
    expect(statusline.mtimeMs).toBe(1_800_000_000_000);
    expect(await statusline.read()).toEqual({ five_hour: { used_percentage: 3 } });
    expect(await listed.find((drop) => drop.name === 'codex-a.json')!.read()).toBeNull();
    expect(await listLiveDropsIn(join(home, 'missing'))).toEqual([]);
  });

  it('reads rollout rate limits through the shared rollout reader', async () => {
    const rollout = join(home, 'rollout.jsonl');
    writeFileSync(rollout, `${JSON.stringify({
      timestamp: '2026-12-05T12:01:30.000Z',
      type: 'event_msg',
      payload: { type: 'token_count', rate_limits: { primary: { used_percent: 5, window_minutes: 300, resets_at: 1800000000 }, plan_type: 'plus' } },
    })}\n`);
    const newest = await readNewestRolloutRateLimits([rollout]);
    expect(newest?.observedAt).toBe('2026-12-05T12:01:30.000Z');
    expect(newest?.reading.plan).toBe('Plus');
  });
});

// PAN-6058 WI-8: the snapshot follows the pin; switch plumbing.
describe('pinned accounts and switch plumbing (PAN-6058)', () => {
  const weekly = [{ id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent: 30, resetsAt: FAR, windowMinutes: 10080, modelScope: null, limitReached: false }];
  function pooled(name: string, provider: 'claude' | 'codex', priority: number): PoolSnapshot['accounts'][number] {
    return {
      name, authIndex: name, provider, email: `${name}@example.com`, plan: 'plus', disabled: false, priority,
      windows: [], weeklyResetsAt: FAR, exhausted: false,
      usage: { windows: weekly, credits: null, breakdown: [], resetCredits: null }, error: null, usageRead: true,
    };
  }
  const POOL: PoolSnapshot = {
    checkedAt: new Date(T0).toISOString(),
    managementAvailable: true,
    accounts: [pooled('work.json', 'codex', 10), pooled('alt.json', 'claude', 10)],
  };
  function pinned(claude: string | null, codex: string | null): Partial<PlanUsageServiceDeps> {
    return {
      readPool: vi.fn(async () => POOL),
      readConfig: () => ({ claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], preferredAccounts: { claude, codex } }),
    };
  }
  const provider = (id: string) => getPlanUsageSnapshot()!.providers.find((p) => p.id === id)!;

  it('makes a pinned, listed Codex pool account the active account', async () => {
    startPlanUsageService(harness(pinned(null, 'codex:pool:work.json')).deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider('codex')).toMatchObject({ activeAccountKey: 'codex:pool:work.json', preferredAccountKey: 'codex:pool:work.json' });
  });

  it('falls back to the S1 rule when the pin names an account that is not listed', async () => {
    startPlanUsageService(harness(pinned(null, 'codex:pool:gone.json')).deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider('codex')).toMatchObject({ activeAccountKey: 'codex:native', preferredAccountKey: null });
  });

  it('reports a Claude pin as preferred but keeps the native login active', async () => {
    startPlanUsageService(harness(pinned('claude:pool:alt.json', null)).deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider('claude')).toMatchObject({ activeAccountKey: 'claude:native', preferredAccountKey: 'claude:pool:alt.json' });
  });

  it('refreshPoolNow reads the pool again 10 s after the last read', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.readPool).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await refreshPoolNow();
    expect(h.readPool).toHaveBeenCalledTimes(2);
  });

  it('refreshPoolNow waits for a pool read in flight, then reads once more', async () => {
    let release!: (snapshot: PoolSnapshot) => void;
    let calls = 0;
    const h = harness({
      readPool: vi.fn(() => {
        calls += 1;
        return calls === 1 ? new Promise<PoolSnapshot>((resolve) => { release = resolve; }) : Promise.resolve(NO_POOL);
      }),
    });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);

    const refreshed = refreshPoolNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    release(NO_POOL);
    await refreshed;
    expect(calls).toBe(2);
  });

  it('isPlanUsageServiceRunning is false before start and true after', () => {
    expect(isPlanUsageServiceRunning()).toBe(false);
    startPlanUsageService(harness().deps);
    expect(isPlanUsageServiceRunning()).toBe(true);
  });

  it('publishPlanUsageOverride throws outside fixture mode', () => {
    startPlanUsageService(harness().deps);
    expect(() => publishPlanUsageOverride(getPlanUsageSnapshot() ?? { generatedAt: '', refreshMinutes: 5, claudePolling: true, providers: [] }))
      .toThrow('fixture mode only');
  });
});

describe('fixture mode and redaction', () => {
  const fixture: PlanUsageSnapshot = {
    generatedAt: '2026-12-05T03:00:00.000Z',
    refreshMinutes: 5,
    claudePolling: true,
    providers: [{
      id: 'claude', name: 'Claude', plan: 'Max 20x', planLong: 'Claude Max 20x',
      manageUsageUrl: 'https://claude.ai/settings/usage', activeAccountKey: 'claude:native', preferredAccountKey: null,
      accounts: [{
        key: 'claude:native', provider: 'claude', label: 'Claude Code sign-in', email: 'someone@example.com',
        isNative: true, plan: 'Max 20x', status: 'ok', error: null, stale: false, source: 'oauth',
        checkedAt: '2026-12-05T02:59:00.000Z', lastGoodAt: '2026-12-05T02:59:00.000Z',
        windows: [{ id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 20, resetsAt: FAR, windowMinutes: 10080, modelScope: null, limitReached: false }],
        credits: null, breakdown: [], routingRank: null, resetCredits: null, needsSignIn: false,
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
    expect(account(h.emitted[0]!, 'claude:native')).toMatchObject({ source: 'fixture', email: null, windows: fixture.providers[0]!.accounts[0]!.windows });
    expect(getPlanUsageAccountEmails()['claude:native']).toBe('someone@example.com');
  });

  it('keeps publishing a fixture override after a manual refresh (PAN-6058)', async () => {
    const h = harness({ fixturePath: () => '/fixtures/plan-usage.json', readFile: async () => JSON.stringify(fixture) });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    const switched = { ...getPlanUsageSnapshot()!, refreshMinutes: 15 };
    publishPlanUsageOverride(switched);
    await refreshPlanUsage({ manual: true });
    expect(getPlanUsageSnapshot()!.refreshMinutes).toBe(15);
    expect(h.emitted.at(-1)!.refreshMinutes).toBe(15);
    expect(getPlanUsageAccountEmails()['claude:native']).toBe('someone@example.com');
  });

  it.each(['mixed.json', 'exhausted.json'])('publishes the committed UAT fixture %s', async (name) => {
    const text = readFileSync(join(__dirname, '../../../../../tests/fixtures/plan-usage', name), 'utf8');
    const h = harness({ fixturePath: () => `/fixtures/${name}`, readFile: async () => text });
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0]!.providers.map((p) => p.id)).toEqual(['claude', 'codex']);
  });

  it('redactSnapshotEmails masks emails in CLIProxy pool keys and labels, consistently with activeAccountKey', () => {
    const pooled: PlanUsageSnapshot = {
      ...fixture,
      providers: [{
        ...fixture.providers[0]!,
        activeAccountKey: 'claude:pool:claude-7b41f809-dana.k@example.co.uk.json',
        accounts: [{
          ...fixture.providers[0]!.accounts[0]!,
          key: 'claude:pool:claude-7b41f809-dana.k@example.co.uk.json',
          label: 'claude-7b41f809-dana.k@example.co.uk',
          isNative: false,
        }],
      }],
    };
    const redacted = redactSnapshotEmails(pooled);
    const account = redacted.providers[0]!.accounts[0]!;
    expect(account.key).toMatch(/^claude:pool:•••[0-9a-f]{8}$/);
    expect(account.label).toMatch(/^•••[0-9a-f]{8}$/);
    expect(redacted.providers[0]!.activeAccountKey).toBe(account.key);
    expect(JSON.stringify(redacted)).not.toContain('example.co.uk');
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

describe('low-data mode (PAN-7396)', () => {
  afterEach(() => resetDataModeForTests());

  it('reads nothing by itself for an hour, keeps the last reading, and reads again on a normal link', async () => {
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    await vi.advanceTimersByTimeAsync(60 * MIN);
    expect([h.fetchClaude, h.fetchCodex, h.readPool].map((read) => read.mock.calls.length)).toEqual([1, 1, 1]);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'ok' });
    expect(account(getPlanUsageSnapshot(), 'claude:native').windows).toHaveLength(2);
    setDataModeState({ setting: 'auto', low: false, reason: null });
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    expect(h.fetchClaude).toHaveBeenCalledTimes(2);
  });

  it('says why nothing was read at the start, and a refresh by hand reads', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    const h = harness();
    startPlanUsageService(h.deps);
    await vi.advanceTimersByTimeAsync(0);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'error', error: 'Not read: low-data mode is on' });
    await withNetworkLane('background', () => refreshPlanUsage({ manual: true }));
    expect(h.fetchClaude).not.toHaveBeenCalled();
    await withNetworkLane('foreground', () => refreshPlanUsage({ manual: true }));
    expect(h.fetchClaude).toHaveBeenCalledTimes(1);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'ok' });
  });
});
