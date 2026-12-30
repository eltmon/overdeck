import { beforeEach, describe, expect, it, vi } from 'vitest';

const routing = vi.hoisted(() => ({ apiKey: 'sk-kimi-test' }));

vi.mock('../config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: (...args: Parameters<typeof actual.loadConfigSync>) => {
      const result = actual.loadConfigSync(...args);
      return { ...result, config: { ...result.config, apiKeys: { ...result.config.apiKeys, kimi: routing.apiKey } } };
    },
  };
});

import { getAgentRuntimeBaseCommand, getRoleRuntimeBaseCommand } from '../agents/runtime-command.js';
import { generateLauncherScript } from '../launcher-generator.js';
import { KIMI_CODING_BASE_URL, KIMI_PLATFORM_BASE_URL, PROVIDERS, getProviderEnv, resolveKimiModelForEndpoint } from '../providers.js';

describe('Claude Code routing of a retired K2 id (PAN-8044)', () => {
  beforeEach(() => {
    delete process.env.OVERDECK_TEST_HARNESS_COMMAND;
  });

  it.each([
    ['sk-kimi-test', 'k3.1-pro', 'k3.2-flash', KIMI_CODING_BASE_URL],
    ['sk-platform-test', 'kimi-k3.1-pro', 'kimi-k3.2-flash', KIMI_PLATFORM_BASE_URL],
  ])('uses the correct main and tier IDs for %s', async (apiKey, wireModel, smallModel, endpoint) => {
    routing.apiKey = apiKey;
    const env = getProviderEnv(PROVIDERS.kimi, apiKey, 'claude-code');
    expect(env.ANTHROPIC_BASE_URL).toBe(endpoint);
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe(wireModel);
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(wireModel);
    for (const key of ['ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
      expect(env[key]).toBe(smallModel);
    }
    const baseCommand = await getAgentRuntimeBaseCommand('kimi-k2.7-code');
    expect(baseCommand).toContain(`--model '${wireModel}'`);
    const roleCommand = await getRoleRuntimeBaseCommand('kimi-k2.7-code', 'agent-test', 'review', 'claude-code', 'supervisor');
    expect(roleCommand).toContain(`--model '${wireModel}'`);
    for (const spawnMode of [undefined, 'conversation'] as const) {
      const script = generateLauncherScript({
        role: 'work', workingDir: '/workspace', harness: 'claude-code',
        model: 'kimi-k2.7-code', baseCommand, spawnMode,
      });
      const launchedIds = [...script.matchAll(/--model '([^']+)'/g)].map((match) => match[1]);
      expect(launchedIds.length).toBeGreaterThan(0);
      expect(launchedIds.every((model) => model === wireModel)).toBe(true);
    }
  });

  it('does not translate other model IDs or unrelated endpoints', () => {
    expect(resolveKimiModelForEndpoint('k3', `${KIMI_CODING_BASE_URL}/`)).toBe('k3-256k');
    expect(resolveKimiModelForEndpoint('k3', 'https://another.example/coding')).toBe('k3');
    expect(resolveKimiModelForEndpoint('kimi-for-coding', KIMI_CODING_BASE_URL)).toBe('kimi-for-coding');
  });

  it('keeps non-Claude harness IDs in their own catalog', async () => {
    routing.apiKey = 'sk-kimi-test';
    expect(await getAgentRuntimeBaseCommand('kimi-k2.7-code', undefined, undefined, 'ohmypi'))
      .toContain("--model 'k3.1-pro'");
    const script = generateLauncherScript({
      role: 'work', workingDir: '/workspace', harness: 'kimi-code',
      kimiCodeModel: 'kimi-k2.7-code',
    });
    expect(script).toContain("kimi -m 'kimi-code/k3.1-pro'");
  });
});

describe('Claude Code K3.1 and K3.2 endpoint routing', () => {
  beforeEach(() => {
    delete process.env.OVERDECK_TEST_HARNESS_COMMAND;
  });

  it.each([
    ['sk-kimi-test', 'k3.1-pro', 'k3.1-pro'],
    ['sk-platform-test', 'k3.1-pro', 'kimi-k3.1-pro'],
    ['sk-kimi-test', 'k3.1-pro-highspeed', 'k3.1-pro-highspeed'],
    ['sk-platform-test', 'k3.1-pro-highspeed', 'kimi-k3.1-pro-highspeed'],
    ['sk-kimi-test', 'k3.2-flash', 'k3.2-flash'],
    ['sk-platform-test', 'k3.2-flash', 'kimi-k3.2-flash'],
  ])('resolves %s + %s to the wire id %s', async (apiKey, canonical, wire) => {
    routing.apiKey = apiKey;
    const baseCommand = await getAgentRuntimeBaseCommand(canonical);
    expect(baseCommand).toContain(`--model '${wire}'`);
    const script = generateLauncherScript({
      role: 'work', workingDir: '/workspace', harness: 'claude-code', model: canonical, baseCommand,
    });
    const launchedIds = [...script.matchAll(/--model '([^']+)'/g)].map((match) => match[1]);
    expect(launchedIds.length).toBeGreaterThan(0);
    expect(launchedIds.every((model) => model === wire)).toBe(true);
  });
});
