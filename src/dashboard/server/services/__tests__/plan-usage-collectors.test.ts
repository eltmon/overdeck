/**
 * PAN-6055 WI-14: the collector runtime inside the plan-usage service — every
 * provider in the first snapshot, the consent gate, backoff and keep-good for
 * collector units, Claude access off, and HTTP-source providers. Fake timers;
 * every dep injected (no network, process or credential read).
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanUsageAccount, PlanUsageSnapshot, PlanUsageWindow } from '@overdeck/contracts';

const { setAccountPriority } = vi.hoisted(() => ({ setAccountPriority: vi.fn() }));
vi.mock('../../../../lib/cliproxy-pool.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cliproxy-pool.js')>()),
  setAccountPriority,
}));

import type { PoolAccount, PoolSnapshot, ReadPoolOptions } from '../../../../lib/cliproxy-pool.js';

import { notConfigured, SourceReadError, type CollectedAccount, type PlanUsageCollector } from '../../../../lib/plan-usage/collector.js';
import type { PlanUsageConfig } from '../../../../lib/plan-usage/config.js';
import { pollHttpSource } from '../../../../lib/plan-usage/http-source.js';
import { PLAN_USAGE_PROVIDER_TABLE, providerInfo, type UsageProviderId } from '../../../../lib/plan-usage/providers.js';
import {
  CLAUDE_ACCESS_OFF_MARKER,
  createHubPoller,
  defaultCollectorDeps,
  getPlanUsageSourceStatus,
  type SourceAccount,
} from '../plan-usage-collectors.js';
import {
  PLAN_USAGE_TICK_MS,
  getPlanUsageSnapshot,
  markPlanUsageDue,
  refreshPlanUsage,
  resetPlanUsageServiceForTests,
  startPlanUsageService,
  type PlanUsageServiceDeps,
} from '../plan-usage-service.js';

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const FAR = '2026-12-12T12:00:00.000Z';

const S2_IDS = PLAN_USAGE_PROVIDER_TABLE.map((row) => row.id).filter((id) => id !== 'claude' && id !== 'codex');

function fakeCollector(id: UsageProviderId, collect?: () => Promise<CollectedAccount[]>): PlanUsageCollector & { collect: ReturnType<typeof vi.fn> } {
  return { id, collect: vi.fn(collect ?? (async () => [notConfigured(id, providerInfo(id).name)])) };
}

const WINDOW: PlanUsageWindow = {
  id: 'weekly', kind: 'weekly', label: 'Weekly', shortLabel: 'Wk', usedPercent: 40,
  resetsAt: FAR, windowMinutes: 10080, modelScope: null, limitReached: false,
};

function okAccount(key: string): CollectedAccount {
  return { key, label: 'Key', email: null, plan: 'Plan', status: 'ok', error: null, source: 'api', windows: [WINDOW], credits: null };
}

interface Harness {
  deps: PlanUsageServiceDeps;
  config: PlanUsageConfig;
  collectors: Map<UsageProviderId, ReturnType<typeof fakeCollector>>;
  readClaudeToken: ReturnType<typeof vi.fn>;
  readCredential: ReturnType<typeof vi.fn>;
  execFile: ReturnType<typeof vi.fn>;
  setClaudeAccessMarker: ReturnType<typeof vi.fn>;
}

function harness(overrides: Partial<PlanUsageServiceDeps> = {}, collectorOverrides: Partial<Record<UsageProviderId, () => Promise<CollectedAccount[]>>> = {}): Harness {
  const config: PlanUsageConfig = { claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [], warnPercent: 80, notify: true, autoContinue: true, snoozeLimited: false, fallbackModel: null, idleCompaction: 'on_return', preferredAccounts: { claude: null, codex: null }, modelPrices: {} };
  const collectors = new Map(S2_IDS.map((id) => [id, fakeCollector(id, collectorOverrides[id])] as const));
  const readClaudeToken = vi.fn(async () => null);
  const readCredential = vi.fn(async () => null);
  const execFile = vi.fn(async () => ({ code: 0, stdout: '{}', stderr: '' }));
  const setClaudeAccessMarker = vi.fn(async () => {});
  const deps: PlanUsageServiceDeps = {
    now: () => Date.now(),
    emit: () => {},
    readConfig: () => config,
    readClaudeToken,
    readClaudeEmail: async () => null,
    fetchClaude: async () => ({ status: 500, retryAfterSec: null, body: null }),
    readCodexToken: async () => null,
    fetchCodex: async () => ({ status: 500, retryAfterSec: null, body: null }),
    readPool: async () => ({ checkedAt: new Date(T0).toISOString(), managementAvailable: false, accounts: [] }),
    listPoolAccounts: async () => ({ managementAvailable: false, accounts: [] }),
    applyPoolRouting: async (snapshot) => snapshot,
    setPoolSnapshot: () => {},
    hasActiveWork: async () => true,
    readLiveRollouts: async () => null,
    listLiveDrops: async () => [],
    writeClaudeCache: async () => {},
    fixturePath: () => undefined,
    readFile: async () => '',
    collectors: [...collectors.values()],
    collectorIo: {
      fetch: async () => { throw new Error('no network in tests'); },
      readCredential,
      execFile,
      resolveBinary: async () => null,
      home: '/nonexistent-home',
    },
    sourcePollers: {},
    routedProviders: () => [],
    setClaudeAccessMarker,
    ...overrides,
  };
  return { deps, config, collectors, readClaudeToken, readCredential, execFile, setClaudeAccessMarker };
}

function account(snapshot: PlanUsageSnapshot | null, key: string): PlanUsageAccount {
  const found = snapshot?.providers.flatMap((provider) => provider.accounts).find((entry) => entry.key === key);
  if (!found) throw new Error(`no account ${key}`);
  return found;
}

async function start(h: Harness): Promise<void> {
  startPlanUsageService(h.deps);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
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

describe('every provider in the snapshot', () => {
  it('lists the twelve providers in FR-7 order with no usage config', async () => {
    const h = harness();
    await start(h);
    expect(getPlanUsageSnapshot()!.providers.map((p) => p.id)).toEqual(PLAN_USAGE_PROVIDER_TABLE.map((row) => row.id));
  });

  it('puts routed providers first', async () => {
    const h = harness({ routedProviders: () => ['kimi', 'codex'] });
    await start(h);
    expect(getPlanUsageSnapshot()!.providers.slice(0, 3).map((p) => p.id)).toEqual(['kimi', 'codex', 'claude']);
  });
});

describe('usage access', () => {
  it('asks before reading Copilot, then reads at once after access is allowed', async () => {
    const h = harness();
    await start(h);
    const copilot = h.collectors.get('copilot')!;
    expect(account(getPlanUsageSnapshot(), 'copilot:native')).toMatchObject({
      status: 'needs_consent', error: "Allow usage access to show this agent's limits.",
    });
    expect(copilot.collect).toHaveBeenCalledTimes(0);
    expect(h.readCredential).toHaveBeenCalledTimes(0);
    expect(h.execFile).toHaveBeenCalledTimes(0);

    h.config.access = { copilot: 'allowed' };
    markPlanUsageDue({ provider: 'copilot' });
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    expect(copilot.collect).toHaveBeenCalledTimes(1);
    expect(account(getPlanUsageSnapshot(), 'copilot:native').status).toBe('not_configured');
  });

  it('waits for a marked unit in the next refresh', async () => {
    const h = harness({}, { kimi: async () => [okAccount('kimi:key')] });
    await start(h);
    await vi.advanceTimersByTimeAsync(MIN);
    markPlanUsageDue({ provider: 'kimi' });
    const snapshot = await refreshPlanUsage({ manual: false });
    expect(h.collectors.get('kimi')!.collect).toHaveBeenCalledTimes(2);
    expect(account(snapshot, 'kimi:key').status).toBe('ok');
  });

  it('reads nothing for a denied provider', async () => {
    const h = harness();
    h.config.access = { kimi: 'denied' };
    await start(h);
    expect(account(getPlanUsageSnapshot(), 'kimi:native')).toMatchObject({ status: 'not_configured', error: 'Usage access is off' });
    expect(h.collectors.get('kimi')!.collect).toHaveBeenCalledTimes(0);
  });

  it('skips the Claude token read and writes the access-off marker when Claude is denied', async () => {
    const h = harness();
    h.config.access = { claude: 'denied' };
    await start(h);
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    expect(h.readClaudeToken).toHaveBeenCalledTimes(0);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'not_configured', error: 'Usage access is off' });
    expect(h.setClaudeAccessMarker).toHaveBeenCalledWith(true);

    h.config.access = {};
    await vi.advanceTimersByTimeAsync(PLAN_USAGE_TICK_MS);
    expect(h.setClaudeAccessMarker).toHaveBeenLastCalledWith(false);
  });
});

describe('collector backoff and keep-good', () => {
  it('honours a 120 s Retry-After and keeps the last good windows for 24 h after a 429', async () => {
    let calls = 0;
    const h = harness({}, {
      deepseek: async () => {
        calls += 1;
        if (calls === 1) return [okAccount('deepseek:key')];
        return [{ ...okAccount('deepseek:key'), status: 'error', error: 'Rate limited by DeepSeek', windows: [], httpStatus: 429, retryAfterSec: 120 }];
      },
    });
    await start(h);
    expect(calls).toBe(1);

    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(105_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(3);

    await vi.advanceTimersByTimeAsync(22 * HOUR);
    const kept = account(getPlanUsageSnapshot(), 'deepseek:key');
    expect(kept).toMatchObject({ status: 'error', stale: true, error: 'Rate limited by DeepSeek' });
    expect(kept.windows).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(account(getPlanUsageSnapshot(), 'deepseek:key').windows).toEqual([]);
  });
});

describe('manual refresh and rejected credentials (security review)', () => {
  const rejected = (): CollectedAccount[] => [{ ...okAccount('cursor:key'), status: 'error', error: 'Cursor key rejected', windows: [], httpStatus: 401 }];

  it('keeps a failing collector on its backoff through a manual refresh', async () => {
    const h = harness({}, { kimi: async () => [{ ...okAccount('kimi:key'), status: 'error', error: 'HTTP 500 from provider', windows: [], httpStatus: 500 }] });
    await start(h);
    const kimi = h.collectors.get('kimi')!;
    expect(kimi.collect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    await refreshPlanUsage({ manual: true });
    expect(kimi.collect).toHaveBeenCalledTimes(1);
  });

  it('parks a unit after three 401s, ignores manual refresh, and reads again when its key changes', async () => {
    const h = harness({}, { cursor: async () => rejected() });
    h.config.access = { cursor: 'allowed' };
    await start(h);
    const cursor = h.collectors.get('cursor')!;
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cursor.collect).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(HOUR);
    await refreshPlanUsage({ manual: true });
    expect(cursor.collect).toHaveBeenCalledTimes(3);
    markPlanUsageDue({ provider: 'cursor' });
    await refreshPlanUsage({ manual: false });
    expect(cursor.collect).toHaveBeenCalledTimes(4);
  });
});

describe('HTTP sources', () => {
  it('names an unlabelled source with unknown-provider accounts "HTTP source 1" and never shows its URL', async () => {
    const poller = vi.fn(async (): Promise<SourceAccount[]> => [{ ...okAccount('http:0a1b2c3d:team'), label: 'Team', provider: null }]);
    const h = harness({ sourcePollers: { http: poller } });
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: null }];
    await start(h);
    const snapshot = getPlanUsageSnapshot()!;
    const provider = snapshot.providers.find((entry) => entry.id === 'http:0a1b2c3d');
    expect(provider).toMatchObject({ name: 'HTTP source 1', activeAccountKey: 'http:0a1b2c3d:team' });
    expect(snapshot.providers.at(-1)!.id).toBe('http:0a1b2c3d');
    expect(JSON.stringify(snapshot)).not.toContain('quota.internal.example.com');
  });

  it('masks an email-shaped account label in the published snapshot', async () => {
    const body = { version: 1, accounts: [{ id: 'dana', label: 'dana@example.com', windows: [{ id: 'w', kind: 'other', label: 'Tokens', usedPercent: 5 }] }] };
    const h = harness({ sourcePollers: { http: pollHttpSource } });
    h.deps.collectorIo = { ...h.deps.collectorIo, fetch: async () => new Response(JSON.stringify(body), { status: 200 }) };
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: 'Team' }];
    await start(h);
    const snapshot = getPlanUsageSnapshot()!;
    const label = account(snapshot, 'http:0a1b2c3d:dana').label;
    expect(label.startsWith('•••')).toBe(true);
    expect(JSON.stringify(snapshot)).not.toMatch(/[A-Za-z0-9._-]+@[A-Za-z0-9.-]+/);
  });

  it('makes an HTTP-source Codex account active when there is no native Codex login', async () => {
    const poller = vi.fn(async (): Promise<SourceAccount[]> => [{ ...okAccount('http:0a1b2c3d:codex'), provider: 'codex' }]);
    const h = harness({ sourcePollers: { http: poller } });
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: 'Team quota' }];
    await start(h);
    const codex = getPlanUsageSnapshot()!.providers.find((entry) => entry.id === 'codex')!;
    expect(codex.activeAccountKey).toBe('http:0a1b2c3d:codex');
    expect(codex.plan).toBe('Plan');
    expect(account(getPlanUsageSnapshot(), 'codex:native').status).toBe('not_configured');
  });

  it('keeps the native login active when it is set up, even with a source account', async () => {
    const poller = vi.fn(async (): Promise<SourceAccount[]> => [{ ...okAccount('http:0a1b2c3d:claude'), provider: 'claude' }]);
    const h = harness({
      sourcePollers: { http: poller },
      readClaudeToken: vi.fn(async () => ({ accessToken: 't', subscriptionType: 'max', rateLimitTier: null, expiresAt: null })),
    });
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: 'Team quota' }];
    await start(h);
    expect(getPlanUsageSnapshot()!.providers.find((entry) => entry.id === 'claude')!.activeAccountKey).toBe('claude:native');
  });

  it('honours a source 429: no read before Retry-After, last good kept 24 h', async () => {
    let calls = 0;
    const poller = vi.fn(async (): Promise<SourceAccount[]> => {
      calls += 1;
      if (calls === 1) return [{ ...okAccount('http:0a1b2c3d:team'), provider: null }];
      throw new SourceReadError('Rate limited by Team quota', 429, 120);
    });
    const h = harness({ sourcePollers: { http: poller } });
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: 'Team quota' }];
    await start(h);
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(calls).toBe(2);
    expect(getPlanUsageSourceStatus('0a1b2c3d')).toMatchObject({ status: 'error', error: 'Rate limited by Team quota' });
    await vi.advanceTimersByTimeAsync(105_000);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(calls).toBe(3);
    await vi.advanceTimersByTimeAsync(22 * HOUR);
    expect(account(getPlanUsageSnapshot(), 'http:0a1b2c3d:team')).toMatchObject({ stale: true });
    expect(account(getPlanUsageSnapshot(), 'http:0a1b2c3d:team').windows).toHaveLength(1);
  });

  it('publishes no email from any HTTP-source field: id, label, plan, window label or group', async () => {
    const body = {
      version: 1,
      accounts: [{
        id: 'alice@corp.com',
        label: 'Quota for alice@corp.com',
        plan: 'Team plan (owner bob@corp.com)',
        windows: [{ id: 'carol@corp.com', kind: 'other', label: 'Pool of dave@corp.com', usedPercent: 5, group: 'erin@corp.com' }],
      }],
    };
    const h = harness({ sourcePollers: { http: pollHttpSource } });
    h.deps.collectorIo = { ...h.deps.collectorIo, fetch: async () => new Response(JSON.stringify(body), { status: 200 }) };
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: null }];
    await start(h);
    const published = JSON.stringify(getPlanUsageSnapshot());
    expect(published).not.toContain('@');
    expect(published).not.toContain('corp.com');
    expect(published).not.toContain('alice');
  });

  it('lists a source account that names a known provider under that provider', async () => {
    const poller = vi.fn(async (): Promise<SourceAccount[]> => [{ ...okAccount('http:0a1b2c3d:kimi'), provider: 'kimi' }]);
    const h = harness({ sourcePollers: { http: poller } });
    h.config.sources = [{ id: '0a1b2c3d', kind: 'http', url: 'https://quota.internal.example.com/v1', label: 'Team quota' }];
    await start(h);
    const kimi = getPlanUsageSnapshot()!.providers.find((entry) => entry.id === 'kimi')!;
    expect(kimi.accounts.map((entry) => entry.key)).toContain('http:0a1b2c3d:kimi');
    expect(getPlanUsageSnapshot()!.providers.some((entry) => entry.id === 'http:0a1b2c3d')).toBe(false);
  });
});

describe('hubs', () => {
  const HUB_ID = '3f9c2a1b';
  const hubSource = { id: HUB_ID, kind: 'hub' as const, url: 'https://hub.example.ts.net:8318', label: 'Home hub' };

  function poolAccount(overrides: Partial<PoolAccount>): PoolAccount {
    return {
      name: 'codex-a.json', authIndex: 'a1', provider: 'codex', email: null, plan: 'pro', disabled: false, priority: 5,
      windows: [], weeklyResetsAt: null, exhausted: false, error: null, usageRead: true,
      usage: { windows: [WINDOW], credits: null, breakdown: [] },
      ...overrides,
    };
  }

  function hubHarness(read: (options: ReadPoolOptions) => Promise<PoolSnapshot>, key: string | null = 'hub-key') {
    const readHub = vi.fn(read);
    const applyPoolRouting = vi.fn(async (snapshot: PoolSnapshot) => snapshot);
    const setPoolSnapshot = vi.fn();
    const h = harness({ sourcePollers: { hub: createHubPoller(readHub) }, applyPoolRouting, setPoolSnapshot });
    h.readCredential.mockImplementation(async (id: string) => (id === `source-${HUB_ID}` ? key : null));
    h.config.sources = [hubSource];
    return { h, readHub, applyPoolRouting, setPoolSnapshot };
  }

  const snapshotOf = (accounts: PoolAccount[]): PoolSnapshot => ({ checkedAt: new Date(T0).toISOString(), managementAvailable: true, accounts });

  it('lists a hub codex account under Codex, unranked and masked, without touching routing', async () => {
    const { h, readHub, applyPoolRouting, setPoolSnapshot } = hubHarness(async () =>
      snapshotOf([poolAccount({ name: 'codex-dana@example.com.json', email: 'dana@example.com' })]));
    await start(h);
    expect(readHub).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://hub.example.ts.net:8318', managementKey: 'hub-key', readGrok: true }));
    expect(readHub.mock.calls[0]![0].signal).toBeInstanceOf(AbortSignal);
    const codex = getPlanUsageSnapshot()!.providers.find((entry) => entry.id === 'codex')!;
    const hubAccount = codex.accounts.find((entry) => entry.key.startsWith(`codex:hub:${HUB_ID}:`))!;
    expect(hubAccount).toMatchObject({ routingRank: null, isNative: false, status: 'ok', source: 'hub', email: null });
    // No native Codex login: the hub account is the active one, so the widget shows Codex.
    expect(codex.activeAccountKey).toBe(hubAccount.key);
    expect(hubAccount.key).not.toContain('@');
    expect(hubAccount.label.startsWith('Home hub · ')).toBe(true);
    expect(hubAccount.label).not.toContain('@');
    // The local pool unit publishes its own (empty) snapshot; the hub's accounts never reach routing.
    expect(applyPoolRouting).not.toHaveBeenCalled();
    expect(setPoolSnapshot.mock.calls.every(([snapshot]) => (snapshot as PoolSnapshot).accounts.length === 0)).toBe(true);
    expect(setAccountPriority).not.toHaveBeenCalled();
    expect(getPlanUsageSourceStatus(HUB_ID)).toEqual({ status: 'ok', error: null, accounts: 1 });
  });

  it('keys an unmasked hub account by provider, source and file, and lists Grok and other providers', async () => {
    const { h } = hubHarness(async () => snapshotOf([
      poolAccount({ name: 'codex-a.json' }),
      poolAccount({ name: 'xai-a.json', provider: 'xai', plan: null }),
      poolAccount({ name: 'gemini-a.json', provider: 'gemini', usageRead: false, usage: null }),
    ]));
    await start(h);
    const snapshot = getPlanUsageSnapshot()!;
    expect(account(snapshot, `codex:hub:${HUB_ID}:codex-a.json`).label).toBe('Home hub · codex-a');
    expect(snapshot.providers.find((entry) => entry.id === 'grok')!.accounts.map((entry) => entry.key)).toContain(`grok:hub:${HUB_ID}:xai-a.json`);
    expect(account(snapshot, `gemini:hub:${HUB_ID}:gemini-a.json`)).toMatchObject({
      status: 'unavailable', error: 'Usage is not read for this account type',
    });
    expect(snapshot.providers.find((entry) => entry.id === `hub:${HUB_ID}`)!.name).toBe('Home hub');
    expect(JSON.stringify(snapshot)).not.toContain('hub.example.ts.net');
  });

  it('never starts a second read of a hub while the first is still running, and aborts it at the cap', async () => {
    let signal: AbortSignal | undefined;
    const { h, readHub } = hubHarness((options) => {
      signal = options.signal;
      return new Promise<PoolSnapshot>(() => {});
    });
    await start(h);
    expect(readHub).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signal!.aborted).toBe(true);
    expect(getPlanUsageSourceStatus(HUB_ID)).toMatchObject({ status: 'error' });
    // The first read never settles: the retry after backoff refuses to overlap it.
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(readHub).toHaveBeenCalledTimes(1);
    expect(getPlanUsageSourceStatus(HUB_ID)).toMatchObject({ status: 'error', error: 'Hub unreachable' });
  });

  it('lists at most 50 hub accounts', async () => {
    const accounts = Array.from({ length: 60 }, (_, i) => poolAccount({ name: `codex-${i}.json` }));
    const { h } = hubHarness(async () => snapshotOf(accounts));
    await start(h);
    const codex = getPlanUsageSnapshot()!.providers.find((entry) => entry.id === 'codex')!;
    expect(codex.accounts.filter((entry) => entry.key.includes(':hub:'))).toHaveLength(50);
  });

  it('reports a rejected management key', async () => {
    const { h } = hubHarness(async () => ({ checkedAt: new Date(T0).toISOString(), managementAvailable: false, accounts: [], managementError: 'rejected' }));
    await start(h);
    expect(getPlanUsageSourceStatus(HUB_ID)).toEqual({ status: 'error', error: 'Hub management key rejected', accounts: 0 });
  });

  it('reads nothing without a stored key', async () => {
    const { h, readHub } = hubHarness(async () => snapshotOf([]), null);
    await start(h);
    expect(readHub).not.toHaveBeenCalled();
    expect(getPlanUsageSourceStatus(HUB_ID)).toMatchObject({ status: 'error', error: 'Hub management key rejected' });
  });

  it('keeps the last good readings when the hub becomes unreachable', async () => {
    let up = true;
    const { h } = hubHarness(async () => (up
      ? snapshotOf([poolAccount({ name: 'codex-a.json' })])
      : { checkedAt: new Date(T0).toISOString(), managementAvailable: false, accounts: [], managementError: 'unreachable' }));
    await start(h);
    up = false;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(getPlanUsageSourceStatus(HUB_ID)).toMatchObject({ status: 'error', error: 'Hub unreachable' });
    expect(account(getPlanUsageSnapshot(), `codex:hub:${HUB_ID}:codex-a.json`)).toMatchObject({ stale: true, error: 'Hub unreachable' });
  });
});

describe('claude-access-off marker writer', () => {
  let home: string;
  const originalHome = process.env['OVERDECK_HOME'];

  beforeEach(() => {
    vi.useRealTimers();
    home = mkdtempSync(join(tmpdir(), 'plan-usage-marker-'));
    process.env['OVERDECK_HOME'] = home;
  });

  afterEach(() => {
    if (originalHome === undefined) delete process.env['OVERDECK_HOME'];
    else process.env['OVERDECK_HOME'] = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('writes and removes ~/.overdeck/cache/plan-usage/claude-access-off', async () => {
    const marker = join(home, 'cache', 'plan-usage', CLAUDE_ACCESS_OFF_MARKER);
    await defaultCollectorDeps.setClaudeAccessMarker(true);
    expect(existsSync(marker)).toBe(true);
    await defaultCollectorDeps.setClaudeAccessMarker(false);
    expect(existsSync(marker)).toBe(false);
  });
});
