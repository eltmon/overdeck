/**
 * PAN-7440: two lives of the plan-usage service on one kept file. The second one
 * publishes what the first one read, and reads each unit when it is due.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PlanUsageAccount, PlanUsageSnapshot } from '@overdeck/contracts';

import type { PoolAccount, PoolSnapshot } from '../../../../lib/cliproxy-pool.js';
import { flushKeptAnswers, KeptAnswers } from '../../../../lib/kept-answers.js';
import { SourceReadError, type CollectedAccount } from '../../../../lib/plan-usage/collector.js';
import type { PlanUsageConfig } from '../../../../lib/plan-usage/config.js';
import { setKeptStarts } from '../kept-starts.js';
import { getPlanUsageSourceStatus } from '../plan-usage-collectors.js';
import { getPlanUsageAccountEmails, getPlanUsageSnapshot, notePlanUsageInterest, refreshPlanUsage, resetPlanUsageServiceForTests, startPlanUsageService, type PlanUsageServiceDeps } from '../plan-usage-service.js';

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const FAR = '2026-12-12T12:00:00.000Z';
const HUB = 'https://hub.example.ts.net:8318';
const SECRETS = ['claude-access-token', 'codex-access-token', 'hub-management-key', 'kimi-api-key', 'hub.example'];

const windows = (usedPercent: number) => [{
  id: 'weekly', kind: 'weekly' as const, label: 'Weekly', shortLabel: 'Wk', usedPercent, resetsAt: FAR, windowMinutes: 10080, modelScope: null, limitReached: false,
}];
const poolAccount = (name: string, over: Partial<PoolAccount> = {}): PoolAccount => ({
  name, authIndex: '1', provider: 'claude', email: `${name}@example.com`, plan: 'Max 20x', disabled: false, priority: 2, windows: [], weeklyResetsAt: FAR,
  exhausted: false, usage: { windows: windows(12), credits: null, breakdown: [], resetCredits: null }, error: null, usageRead: true, ...over,
});
const answer = (body: unknown) => ({ status: 200, retryAfterSec: null as number | null, body });
const CLAUDE = { five_hour: { utilization: 40, resets_at: FAR }, seven_day: { utilization: 20, resets_at: FAR } };
const CODEX = { plan_type: 'pro', rate_limit: { primary_window: { used_percent: 61, limit_window_seconds: 18000, reset_at: Date.parse(FAR) / 1000 }, secondary_window: null } };

describe('plan usage over a restart (PAN-7440)', () => {
  let home: string;
  let path: string;
  let config: PlanUsageConfig;
  let claudeEmail: string | null;
  let codexAccount: string | null;
  let claude: () => { status: number; retryAfterSec: number | null; body: unknown };
  let kimi: () => CollectedAccount[];
  let hub: () => PoolAccount[];
  let pool: PoolSnapshot;
  let reads: string[];
  let emitted: PlanUsageSnapshot[];
  let routed: PoolSnapshot[];

  const kimiAccount = (over: Partial<CollectedAccount> = {}): CollectedAccount => ({
    key: 'kimi:key', label: 'Key', email: null, plan: 'Plan', status: 'ok', error: null, source: 'api', windows: windows(33), credits: null, ...over,
  });

  const deps = (): PlanUsageServiceDeps => ({
    now: () => Date.now(),
    emit: (snapshot) => { emitted.push(snapshot); },
    readConfig: () => config,
    readClaudeToken: async () => (claudeEmail === null ? null : { accessToken: 'claude-access-token', subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x', expiresAt: null }),
    readClaudeEmail: async () => claudeEmail,
    fetchClaude: async () => { reads.push('claude'); return claude(); },
    readCodexToken: async () => (codexAccount === null ? null : { mode: 'oauth', accessToken: 'codex-access-token', accountId: codexAccount, email: 'codex@example.com' }),
    fetchCodex: async () => { reads.push('codex'); return answer(CODEX); },
    readPool: async () => { reads.push('pool'); return pool; },
    listPoolAccounts: async () => ({ managementAvailable: pool.managementAvailable, accounts: pool.accounts }),
    applyPoolRouting: async (snapshot) => snapshot,
    setPoolSnapshot: (snapshot) => { routed.push(snapshot); },
    hasActiveWork: async () => true,
    readLiveRollouts: async () => null,
    listLiveDrops: async () => [],
    writeClaudeCache: async () => {},
    fixturePath: () => undefined,
    readFile: async () => '',
    collectors: [{ id: 'kimi', collect: async (ctx) => { reads.push('collector:kimi'); await ctx.readCredential('kimi'); return kimi(); } }],
    collectorIo: { fetch: async () => { throw new Error('no network'); }, readCredential: async () => 'kimi-api-key', execFile: async () => { throw new Error('no processes'); }, resolveBinary: async () => null, home: '/nonexistent-home' },
    sourcePollers: { hub: async () => {
      reads.push('hub');
      return hub().map((entry) => ({ key: `claude:hub:3f9c2a1b:${entry.name}`, label: `Home · ${entry.name}`, email: entry.email, plan: 'Max', status: 'ok', error: null, source: 'hub', windows: windows(55), credits: null, provider: 'claude' }));
    } },
    routedProviders: () => [],
    setClaudeAccessMarker: async () => {},
  });

  async function startLife(): Promise<void> {
    setKeptStarts(new KeptAnswers('starts', { path }));
    reads = [];
    emitted = [];
    routed = [];
    startPlanUsageService(deps());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
  }
  async function restart(offMs: number, whileOff: () => void = () => {}): Promise<void> {
    await flushKeptAnswers();
    resetPlanUsageServiceForTests();
    whileOff();
    await vi.advanceTimersByTimeAsync(offMs);
    await startLife();
  }
  const accounts = (snapshot: PlanUsageSnapshot | null): PlanUsageAccount[] => snapshot!.providers.flatMap((provider) => provider.accounts);
  const account = (snapshot: PlanUsageSnapshot | null, key: string) => accounts(snapshot).find((entry) => entry.key === key);
  const ALL = ['claude', 'codex', 'collector:kimi', 'hub', 'pool'];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    home = mkdtempSync(join(tmpdir(), 'pan-7440-usage-'));
    path = join(home, 'kept-starts.json');
    config = { claudePolling: true, refreshMinutes: 5, zaiSite: 'z.ai', access: { kimi: 'allowed' }, sources: [{ id: '3f9c2a1b', kind: 'hub', url: HUB, label: 'Home' }], warnPercent: 80, notify: true, autoContinue: true, snoozeLimited: false, fallbackModel: null, idleCompaction: 'on_return', preferredAccounts: { claude: null, codex: null }, modelPrices: {} };
    claudeEmail = 'Someone@example.com';
    codexAccount = 'acct-1';
    claude = () => answer(CLAUDE);
    kimi = () => [kimiAccount()];
    hub = () => [poolAccount('far')];
    // The first one is the native Claude login again, so it lends that one its rank.
    pool = { checkedAt: new Date(T0).toISOString(), managementAvailable: true, accounts: [poolAccount('me', { email: 'someone@example.com', priority: 5 }), poolAccount('work')] };
    resetPlanUsageServiceForTests();
    await startLife();
  });

  afterEach(async () => {
    resetPlanUsageServiceForTests();
    await flushKeptAnswers();
    setKeptStarts(null);
    vi.useRealTimers();
    rmSync(home, { recursive: true, force: true });
  });

  it('reads nothing a minute later, also when a page opens, and publishes the same readings first', async () => {
    expect([...reads].sort()).toEqual(ALL);
    const before = getPlanUsageSnapshot();
    const emails = getPlanUsageAccountEmails();
    expect(account(before, 'claude:native')).toMatchObject({ status: 'ok', routingRank: 1, checkedAt: new Date(T0).toISOString() });
    expect(account(before, 'claude:pool:work')).toMatchObject({ status: 'ok', routingRank: 2 });

    await restart(MIN);
    await refreshPlanUsage({ manual: true, minAgeMs: 5 * MIN });
    expect(reads).toEqual([]);
    expect(emitted[0]!.providers).toEqual(before!.providers);
    expect(getPlanUsageAccountEmails()).toEqual(emails);
    expect(routed.map((snapshot) => snapshot.accounts.map(({ name }) => name))).toEqual([['me', 'work']]);
    expect(getPlanUsageSourceStatus('3f9c2a1b')).toEqual({ status: 'ok', error: null, accounts: 1 });

    await vi.advanceTimersByTimeAsync(4 * MIN - 1);
    expect(reads).toEqual([]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect([...reads].sort()).toEqual(ALL);
  });

  it('reads each unit exactly once when the interval has passed, although nobody looks', async () => {
    await restart(HOUR);
    expect([...reads].sort()).toEqual(ALL);
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(reads).toHaveLength(ALL.length);
  });

  it('a shorter refresh interval counts at the start', async () => {
    config = { ...config, refreshMinutes: 15 };
    await restart(6 * MIN);
    expect([...reads].sort()).toEqual(ALL);
    await restart(6 * MIN);
    expect(reads).toEqual([]);
    await restart(MIN, () => { config = { ...config, refreshMinutes: 5 }; });
    expect([...reads].sort()).toEqual(ALL);
  });

  it('a Retry-After and the long wait of a refused login survive', async () => {
    claude = () => ({ status: 429, retryAfterSec: 3 * 3600, body: null });
    kimi = () => [kimiAccount({ status: 'error', error: 'Key rejected', httpStatus: 401, windows: [] })];
    await vi.advanceTimersByTimeAsync(5 * MIN); // Kimi is refused at 5:00, 5:30 and 6:30, and then parked for 6 hours
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(reads.filter((unit) => unit === 'collector:kimi')).toHaveLength(4);

    await restart(HOUR);
    await refreshPlanUsage({ manual: true });
    expect(reads.filter((unit) => unit === 'claude' || unit === 'collector:kimi')).toEqual([]);
    expect(account(getPlanUsageSnapshot(), 'claude:native')).toMatchObject({ status: 'error', error: 'Rate limited by Anthropic', stale: true });
    await vi.advanceTimersByTimeAsync(T0 + 5 * MIN + 3 * HOUR - 1 - Date.now());
    expect(reads).not.toContain('claude');
    await vi.advanceTimersByTimeAsync(16_000);
    expect(reads).toContain('claude');
    await vi.advanceTimersByTimeAsync(T0 + 6 * MIN + 6 * HOUR - Date.now());
    expect(reads).not.toContain('collector:kimi');
    await vi.advanceTimersByTimeAsync(MIN);
    expect(reads).toContain('collector:kimi');
  });

  it.each([
    ['another Claude login', 'claude:native', () => { claudeEmail = 'other@example.com'; }, true],
    ['no Claude login', 'claude:native', () => { claudeEmail = null; }, false],
    ['Claude usage access withdrawn', 'claude:native', () => { config = { ...config, access: { ...config.access, claude: 'denied' } }; }, false],
    ['another Codex account', 'codex:native', () => { codexAccount = 'acct-2'; }, true],
    ['no Codex login', 'codex:native', () => { codexAccount = null; }, false],
    ['Codex usage access withdrawn', 'codex:native', () => { config = { ...config, access: { ...config.access, codex: 'denied' } }; }, false],
  ])('%s: the old reading is not published', async (_case, key, whileOff, readsAgain) => {
    await restart(MIN, whileOff);
    expect(account(emitted[0]!, key)).toMatchObject({ windows: [], checkedAt: null, status: readsAgain ? 'fetching' : 'not_configured' });
    expect(reads.includes(key.split(':')[0]!)).toBe(readsAgain);
  });

  it('forgets a login that was withdrawn and a source that was removed while Overdeck ran', async () => {
    expect(readFile()).toBeNull();
    config = { ...config, access: { ...config.access, claude: 'denied' }, sources: [] };
    await vi.advanceTimersByTimeAsync(6 * MIN);
    await flushKeptAnswers();
    expect(Object.keys(readFile()!.entries)).toEqual(expect.arrayContaining(['usage:codex', 'usage:pool']));
    expect(Object.keys(readFile()!.entries)).not.toContain('usage:claude');
    expect(Object.keys(readFile()!.entries)).not.toContain('usage:hub:3f9c2a1b');
  });

  it('keeps a failed hub as failed, and asks CLIProxy again when it did not run', async () => {
    hub = () => { throw new SourceReadError('Hub management key rejected', 401); };
    pool = { ...pool, managementAvailable: false, accounts: [] };
    notePlanUsageInterest(); // with nobody looking, the pool is not read again
    await vi.advanceTimersByTimeAsync(5 * MIN);
    await restart(1_000);
    expect(getPlanUsageSourceStatus('3f9c2a1b')).toMatchObject({ status: 'error', error: 'Hub management key rejected' });
    expect(reads).toEqual(['pool']);
  });

  it('writes no token, key or address, with mode 0600', async () => {
    await flushKeptAnswers();
    const text = readFileSync(path, 'utf-8');
    expect(text).toContain('usage:hub:3f9c2a1b');
    for (const secret of SECRETS) expect(text).not.toContain(secret);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('a value of another shape counts as not kept', async () => {
    await flushKeptAnswers();
    const file = readFile()!;
    for (const entry of Object.values(file.entries)) entry.value = { state: {}, records: 'none' };
    resetPlanUsageServiceForTests();
    writeFileSync(path, JSON.stringify(file));
    await startLife();
    expect([...reads].sort()).toEqual(ALL);
  });

  function readFile(): { entries: Record<string, { value: unknown }> } | null {
    try {
      return JSON.parse(readFileSync(path, 'utf-8')) as { entries: Record<string, { value: unknown }> };
    } catch {
      return null;
    }
  }
});
