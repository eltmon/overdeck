import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockLoadYamlConfig,
  mockGetProviderForModel,
  mockGetProviderEnv,
  mockOpenAIAuthStatus,
  CLIENT_KEY,
} = vi.hoisted(() => ({
  CLIENT_KEY: ['routing', 'client', 'key'].join('-'),
  mockLoadYamlConfig: vi.fn(),
  mockGetProviderForModel: vi.fn(),
  mockGetProviderEnv: vi.fn(),
  mockOpenAIAuthStatus: vi.fn(),
}));

vi.mock('../../src/lib/config-yaml.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/config-yaml.js')>();
  return {
    ...actual,
    loadConfigSync: mockLoadYamlConfig,
  };
});

vi.mock('../../src/lib/providers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/lib/providers.js')>();
  return {
    ...actual,
    getProviderForModel: mockGetProviderForModel,
    getProviderEnv: mockGetProviderEnv,
  };
});

vi.mock('../../src/lib/openai-auth.js', () => ({
  getOpenAIAuthStatus: async (...args: unknown[]) => mockOpenAIAuthStatus(...args),
  readCodexAuthApiKey: async () => null,
}));

vi.mock('../../src/lib/cliproxy.js', () => ({
  CLIPROXY_BASE_URL: 'http://127.0.0.1:8317',
  getCliproxyClientEnv: async () => ({
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
    ANTHROPIC_AUTH_TOKEN: CLIENT_KEY,
  }),
  startCliproxy: vi.fn(),
}));

import { generateLauncherScript } from '../../src/lib/launcher-generator.js';
import { PROVIDERS } from '../../src/lib/providers.js';
import { buildSpawnEnvForModel, getProviderAuthMode, getProviderEnvForModel, getAgentRuntimeBaseCommand, getProviderExportsForModel, roleAgentDefinitionPath } from '../../src/lib/agents.js';

