import { describe, expect, it } from 'vitest';

import { orderUsageProviders, routedUsageProviders, usageProviderOf } from '../provider-order.js';
import { PLAN_USAGE_PROVIDER_TABLE } from '../providers.js';

// PAN-6055 WI-18: routed providers first (D-9).

const ALL = PLAN_USAGE_PROVIDER_TABLE.map((row) => row.id);

describe('routedUsageProviders', () => {
  it('names the providers of each role in role order', () => {
    const routed = routedUsageProviders({
      roles: { work: { model: 'kimi-k2.7-code' }, review: { model: 'gpt-5.5' } },
      workhorses: {},
    });
    expect(routed.slice(0, 2)).toEqual(['kimi', 'codex']);
  });

  it('maps a Gemini model to nothing', () => {
    const routed = routedUsageProviders({ roles: { work: { model: 'gemini-2.5-pro' } }, workhorses: {} });
    expect(routed).not.toContain('antigravity');
  });

  it('reads every entry of a percentage array, sub-role models and workhorse slots', () => {
    const routed = routedUsageProviders({
      roles: {
        work: { model: [{ model: 'gpt-5.5', weight: 50 }, { model: 'kimi-k2.7-code', weight: 50 }] },
        review: { model: 'workhorse:mid', sub: { security: { model: 'MiniMax-M2' } } },
      },
      workhorses: { mid: 'claude-opus-5-5' },
    });
    expect(routed.slice(0, 4)).toEqual(['codex', 'kimi', 'claude', 'minimax']);
  });

  it('skips a ref that does not resolve', () => {
    expect(() => routedUsageProviders({ roles: { work: { model: 'workhorse:cheap' } }, workhorses: {} })).not.toThrow();
  });
});

describe('orderUsageProviders', () => {
  it('puts routed providers first, then the FR-7 order without them', () => {
    const ordered = orderUsageProviders(ALL, ['kimi', 'codex']);
    expect(ordered).toEqual(['kimi', 'codex', ...ALL.filter((id) => id !== 'kimi' && id !== 'codex')]);
  });

  it('keeps HTTP-source providers last in their given order', () => {
    const ordered = orderUsageProviders(['http:abc', ...ALL, 'http:def'], ['muse']);
    expect(ordered[0]).toBe('muse');
    expect(ordered.slice(-2)).toEqual(['http:abc', 'http:def']);
    expect(ordered).toHaveLength(14);
  });
});

describe('usageProviderOf', () => {
  it('counts the native Kimi Code ids against the Kimi plan, not as OpenRouter ids (PAN-8044)', () => {
    expect(usageProviderOf('kimi-code/k3.1-pro')).toBe('kimi');
    expect(usageProviderOf('k3.1-pro')).toBe('kimi');
    expect(usageProviderOf('moonshotai/kimi-k3')).toBeNull();
  });
});
