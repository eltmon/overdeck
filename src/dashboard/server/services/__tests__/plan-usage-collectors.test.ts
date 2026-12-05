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

import { notConfigured, type CollectedAccount, type PlanUsageCollector } from '../../../../lib/plan-usage/collector.js';
import type { PlanUsageConfig } from '../../../../lib/plan-usage/config.js';
import { PLAN_USAGE_PROVIDER_TABLE, providerInfo, type UsageProviderId } from '../../../../lib/plan-usage/providers.js';
import { CLAUDE_ACCESS_OFF_MARKER, defaultCollectorDeps, type SourceAccount } from '../plan-usage-collectors.js';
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
  const config: PlanUsageConfig = { claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: {}, sources: [] };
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