describe('agents auth routing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('OPENAI_API_KEY', '');

    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: {},
        providerAuth: {},
        // Pin bypass so command-shape assertions remain explicit; Auto-mode
        // invariants are covered in permission-mode-leak.test.ts.
        claude: { permissionMode: 'bypass' },
      },
    });

    mockGetProviderForModel.mockImplementation((model: string) => {
      if (model.startsWith('gpt-') || model === 'o3' || model === 'o4-mini') {
        return { name: 'openai', displayName: 'OpenAI', compatibility: 'direct', authType: 'static' };
      }
      if (model.startsWith('minimax-')) {
        return { name: 'minimax', displayName: 'MiniMax', compatibility: 'direct', authType: 'static' };
      }
      if (model.startsWith('kimi-') || model === 'k3' || model === 'k3[1m]') {
        return { name: 'kimi', displayName: 'Kimi', compatibility: 'direct', authType: 'static' };
      }
      if (model.startsWith('glm-')) {
        return { name: 'zai', displayName: 'Z.AI', compatibility: 'direct', authType: 'static' };
      }
      if (model.startsWith('gemini-')) {
        return { name: 'google', displayName: 'Google (Gemini)', compatibility: 'direct', authType: 'static' };
      }
      if (model.startsWith('mimo-')) {
        return { name: 'mimo', displayName: 'MiMo', compatibility: 'direct', authType: 'static' };
      }
      if (model.includes('/')) {
        return { name: 'openrouter', displayName: 'OpenRouter', compatibility: 'direct', authType: 'static' };
      }
      return { name: 'anthropic', displayName: 'Anthropic', compatibility: 'direct', authType: 'env' };
    });

    mockGetProviderEnv.mockImplementation((_provider, authToken: string) => ({
      AUTH_TOKEN: authToken,
    }));
  });

  it('routes GPT models through the local cliproxy sidecar when Codex subscription login is active', async () => {
    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: { openai: 'sk-test-123' },
        providerAuth: {},
      },
    });
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

    const env = await getProviderEnvForModel('gpt-5.4');

    // Subscription path bypasses provider-native env construction entirely
    // and instead injects ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN pointing
    // at the local CLIProxyAPI sidecar.
    expect(mockGetProviderEnv).not.toHaveBeenCalled();
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317',
      ANTHROPIC_AUTH_TOKEN: CLIENT_KEY,
    });
  });

  it('uses an OpenAI API key for the direct tools only (PAN-8474)', async () => {
    const key = ['sk', 'auth', 'routing'].join('-');
    mockLoadYamlConfig.mockReturnValue({ config: { apiKeys: { openai: key }, providerAuth: {} } });
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: false });

    await expect(getProviderAuthMode('gpt-5.4')).resolves.toBe('api-key');
    await expect(getProviderEnvForModel('gpt-5.4')).rejects.toThrow('Claude Code runs OpenAI models only with a ChatGPT subscription sign-in');
    expect(await getProviderExportsForModel('gpt-5.4', 'codex')).not.toContain(key);
    for (const harness of ['pi', 'ohmypi'] as const) {
      expect(await getProviderExportsForModel('gpt-5.4', harness)).toContain(`export OPENAI_API_KEY='${key}'`);
    }
    expect(mockGetProviderEnv).not.toHaveBeenCalled();
  });

  it('takes the key for a model that ChatGPT no longer serves, although somebody is signed in (PAN-8474)', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });
    await expect(getProviderAuthMode('gpt-5.6-sol')).resolves.toBe('subscription');
    mockLoadYamlConfig.mockReturnValue({ config: { apiKeys: { openai: ['sk', 'x'].join('-') }, providerAuth: {} } });
    await expect(getProviderAuthMode('gpt-5.6-sol')).resolves.toBe('api-key');
    await expect(getProviderAuthMode('gpt-6.2-sol')).resolves.toBe('subscription');
  });

  it('keeps the configured fallback while there is neither a sign-in nor a key', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: false });
    await expect(getProviderAuthMode('gpt-5.4')).resolves.toBe('api-key');
    mockLoadYamlConfig.mockReturnValue({ config: { apiKeys: {}, providerAuth: { openai: 'subscription' } } });
    await expect(getProviderAuthMode('gpt-5.4')).resolves.toBe('subscription');
  });

  it('uses bare GPT model IDs when launching through CLIProxy subscription auth', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

    expect(await getAgentRuntimeBaseCommand('gpt-5.4')).toBe(
      "claude --permission-mode bypassPermissions --model 'gpt-5.4'"
    );
  });

  it('maps OpenAI -pro aliases to CLIProxy-supported model IDs', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

    expect(await getAgentRuntimeBaseCommand('gpt-5.4-pro')).toBe(
      "claude --permission-mode bypassPermissions --model 'gpt-5.4'"
    );
  });

  it('refuses Gemini env on every harness but Antigravity, also with a saved Google key (PAN-7431)', async () => {
    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: { google: 'google-test-key' },
        providerAuth: {},
      },
    });

    for (const harness of [undefined, 'claude-code', 'pi', 'ohmypi'] as const) {
      await expect(getProviderEnvForModel('gemini-4-argon', harness)).rejects.toMatchObject({
        name: 'GeminiHarnessError',
        message: 'Gemini models run only through Antigravity. Select the Antigravity harness.',
      });
    }
    expect(mockGetProviderEnv).not.toHaveBeenCalled();
    await expect(getProviderEnvForModel('gemini-4-argon', 'antigravity')).resolves.toEqual({});
  });

  it('refuses the spawn env of a Gemini one-shot, which has no harness (PAN-7431)', async () => {
    await expect(buildSpawnEnvForModel('gemini-4-argon')).rejects.toMatchObject({ name: 'GeminiHarnessError' });
  });

  it('launches MiniMax models directly with Claude Code', async () => {
    expect(await getAgentRuntimeBaseCommand('minimax-m2.7')).toBe(
      "claude --permission-mode bypassPermissions --model 'minimax-m2.7'"
    );
  });

  it.each([['kimi-k2.6', 'k3.1-pro'], ['k3', 'k3-256k'], ['k3[1m]', 'k3[1m]']])('launches Kimi model %s directly with Claude Code as %s', async (model, launched) => {
    expect(await getAgentRuntimeBaseCommand(model)).toBe(
      `claude --permission-mode bypassPermissions --model '${launched}'`
    );
  });

  it('launches Z.AI models directly with Claude Code', async () => {
    expect(await getAgentRuntimeBaseCommand('glm-4.7')).toBe(
      "claude --permission-mode bypassPermissions --model 'glm-4.7'"
    );
  });

  it('launches OpenRouter models directly with Claude Code and preserves slash model IDs', async () => {
    expect(await getAgentRuntimeBaseCommand('qwen/qwen3.6-plus:free')).toBe(
      "claude --permission-mode bypassPermissions --model 'qwen/qwen3.6-plus:free'"
    );
  });

  it('launches Mimo models directly with Claude Code', async () => {
    expect(await getAgentRuntimeBaseCommand('mimo-v2.6-flash')).toBe(
      "claude --permission-mode bypassPermissions --model 'mimo-v2.6-flash'"
    );
  });

  it('keeps role agent definition and --name for direct Kimi launches', async () => {
    const command = await getAgentRuntimeBaseCommand('kimi-k2.6', 'agent-pan-964', 'roles/work.md');

    expect(command).toMatch(/^claude --permission-mode bypassPermissions /);
    expect(command).toMatch(/--append-system-prompt-file '[^']*role-prompts\/work\.md'/);
    expect(command).toContain('--effort high');
    expect(command).toContain("--model 'k3.1-pro'");
    expect(command).toContain('--name agent-pan-964');
  });

  it('resolves role definition files from the package root when launched outside the overdeck repo', async () => {
    const originalCwd = process.cwd();
    const otherProject = mkdtempSync(join(tmpdir(), 'pan-other-project-'));
    try {
      process.chdir(otherProject);

      const command = await getAgentRuntimeBaseCommand('kimi-k2.6', 'agent-pan-2479', roleAgentDefinitionPath('work'));

      expect(command).not.toContain('--agent roles/work.md');
      expect(command).toMatch(/--append-system-prompt-file '[^']*role-prompts\/work\.md'/);
      expect(command).toContain('--effort high');
      expect(command).toContain('--name agent-pan-2479');
    } finally {
      process.chdir(originalCwd);
      rmSync(otherProject, { recursive: true, force: true });
    }
  });

  it('clears stale provider env before exporting Anthropic settings', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: false });

    expect(await getProviderExportsForModel('claude-sonnet-4-6')).toBe(
      [
        'unset ANTHROPIC_API_KEY',
        'unset ANTHROPIC_BASE_URL',
        'unset ANTHROPIC_AUTH_TOKEN',
        'unset ANTHROPIC_DEFAULT_HAIKU_MODEL',
        'unset ANTHROPIC_DEFAULT_OPUS_MODEL',
        'unset ANTHROPIC_DEFAULT_SONNET_MODEL',
        'unset ANTHROPIC_SMALL_FAST_MODEL',
        'unset CLAUDE_CODE_SUBAGENT_MODEL',
        'unset CLAUDE_CODE_AUTO_COMPACT_WINDOW',
        'unset CLAUDE_CODE_MAX_CONTEXT_TOKENS',
        'unset OPENAI_API_KEY',
        'unset GEMINI_API_KEY',
        'unset API_TIMEOUT_MS',
        'unset CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
        'unset KIMI_API_KEY',
        'unset MINIMAX_API_KEY',
        'unset ZAI_API_KEY',
        'unset MIMO_API_KEY',
        'unset XIAOMI_TOKEN_PLAN_SGP_API_KEY',
        'unset OPENROUTER_API_KEY',
        'unset NOUS_API_KEY',
        'unset DASHSCOPE_API_KEY',
        'unset XAI_API_KEY',
        'unset QUANTUMLLAMA_API_KEY',
        'unset "${!GATEWAY_@}"',
        '',
      ].join('\n')
    );
  });

  it('replaces stale Anthropic routing env with cliproxy exports for GPT subscription launches', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

    const result = await getProviderExportsForModel('gpt-5.4');
    expect(result).toContain('unset ANTHROPIC_API_KEY');
    expect(result).toContain("export ANTHROPIC_BASE_URL='http://127.0.0.1:8317'");
    expect(result).toContain(`export ANTHROPIC_AUTH_TOKEN='${CLIENT_KEY}'`);
  });

  // PAN-3388: bare ids pin to the 272K billing tier; [372k] variants opt into
  // the 372K long window.
  it.each(['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])(
    'applies the 272K billing-tier context policy to %s launchers and direct spawns',
    async (model) => {
      mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

      const providerExports = await getProviderExportsForModel(model);
      expect(providerExports).toContain('unset CLAUDE_CODE_MAX_CONTEXT_TOKENS');
      expect(providerExports).toContain('unset CLAUDE_CODE_AUTO_COMPACT_WINDOW');
      expect(providerExports).toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS="272000"');
      expect(providerExports).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="272000"');

      const launcher = generateLauncherScript({
        role: 'work',
        workingDir: '/workspace/project',
        providerExports,
        baseCommand: `claude --agent pan-work-agent --model '${model === 'k3' ? 'k3-256k' : model}'`,
      });
      expect(launcher).toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS="272000"');
      expect(launcher).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="272000"');

      const spawnEnv = await buildSpawnEnvForModel(model, {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '999999',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999',
      });
      expect(spawnEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('272000');
      expect(spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('272000');
    },
  );

  it.each(['gpt-5.6-sol[372k]', 'gpt-5.6-terra[372k]', 'gpt-5.6-luna[372k]'])(
    'applies the 372K long-context policy to %s launchers and direct spawns',
    async (model) => {
      mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

      const providerExports = await getProviderExportsForModel(model);
      expect(providerExports).toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS="372000"');
      expect(providerExports).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="372000"');

      const spawnEnv = await buildSpawnEnvForModel(model, {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '999999',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '999999',
      });
      expect(spawnEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('372000');
      expect(spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('372000');
    },
  );

  it('migrates a retired GPT selection to the pinned 272K budget', async () => {
    mockOpenAIAuthStatus.mockReturnValue({ loggedIn: true });

    const providerExports = await getProviderExportsForModel('gpt-5.5');
    expect(providerExports).toContain('unset CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    expect(providerExports).toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS="272000"');
    expect(providerExports).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="272000"');

    const spawnEnv = await buildSpawnEnvForModel('gpt-5.5', {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '372000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '372000',
    });
    expect(spawnEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('272000');
    expect(spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('272000');
  });

  it('exports the registry context window as Claude Code auto-compact window for the model a retired Kimi K2.7 runs as', async () => {
    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: { kimi: 'kimi-test-key' },
        providerAuth: {},
      },
    });

    const providerExports = await getProviderExportsForModel('kimi-k2.7-code');
    expect(providerExports).toContain('unset CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    expect(providerExports).toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS="1048576"');
    expect(providerExports).toContain('unset CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(providerExports).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="1048576"');

    const launcher = generateLauncherScript({
      role: 'work',
      workingDir: '/workspace/project',
      providerExports,
      baseCommand: "claude --agent pan-work-agent --model 'k3.1-pro'",
    });

    expect(launcher).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="1048576"');
    expect(launcher).toContain("set -m\nclaude --agent pan-work-agent --model 'k3.1-pro'");
  });

  it.each([
    ['k3', '262144'],
    ['k3[1m]', '1048576'],
  ])('exports both Claude Code context limits for %s', async (model, contextWindow) => {
    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: { kimi: 'kimi-test-key' },
        providerAuth: {},
      },
    });

    const providerExports = await getProviderExportsForModel(model);
    expect(providerExports).toContain('unset CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(providerExports).toContain('unset CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    expect(providerExports).toContain(`export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${contextWindow}"`);
    expect(providerExports).toContain(`export CLAUDE_CODE_MAX_CONTEXT_TOKENS="${contextWindow}"`);

    const launcher = generateLauncherScript({
      role: 'work',
      workingDir: '/workspace/project',
      providerExports,
      baseCommand: `claude --agent pan-work-agent --model '${model === 'k3' ? 'k3-256k' : model}'`,
    });

    expect(launcher).toContain(`export CLAUDE_CODE_AUTO_COMPACT_WINDOW="${contextWindow}"`);
    expect(launcher).toContain(`export CLAUDE_CODE_MAX_CONTEXT_TOKENS="${contextWindow}"`);
    expect(launcher).toContain(`set -m\nclaude --agent pan-work-agent --model '${model === 'k3' ? 'k3-256k' : model}'`);
  });

  it('sanitizes and sets both context limits for programmatic K3 spawns', async () => {
    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: { kimi: 'kimi-test-key' },
        providerAuth: {},
      },
    });

    const env = await buildSpawnEnvForModel('k3[1m]', {
      PATH: '/usr/bin',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '200000',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000',
    });

    expect(env).toMatchObject({
      PATH: '/usr/bin',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1048576',
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
    });
  });

  it('clears inherited Claude Code context overrides for Anthropic launchers and direct spawns', async () => {
    const providerExports = await getProviderExportsForModel('claude-sonnet-4-6');
    expect(providerExports).toContain('unset CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    expect(providerExports).toContain('unset CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(providerExports).not.toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS');
    expect(providerExports).not.toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW');

    const spawnEnv = await buildSpawnEnvForModel('claude-sonnet-4-6', {
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: '372000',
      CLAUDE_CODE_AUTO_COMPACT_WINDOW: '372000',
      KEEP_ME: 'yes',
    });
    expect(spawnEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(spawnEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(spawnEnv.KEEP_ME).toBe('yes');
  });

  // PAN-7458: the exported variable beats every Claude setting, so Anthropic
  // models get none and Claude Code's own compaction limit applies.
  it('exports no compaction window for any Anthropic model', async () => {
    expect(PROVIDERS.anthropic.models.length).toBeGreaterThan(0);

    for (const model of PROVIDERS.anthropic.models) {
      const providerExports = await getProviderExportsForModel(model);
      expect(providerExports, model).toContain('unset CLAUDE_CODE_AUTO_COMPACT_WINDOW\n');
      expect(providerExports, model).not.toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW');

      const spawnEnv = await buildSpawnEnvForModel(model, {});
      expect(spawnEnv, model).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    }
  });

  it('drops an inherited window for Anthropic models', async () => {
    const providerExports = await getProviderExportsForModel('claude-opus-5-5');
    const seenByClaude = execFileSync(
      'bash',
      ['-c', `${providerExports}printf '%s' "\${CLAUDE_CODE_AUTO_COMPACT_WINDOW-unset}"`],
      { env: { PATH: process.env.PATH, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' }, encoding: 'utf8' },
    );
    expect(seenByClaude).toBe('unset');

    const spawnEnv = await buildSpawnEnvForModel('claude-opus-5-5', { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000000' });
    expect(spawnEnv).not.toHaveProperty('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  it('a resumed conversation launches without the window', async () => {
    const launcher = generateLauncherScript({
      role: 'work',
      spawnMode: 'conversation',
      workingDir: '/workspace/project',
      providerExports: await getProviderExportsForModel('claude-opus-5-5'),
      baseCommand: "claude --model 'claude-opus-5-5'",
      resumeSessionId: 'sess-7458',
    });

    expect(launcher).toContain("--resume 'sess-7458'");
    expect(launcher).toContain('unset CLAUDE_CODE_AUTO_COMPACT_WINDOW');
    expect(launcher).not.toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  });

  it('pins both context limits for an OpenRouter model with a known window', async () => {
    mockLoadYamlConfig.mockReturnValue({
      config: {
        apiKeys: { openrouter: 'openrouter-test-key' },
        providerAuth: {},
      },
    });

    const providerExports = await getProviderExportsForModel('stealth/ox-alpha');
    expect(providerExports).toContain('export CLAUDE_CODE_MAX_CONTEXT_TOKENS="1048576"');
    expect(providerExports).toContain('export CLAUDE_CODE_AUTO_COMPACT_WINDOW="1048576"');
  });
});
