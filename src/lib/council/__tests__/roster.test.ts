/** PAN-7669 WI-2: which models a council asks, with fake settings, sign-ins and harnesses. */
import { describe, expect, it, vi } from 'vitest';

import type { RuntimeName } from '../../runtimes/types.js';
import { PROVIDERS } from '../../providers.js';
import { makerOf, resolveRoster, type RosterDeps } from '../roster.js';

const CLAUDE = 'claude-opus-5-5';
const GPT = 'gpt-5.6-sol';

function deps(input: {
  enabled: string[];
  keys?: string[];
  workhorses?: Record<string, string>;
  roles?: Record<string, unknown>;
  refuse?: Record<string, string>;
  signedIn?: boolean;
}) {
  const signedIn = input.signedIn ?? true;
  const resolveHarness = vi.fn(async ({ model }: { model: string }): Promise<RuntimeName> => {
    const refusal = input.refuse?.[makerOf(model)];
    if (refusal) throw new Error(refusal);
    return makerOf(model) === 'OpenAI' ? 'codex' : 'claude-code';
  });
  return {
    config: {
      enabledProviders: new Set(input.enabled),
      apiKeys: Object.fromEntries((input.keys ?? []).map((name) => [name, 'key'])),
      workhorses: input.workhorses ?? { expensive: CLAUDE, mid: GPT, cheap: 'claude-haiku-5-5' },
      roles: input.roles ?? {},
    } as unknown as NonNullable<RosterDeps['config']>,
    claudeSignedIn: async () => signedIn,
    openaiSignedIn: async () => signedIn,
    googleReady: async () => signedIn,
    resolveHarness,
  };
}

const FIVE = { enabled: ['anthropic', 'openai', 'google', 'zai', 'minimax'], keys: ['zai', 'minimax'] };

describe('makerOf', () => {
  it('counts Claude through OpenRouter as Anthropic', async () => {
    expect(makerOf('anthropic/claude-opus-5')).toBe('Anthropic');
    const roster = await resolveRoster({}, deps({
      enabled: ['openrouter', 'openai'], keys: ['openrouter'], workhorses: { expensive: 'anthropic/claude-opus-5', mid: GPT },
    }));
    expect(roster.members.map(({ maker }) => maker).sort()).toEqual(['Anthropic', 'OpenAI']);
  });

  it('knows a maker by the model name, and falls back to the provider', () => {
    expect(['k3', 'qwen/qwen3.6-plus', 'openai/gpt-oss-120b', 'o3', 'muse-spark-1.3', 'ollama:llama3', 'ql-reason-70b', 'who-knows'].map(makerOf))
      .toEqual(['Moonshot AI', 'Alibaba', 'OpenAI', 'OpenAI', 'Meta', 'Meta', 'QuantumLlama', 'who-knows']);
  });
});

