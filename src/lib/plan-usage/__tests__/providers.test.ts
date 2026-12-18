import { describe, expect, it, vi } from 'vitest';

vi.mock('../config-keys.js', () => ({ configApiKey: () => null }));

import { isoFromEpochOrIso, percentOf, windowFromDuration } from '../collector.js';
import { PLAN_USAGE_COLLECTORS } from '../collectors.js';
import { PLAN_USAGE_PROVIDERS } from '../plan-capacity.js';
import { PLAN_USAGE_PROVIDER_TABLE, providerInfo } from '../providers.js';
import { fakeContext } from './helpers/collector-context.js';

const FR7_ORDER = [
  'claude', 'codex', 'kimi', 'grok', 'zai', 'opencode-go',
  'cursor', 'copilot', 'minimax', 'deepseek', 'antigravity', 'muse',
];

describe('PLAN_USAGE_PROVIDER_TABLE', () => {
  it('lists twelve unique providers in the FR-7 order', () => {
    const ids = PLAN_USAGE_PROVIDER_TABLE.map((row) => row.id);
    expect(ids).toEqual(FR7_ORDER);
    expect(new Set(ids).size).toBe(12);
  });

  it('asks before reading providers Overdeck does not launch', () => {
    const ask = PLAN_USAGE_PROVIDER_TABLE.filter((row) => row.defaultAccess === 'ask');
    expect(ask.map((row) => row.id).sort()).toEqual(['copilot', 'cursor', 'deepseek']);
    for (const row of ask) expect(row.launchedByOverdeck).toBe(false);
  });

  it('runs agy for Antigravity without asking (PAN-6434 D9)', () => {
    expect(providerInfo('antigravity').localRead).toBe(true);
    expect(providerInfo('antigravity').reads).toBe('Runs agy login --status and agy usage');
    expect(providerInfo('antigravity').defaultAccess).toBe('allowed');
  });

  it('keeps the S1 provider facts in the derived PLAN_USAGE_PROVIDERS', () => {
    expect(PLAN_USAGE_PROVIDERS.slice(0, 2)).toEqual([
      { id: 'claude', name: 'Claude', manageUsageUrl: 'https://claude.ai/settings/usage', source: 'inferred' },
      { id: 'codex', name: 'Codex', manageUsageUrl: 'https://chatgpt.com/#settings/Usage', source: 'published' },
    ]);
    expect(PLAN_USAGE_PROVIDERS).toHaveLength(12);
  });
});

describe('collector helpers', () => {
  it('percentOf accepts numeric strings and refuses a zero limit', () => {
    expect(percentOf('37', '100')).toBe(37);
    expect(percentOf(5, 0)).toBeNull();
    expect(percentOf(150, 100)).toBe(100);
    expect(percentOf('x', 100)).toBeNull();
  });

  it('isoFromEpochOrIso reads epoch seconds, epoch milliseconds and ISO alike', () => {
    const fromSeconds = isoFromEpochOrIso(1783091462);
    expect(fromSeconds).toBe(isoFromEpochOrIso(1783091462000));
    expect(fromSeconds).toBe(new Date(1783091462000).toISOString());
    expect(isoFromEpochOrIso('1783091462')).toBe(fromSeconds);
    expect(isoFromEpochOrIso(fromSeconds)).toBe(fromSeconds);
    expect(isoFromEpochOrIso('soon')).toBeNull();
    expect(isoFromEpochOrIso(null)).toBeNull();
  });

  it('windowFromDuration picks the kind from the length', () => {
    expect(windowFromDuration('session', '5-hour', '5h', 12, null, 300).kind).toBe('session');
    expect(windowFromDuration('weekly', 'Weekly', 'Wk', 12, null, 10080).kind).toBe('weekly');
    expect(windowFromDuration('monthly', 'Monthly', 'Mo', 12, null, 43200).kind).toBe('monthly');
    expect(windowFromDuration('pool:x', 'Tokens', 'Tok', 12, null, 60).kind).toBe('pool');
    expect(windowFromDuration('pool:x', 'Tokens', 'Tok', 100, null, null)).toMatchObject({ kind: 'pool', limitReached: true });
  });
});

describe('PLAN_USAGE_COLLECTORS', () => {
  it('lists the ten S2 collectors in the FR-7 order', () => {
    expect(PLAN_USAGE_COLLECTORS.map((collector) => collector.id)).toEqual(FR7_ORDER.slice(2));
  });

  it('with nothing set up, each reports one not_configured <id>:native account and sends nothing', async () => {
    for (const collector of PLAN_USAGE_COLLECTORS) {
      const ctx = fakeContext();
      const accounts = await collector.collect(ctx);
      expect(accounts).toHaveLength(1);
      expect(accounts[0]).toMatchObject({ key: `${collector.id}:native`, status: 'not_configured', error: null });
      expect(ctx.fetch).not.toHaveBeenCalled();
      expect(ctx.execFile).not.toHaveBeenCalled();
    }
  });
});