describe('resolveRoster', () => {
  it('takes three makers, those of the settings first', async () => {
    const roster = await resolveRoster({}, deps(FIVE));
    expect(roster.members.map(({ letter }) => letter)).toEqual(['A', 'B', 'C']);
    expect(new Set(roster.members.map(({ maker }) => maker)).size).toBe(3);
    expect(roster.members.slice(0, 2).map(({ model }) => model).sort()).toEqual([CLAUDE, GPT]);
    expect(roster.notices).toEqual([]);
  });

  it('honours two and five', async () => {
    expect((await resolveRoster({ count: 2 }, deps(FIVE))).members).toHaveLength(2);
    const five = await resolveRoster({ count: 5 }, deps(FIVE));
    expect(new Set(five.members.map(({ maker }) => maker))).toEqual(new Set(['Anthropic', 'OpenAI', 'Google', 'Z.AI', 'MiniMax']));
    for (const count of [1, 6, 2.5]) await expect(resolveRoster({ count }, deps(FIVE))).rejects.toThrow(/2 to 5 members/);
  });

  it('takes the strongest model of a maker, reads roles and sub-roles, and leaves out small models', async () => {
    const roster = await resolveRoster({ count: 2 }, deps({
      enabled: ['anthropic', 'zai', 'openai'], keys: ['zai'],
      workhorses: { expensive: 'claude-opus-4-6', cheap: 'claude-haiku-5-5' },
      roles: { plan: { model: 'workhorse:expensive', sub: { critic: { model: 'glm-5.3' }, other: { model: 'parent' } } }, work: { model: [{ model: CLAUDE, weight: 100 }] } },
    }));
    expect(roster.members.map(({ model }) => model).sort()).toEqual([CLAUDE, 'glm-5.3']);
    expect(roster.members.every(({ reason }) => reason.includes('in your settings'))).toBe(true);
  });

  it('falls back to the top slot and says so', async () => {
    const roster = await resolveRoster({}, deps({ enabled: ['anthropic', 'openai', 'zai'], keys: ['zai'] }));
    expect(roster.members[2]).toMatchObject({ maker: 'Z.AI', model: PROVIDERS.zai.tierModels!.opus });
    expect(roster.members[2]!.reason).toMatch(/your settings name no Z\.AI model, so this is the top model of Z\.AI/);
  });

  it('names a connected provider it knows no model for', async () => {
    const roster = await resolveRoster({}, deps({ enabled: ['anthropic', 'openai', 'openrouter'], keys: ['openrouter'] }));
    expect(roster.skipped).toContainEqual({ name: 'OpenRouter', reason: 'no model known; name one with --models' });
    expect(roster.notices).toEqual(['Only 2 makers are connected (Anthropic, OpenAI); the council goes on with 2.']);
  });

  it('goes on with one maker', async () => {
    const roster = await resolveRoster({}, deps({ enabled: ['anthropic'] }));
    expect(roster.members).toHaveLength(1);
    expect(roster.notices).toEqual(['Only Anthropic is connected, so this council has one member and nothing to compare.']);
  });

  it('fails with none', async () => {
    await expect(resolveRoster({}, deps({ ...FIVE, keys: [], signedIn: false }))).rejects.toThrow(/No connected model[\s\S]*not signed in/);
  });

  it('skips a maker whose harness is refused, and never passes a harness', async () => {
    const input = deps({ ...FIVE, workhorses: { expensive: CLAUDE, mid: GPT, cheap: 'gemini-3.1-pro-preview' }, refuse: { Google: 'Gemini runs only on Antigravity.' } });
    const roster = await resolveRoster({}, input);
    expect(roster.members).toHaveLength(3);
    expect(roster.members.map(({ maker }) => maker)).not.toContain('Google');
    expect(roster.skipped).toContainEqual({ name: 'Google (gemini-3.1-pro-preview)', reason: 'Gemini runs only on Antigravity.' });
    for (const [call] of input.resolveHarness.mock.calls) expect(Object.keys(call)).toEqual(['model']);
  });

  it('takes the named models, also two of one maker', async () => {
    const roster = await resolveRoster({ models: [CLAUDE, 'claude-sonnet-5-5'] }, deps(FIVE));
    expect(roster.members.map(({ model }) => model)).toEqual([CLAUDE, 'claude-sonnet-5-5']);
    expect(roster.notices).toEqual([expect.stringContaining('More than one member is made by Anthropic')]);
  });

  it('rejects one or six named models, and one that is not connected', async () => {
    await expect(resolveRoster({ models: [CLAUDE] }, deps(FIVE))).rejects.toThrow('--models names 1');
    await expect(resolveRoster({ models: Array(6).fill(CLAUDE) }, deps(FIVE))).rejects.toThrow('--models names 6');
    await expect(resolveRoster({ models: [CLAUDE, 'k3'] }, deps(FIVE))).rejects.toThrow(/k3 cannot join the council: Kimi .* turned off/);
    await expect(resolveRoster({ models: [CLAUDE, 'no-such-model'] }, deps(FIVE))).rejects.toThrow(/no-such-model cannot join/);
  });
});
