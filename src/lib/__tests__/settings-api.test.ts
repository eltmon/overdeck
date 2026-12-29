import { DESIGN_LANGUAGE_IDS, DESIGN_LANGUAGE_RULE } from '@overdeck/contracts';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parse as parseYaml } from 'yaml';
import type { ApiSettingsConfig } from '../settings-api.js';

const mockLoadConfig = vi.fn();
const mockResolveModelId = vi.fn((modelId: string) => modelId);
const mockReadFile = vi.fn();
const mockWriteFile = vi.fn();
const mockClearConfigCache = vi.fn();
const mockMergeConfigs = vi.fn(() => ({ config: {}, explicitlyDisabled: new Set() }));
const mockReadRemoteAccessConfig = vi.fn(() => ({ requireTokenMint: false }));
const mockInvalidateRemoteAccessConfig = vi.fn();

vi.mock('../remote-access/config.js', () => ({
  readRemoteAccessConfig: () => mockReadRemoteAccessConfig(),
  invalidateRemoteAccessConfig: () => mockInvalidateRemoteAccessConfig(),
}));

vi.mock('fs/promises', () => ({
  readFile: (...args: unknown[]) => mockReadFile(...args),
  writeFile: (...args: unknown[]) => mockWriteFile(...args),
  // PAN-6367: the save chmods config.yaml to 0600; the file here is never written.
  chmod: async () => undefined,
}));

vi.mock('../config-yaml.js', () => ({
  // PAN-5738: no $VAR references in these fixtures.
  rawSecretReferences: () => ({ apiKeys: {}, trackerKeys: {} }),
  // PAN-5746: these fixtures model config.yaml itself, so every resolved secret is file-held.
  fileHeldSecrets: (resolved: unknown) => resolved,
  withoutEnvironmentOnlySecrets: (settings: unknown) => settings,
  DEFAULT_CONFIG: {
    ui: { openInEditorCommand: null, theme: 'broadsheet' },
  },
  PARENT_MODEL_REF: 'parent',
  DEFAULT_MODEL_REFS: {
    plan: 'workhorse:expensive',
    work: 'workhorse:mid',
    review: 'workhorse:expensive',
    test: 'workhorse:mid',
    ship: 'workhorse:mid',
    flywheel: 'claude-opus-4-7',
    strike: 'workhorse:expensive',
    sequencer: 'workhorse:expensive',
    knowledge: 'workhorse:expensive',
    worker: 'workhorse:mid',
  },
  DEFAULT_WORKHORSES: {
    expensive: 'claude-opus-4-7',
    mid: 'claude-sonnet-4-6',
    cheap: 'claude-haiku-4-5',
  },
  DEFAULT_ROLES: {
    plan: { model: 'workhorse:expensive' },
    work: { model: 'workhorse:mid' },
    review: { model: 'workhorse:expensive', sub: { security: { model: 'workhorse:expensive' }, correctness: { model: 'workhorse:mid' }, performance: { model: 'workhorse:mid' }, requirements: { model: 'workhorse:mid' } } },
    test: { model: 'workhorse:mid' },
    ship: { model: 'workhorse:mid' },
    strike: { model: 'workhorse:expensive' },
    sequencer: { model: 'workhorse:expensive' },
    knowledge: { model: 'workhorse:expensive' },
    worker: { model: 'workhorse:mid' },
    flywheel: { model: 'claude-opus-4-7', effort: 'high', maxAgents: 8, scope: 'pan-only' },
  },
  ROLE_EFFORTS: ['low', 'medium', 'high', 'xhigh', 'max'],
  RETIRED_SUB_ROLES: { work: ['inspect', 'inspect-deep'], review: ['synthesis'] },
  loadConfigSync: () => mockLoadConfig(),
  getGlobalConfigPath: () => '/tmp/config.yaml',
  clearConfigCache: () => mockClearConfigCache(),
  mergeConfigs: (...args: unknown[]) => mockMergeConfigs(...args),
}));

vi.mock('../model-capabilities.js', () => ({
  MODEL_CAPABILITIES: {
    'claude-opus-4-7': { provider: 'anthropic', displayName: 'Claude Opus 4.7', costPer1MTokens: 1 },
    'claude-sonnet-4-6': { provider: 'anthropic', displayName: 'Claude Sonnet 4.6', costPer1MTokens: 1 },
    'claude-haiku-4-5': { provider: 'anthropic', displayName: 'Claude Haiku 4.5', costPer1MTokens: 1 },
    'gpt-5.5': { provider: 'openai', displayName: 'GPT-5.5', costPer1MTokens: 1 },
    'gpt-5.5-mini': { provider: 'openai', displayName: 'GPT-5.5 Mini', costPer1MTokens: 1 },
    'minimax-m2.7-highspeed': { provider: 'minimax', displayName: 'MiniMax M2.7', costPer1MTokens: 1 },
    'qwen3-coder-plus': { provider: 'dashscope', displayName: 'Qwen3 Coder Plus', costPer1MTokens: 1 },
    'grok/grok-4.6': { provider: 'grok', displayName: 'Grok 4.6', costPer1MTokens: 4 },
  },
  MODEL_DEPRECATIONS: {
    'claude-opus-4-6': 'claude-opus-4-7',
  },
  getModelCapability: vi.fn(),
  hasModelCapability: (modelId: string) => [
    'claude-opus-4-7',
    'claude-sonnet-4-6',
    'claude-haiku-4-5',
    'gpt-5.5',
    'gpt-5.5-mini',
    'minimax-m2.7-highspeed',
    'qwen3-coder-plus',
    'grok/grok-4.6',
  ].includes(modelId),
  resolveModelId: (modelId: string) => mockResolveModelId(modelId),
  getModelEffortLevels: (modelId: string) => (({
    'claude-opus-4-7': ['low', 'medium', 'high', 'xhigh', 'max'],
    'claude-opus-4-6': ['low', 'medium', 'high', 'max'],
    'claude-sonnet-4-6': ['low', 'medium', 'high', 'max'],
  }) as Record<string, readonly string[]>)[mockResolveModelId(modelId)],
}));


function baseConfig(overrides: Record<string, unknown> = {}) {
  return {
    config: {
      enabledProviders: new Set(['anthropic']),
      geminiThinkingLevel: 3,
      apiKeys: {},
      providerAuth: {},
      providerPlan: {},
      providerHarnesses: {},
      openrouterFavorites: [],
      defaultConversationModel: 'claude-sonnet-4-6',
      trackerKeys: {},
      tmux: { configMode: 'managed' },
      ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
      conversations: {
        compactionModel: 'claude-haiku-4-5',
        manualCompactMode: 'claude-code',
        richCompaction: true,
        titleModel: 'claude-haiku-4-5',
      },
      conversationSearch: {
        enabled: false,
        provider: 'openai',
        model: 'text-embedding-3-small',
        apiKeyRef: undefined,
        dbPath: '/tmp/conversations/embeddings.db',
      },
      memory: {
        extraction: { fallbackChain: [] },
        observationsEnabled: true,
        promptTimeInjectionEnabled: true,
        rollupPendingThreshold: 4,
        sidebarRefreshIntervalMs: 10000,
      },
      experimental: { experimentalFeatures: false, claudeCodeChannels: false, claudeCodeChannelsMcp: false, streamdownRenderer: false, showHarnessModelPermutations: false },
      rtk: { enabled: false },
      claude: { permissionMode: 'auto' },
      tts: {
        enabled: false,
        voice: '',
        volume: 1,
        rate: 1,
        maxChars: 140,
        dropInfoWhenFull: true,
        daemonPort: 8787,
        daemonHost: '127.0.0.1',
        voiceMap: {},
        mutedSources: [],
        utteranceTemplates: {},
        mutedIssues: [],
      },
      ...overrides,
    },
  };
}

describe('getDefaultConversationModelApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockReturnValue(baseConfig());
  });

  it('returns the explicitly configured default conversation model', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({ defaultConversationModel: 'claude-haiku-4-5' }));

    const { getDefaultConversationModelApi } = await import('../settings-api.js');

    expect(getDefaultConversationModelApi()).toBe('claude-haiku-4-5');
    expect(mockResolveModelId).toHaveBeenCalledWith('claude-haiku-4-5');
  });

  it('returns undefined when default_conversation_model is unset (PAN-2589: Settings must still render)', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      enabledProviders: new Set(['anthropic', 'openai']),
      defaultConversationModel: undefined,
    }));

    const { getDefaultConversationModelApi } = await import('../settings-api.js');

    expect(getDefaultConversationModelApi()).toBeUndefined();
    expect(mockResolveModelId).not.toHaveBeenCalled();
  });
});

describe('loadSettingsApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockReturnValue(baseConfig());
    mockReadRemoteAccessConfig.mockReturnValue({ requireTokenMint: false });
  });

  it('loads conversation compaction settings from config', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      conversations: {
        compactionModel: 'claude-sonnet-4-6',
        manualCompactMode: 'overdeck-native',
        richCompaction: true,
        titleModel: 'claude-haiku-4-5',
      },
    }));

    const { loadSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.conversations).toEqual({
      compaction_model: 'claude-sonnet-4-6',
      manual_compact_mode: 'overdeck-native',
      rich_compaction: true,
      title_model: 'claude-haiku-4-5',
    });
  });

  it('loads streamdown renderer experimental flag with default false', async () => {
    const { loadSettingsApi } = await import('../settings-api.js');

    expect(loadSettingsApi().experimental?.streamdownRenderer).toBe(false);
    expect(loadSettingsApi().experimental?.showHarnessModelPermutations).toBe(false);
    expect(loadSettingsApi().experimental?.experimentalFeatures).toBe(false);

    mockLoadConfig.mockReturnValue(baseConfig({
      experimental: { experimentalFeatures: true, claudeCodeChannels: false, claudeCodeChannelsMcp: false, streamdownRenderer: true, showHarnessModelPermutations: true },
    }));

    expect(loadSettingsApi().experimental?.streamdownRenderer).toBe(true);
    expect(loadSettingsApi().experimental?.showHarnessModelPermutations).toBe(true);
    expect(loadSettingsApi().experimental?.experimentalFeatures).toBe(true);
  });

  it('resolves ui.theme, defaulting to broadsheet when unset (PAN-3410)', async () => {
    const { loadSettingsApi } = await import('../settings-api.js');

    expect(loadSettingsApi().ui?.theme).toBe('broadsheet');

    mockLoadConfig.mockReturnValue(baseConfig({ ui: { openInEditorCommand: null, theme: 'ledger', colorTheme: { light: null, dark: null } } }));
    expect(loadSettingsApi().ui?.theme).toBe('ledger');
  });

  it('keeps ui.color_theme in the saved file when the ui block otherwise carries only defaults (PAN-4644)', async () => {
    mockReadFile.mockResolvedValue('{}\n');
    mockLoadConfig.mockReturnValue(baseConfig({
      ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: 'ayu-light', dark: 'ayu-dark' } },
    }));
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({ ...settings } as never);

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('color_theme');
    expect(written).toContain('ayu-light');
    expect(written).toContain('ayu-dark');
  });

  it('reports dashboard.require_token_mint from the enforced value, not the merged config (D-1)', async () => {
    mockReadRemoteAccessConfig.mockReturnValue({ requireTokenMint: true });
    const { loadSettingsApi } = await import('../settings-api.js');

    expect(loadSettingsApi().dashboard).toEqual({ require_token_mint: true });
  });

  it('reports harnesses.auto_update true when the config has no harnesses block (PAN-5108)', async () => {
    const { loadSettingsApi } = await import('../settings-api.js');

    expect(loadSettingsApi().harnesses).toEqual({ auto_update: true });
  });

  it('reports harnesses.auto_update false from the config (PAN-5108)', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({ harnesses: { autoUpdate: false } }));
    const { loadSettingsApi } = await import('../settings-api.js');

    expect(loadSettingsApi().harnesses).toEqual({ auto_update: false });
  });

  it('returns seeded workhorses and roles without legacy overrides', async () => {
    const { loadSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.workhorses).toEqual({
      expensive: 'claude-opus-4-7',
      mid: 'claude-sonnet-4-6',
      cheap: 'claude-haiku-4-5',
    });
    expect(settings.roles).toMatchObject({
      plan: { model: 'workhorse:expensive' },
      work: { model: 'workhorse:mid' },
      review: {
        model: 'workhorse:expensive',
        sub: {
          security: { model: 'workhorse:expensive' },
          correctness: { model: 'workhorse:mid' },
          performance: { model: 'workhorse:mid' },
          requirements: { model: 'workhorse:mid' },
        },
      },
      test: { model: 'workhorse:mid' },
      ship: { model: 'workhorse:mid' },
      knowledge: { model: 'workhorse:expensive' },
      flywheel: { model: 'claude-opus-4-7', effort: 'high', maxAgents: 8, scope: 'pan-only' },
    });
    expect(settings.models).not.toHaveProperty('overrides');
  });

  it('exposes built-in provider harness defaults separately from overrides', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({ providerHarnesses: { openai: 'ohmypi' } }));

    const { loadSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.models.provider_harnesses).toEqual({ openai: 'ohmypi' });
    expect(settings.models.provider_default_harnesses).toEqual({
      anthropic: 'claude-code',
      openai: 'codex',
      google: 'antigravity',
      minimax: 'pi',
      zai: 'pi',
      kimi: 'kimi-code', // PAN-1837 wi7b: native Kimi Code CLI harness, proven end-to-end (wi14-e2e)
      mimo: 'pi',
      openrouter: 'pi',
      nous: 'pi',
      dashscope: 'pi',
      xai: 'pi',
      opencode: 'opencode',
      'opencode-go': 'opencode',
      grok: 'grok',
      meta: 'muse',
    });
  });

  it('overlays configured workhorses and roles on seeded defaults', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      workhorses: { mid: 'gpt-5.5-mini' },
      roles: { review: { model: 'workhorse:expensive', sub: { security: { model: 'claude-haiku-4-5' } } } },
    }));

    const { loadSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.workhorses?.mid).toBe('gpt-5.5-mini');
    expect(settings.workhorses?.expensive).toBe('claude-opus-4-7');
    expect(settings.roles?.review?.sub?.security?.model).toBe('claude-haiku-4-5');
    expect(settings.roles?.review?.sub?.correctness?.model).toBe('workhorse:mid');
  });

  it('removes role harness overrides when saved as null or empty', async () => {
    // The config file this save rewrites (the deleted getRoleConfig test used to leave this mock set).
    mockReadFile.mockResolvedValue('{}\n');
    mockLoadConfig.mockReturnValue(baseConfig({
      roles: { work: { model: 'workhorse:mid', harness: 'ohmypi' } },
    }));
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      roles: {
        ...settings.roles,
        work: {
          ...settings.roles?.work,
          harness: null,
        },
      },
    } as never);

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).not.toContain('harness: ohmypi');
    expect(written).not.toContain('harness: null');
  });

  it('loads tts daemon settings from normalized config', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      tts: {
        enabled: true,
        voice: 'voice-main',
        statusVoice: 'voice-status',
        volume: 0.6,
        rate: 1.2,
        maxChars: 180,
        dropInfoWhenFull: false,
        daemonPort: 8787,
        daemonHost: '127.0.0.1',
        voiceMap: { 'mergeOutcome.merged': 'voice-merge' },
        mutedSources: ['merge-agent'],
        utteranceTemplates: { mergeReady: '{issueId} ready' },
        mutedIssues: ['PAN-123'],
      },
    }));

    const { loadSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.tts).toEqual({
      enabled: true,
      voice: 'voice-main',
      statusVoice: 'voice-status',
      volume: 0.6,
      rate: 1.2,
      maxChars: 180,
      dropInfoWhenFull: false,
      voiceMap: { 'mergeOutcome.merged': 'voice-merge' },
      mutedSources: ['merge-agent'],
      utteranceTemplates: { mergeReady: '{issueId} ready' },
      mutedIssues: ['PAN-123'],
    });
  });

  it('loads memory settings from config', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      memory: {
        extraction: {
          provider: 'cliproxy',
          model: 'gpt-4.1-nano',
          perDayCostCapUsd: 0,
          fallbackChain: [
            { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
            { provider: 'cliproxy', model: 'gpt-4.1-nano-fallback' },
          ],
        },
        observationsEnabled: false,
        promptTimeInjectionEnabled: false,
        rollupPendingThreshold: 6,
        sidebarRefreshIntervalMs: 15000,
      },
    }));

    const { loadSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.memory).toEqual({
      provider: 'cliproxy',
      model: 'gpt-4.1-nano',
      per_day_cost_cap_usd: 0,
      fallback_provider: 'anthropic',
      fallback_model: 'claude-haiku-4-5-20251001',
      fallback_chain: [
        { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
        { provider: 'cliproxy', model: 'gpt-4.1-nano-fallback' },
      ],
      observations_enabled: false,
      prompt_time_injection_enabled: false,
      rollup_pending_threshold: 6,
      sidebar_refresh_interval_ms: 15000,
    });
  });
});

describe('saveSettingsApi', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoadConfig.mockReturnValue(baseConfig());
    mockReadRemoteAccessConfig.mockReturnValue({ requireTokenMint: false });
    mockReadFile.mockResolvedValue('# user comment\nmodels:\n  providers:\n    anthropic: true\n  overrides:\n    issue-agent:implementation: glm-5.1\n');
  });

  it('writes dashboard.require_token_mint and invalidates the enforcement cache (D-3, D-4)', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({ ...settings, dashboard: { require_token_mint: true } });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('dashboard:');
    expect(written).toContain('require_token_mint: true');
    expect(mockClearConfigCache).toHaveBeenCalledOnce();
    expect(mockInvalidateRemoteAccessConfig).toHaveBeenCalledOnce();
    expect(mockInvalidateRemoteAccessConfig.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockWriteFile.mock.invocationCallOrder[0],
    );
  });

  it('never deletes the dashboard block when a save omits it (D-3: security flag)', async () => {
    mockReadFile.mockResolvedValue('dashboard:\n  require_token_mint: true\n');
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({ ...settings, dashboard: undefined });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('require_token_mint: true');
  });

  it('writes harnesses.auto_update: false (PAN-5108 FR-2)', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({ ...settings, harnesses: { auto_update: false } });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('harnesses:\n  auto_update: false');
  });

  it('never deletes the harnesses block when a save omits it (PAN-5108 D17)', async () => {
    mockReadFile.mockResolvedValue('harnesses:\n  auto_update: false\n');
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({ ...settings, harnesses: undefined });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('harnesses:\n  auto_update: false');
  });

  it('round-trips config.yaml comments while writing roles, memory settings, and dropping overrides', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      workhorses: { ...settings.workhorses, mid: 'gpt-5.5-mini' },
      roles: {
        ...settings.roles,
        review: { model: 'workhorse:expensive', sub: { correctness: { model: 'claude-haiku-4-5' } } },
      },
      memory: {
        provider: 'cliproxy',
        model: 'gpt-4.1-nano',
        per_day_cost_cap_usd: 0,
        fallback_provider: 'anthropic',
        fallback_model: 'claude-haiku-4-5-20251001',
        fallback_chain: [
          { provider: 'anthropic', model: 'claude-haiku-4-5-20251001' },
          { provider: 'cliproxy', model: 'gpt-4.1-nano-fallback' },
        ],
        observations_enabled: false,
        prompt_time_injection_enabled: false,
        rollup_pending_threshold: 6,
        sidebar_refresh_interval_ms: 15000,
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('# user comment');
    expect(written).toContain('workhorses:');
    expect(written).toContain('mid: gpt-5.5-mini');
    expect(written).toContain('roles:');
    expect(written).toContain('correctness:');
    expect(written).toContain('memory:');
    expect(written).toContain('provider: cliproxy');
    expect(written).toContain('per_day_cost_cap_usd: 0');
    expect(written).toContain('fallback_chain:');
    expect(written).toContain('model: claude-haiku-4-5-20251001');
    expect(written).toContain('model: gpt-4.1-nano-fallback');
    expect(written).toContain('observations: false');
    expect(written).not.toContain('overrides:');
    expect(mockClearConfigCache).toHaveBeenCalledOnce();
  });

  it('persists memory.extraction.provider claude-cli through saveSettingsApi (PAN-4374)', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      memory: { provider: 'claude-cli', model: 'claude-haiku-5-5' },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('provider: claude-cli');
  });

  it('drops the retired agents.tldr key on save (PAN-4429)', async () => {
    mockReadFile.mockResolvedValue('agents:\n  tldr:\n    enabled: true\n  rtk:\n    enabled: true\n');
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');

    await saveSettingsApi(loadSettingsApi());

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).not.toContain('tldr');
    expect(written).toContain('rtk:');
  });

  it('persists explicit provider harness overrides', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      models: {
        ...settings.models,
        provider_harnesses: { openai: 'ohmypi' },
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('openai:');
    expect(written).toContain('harness: ohmypi');

    mockLoadConfig.mockReturnValue(baseConfig({ providerHarnesses: { openai: 'ohmypi' } }));
    expect(loadSettingsApi().models.provider_harnesses?.openai).toBe('ohmypi');
  });

  it('keeps models.providers.google.antigravity_auth on a Settings save (PAN-6434 D14)', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      enabledProviders: new Set(['anthropic', 'google']),
      antigravityAuth: 'google-sign-in',
    }));
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi(settings);

    const written = parseYaml(String(mockWriteFile.mock.calls[0]?.[1])) as {
      models: { providers: { google: unknown } };
    };
    expect(written.models.providers.google).toEqual({ enabled: true, antigravity_auth: 'google-sign-in' });
  });

  it('removes provider harness overrides when saved as empty or absent', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({ providerHarnesses: { openai: 'ohmypi' } }));
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      models: {
        ...settings.models,
        provider_harnesses: { openai: '' },
      },
    });

    let written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).not.toContain('harness: ohmypi');
    expect(written).not.toContain('harness: ""');

    mockWriteFile.mockClear();
    await saveSettingsApi({
      ...settings,
      models: {
        ...settings.models,
        provider_harnesses: {},
      },
    });

    written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).not.toContain('harness: ohmypi');
  });

  it('round-trips parent sub-role model refs through saved and loaded settings', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      roles: {
        ...settings.roles,
        review: {
          ...settings.roles?.review,
          model: 'workhorse:expensive',
          sub: {
            ...settings.roles?.review?.sub,
            security: { model: 'parent' },
          },
        },
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('security:');
    expect(written).toContain('model: parent');

    mockLoadConfig.mockReturnValue(baseConfig({
      roles: {
        review: {
          model: 'workhorse:expensive',
          sub: { security: { model: 'parent' } },
        },
      },
    }));

    expect(loadSettingsApi().roles?.review?.sub?.security?.model).toBe('parent');
  });

  it('round-trips streamdown renderer experimental flag', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      experimental: {
        ...settings.experimental,
        experimentalFeatures: true,
        streamdownRenderer: true,
        showHarnessModelPermutations: true,
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('experimental:');
    expect(written).toContain('experimentalFeatures: true');
    expect(written).toContain('streamdownRenderer: true');
    expect(written).toContain('showHarnessModelPermutations: true');
  });

  it('persists conversation search settings', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.conversationSearch?.enabled).toBe(false);

    await saveSettingsApi({
      ...settings,
      conversationSearch: {
        enabled: true,
        provider: 'openai',
        model: 'text-embedding-3-large',
        apiKeyRef: 'OPENAI_SEARCH_KEY',
        dbPath: '/tmp/search.db',
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('conversationSearch:');
    expect(written).toContain('enabled: true');
    expect(written).toContain('model: text-embedding-3-large');
    expect(written).toContain('apiKeyRef: OPENAI_SEARCH_KEY');
    expect(written).toContain('dbPath: /tmp/search.db');
  });

  it('persists DashScope provider enablement and API key', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      models: {
        ...settings.models,
        providers: {
          ...settings.models.providers,
          dashscope: true,
        },
      },
      api_keys: {
        ...settings.api_keys,
        dashscope: 'dashscope-test-key',
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('dashscope: true');
    expect(written).toContain('dashscope: dashscope-test-key');
  });

  it('persists the TypeSafe API key (PAN-4369)', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      api_keys: {
        ...settings.api_keys,
        typesafe: 'typesafe-test-key',
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('typesafe: typesafe-test-key');
  });

  it('persists RTK agent settings without removing existing agent settings', async () => {
    mockReadFile.mockResolvedValue('agents:\n  caveman:\n    enabled: true\n');
    mockLoadConfig.mockReturnValue(baseConfig({ rtk: { enabled: true } }));
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.agents?.rtk?.enabled).toBe(true);

    await saveSettingsApi({
      ...settings,
      agents: { rtk: { enabled: false } },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('caveman:');
    expect(written).toContain('rtk:');
    expect(written).toContain('enabled: false');
  });

  it('rejects untrusted tts daemon endpoint keys at runtime', async () => {
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await expect(saveSettingsApi({
      ...settings,
      tts: {
        ...settings.tts,
        daemonHost: '169.254.169.254',
      } as typeof settings.tts,
    })).rejects.toThrow('Unknown tts setting(s): daemonHost');

    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('writes tts daemon settings without removing tts.summarizer', async () => {
    mockReadFile.mockResolvedValue('tts:\n  summarizer:\n    enabled: true\n    model: claude-haiku-4-5\n');
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      tts: {
        ...settings.tts,
        enabled: true,
        voice: 'voice-main',
        volume: 0.75,
        rate: 1.1,
        maxChars: 180,
        dropInfoWhenFull: false,
        voiceMap: { 'reviewOutcome.passed': 'voice-review' },
        mutedSources: ['test-specialist'],
        utteranceTemplates: { mergeReady: '{issueId} ready' },
        mutedIssues: ['PAN-123'],
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('summarizer:');
    expect(written).toContain('enabled: true');
    expect(written).toContain('voice: voice-main');
    expect(written).toContain('volume: 0.75');
    expect(written).toContain('reviewOutcome.passed: voice-review');
    expect(written).toContain('mutedSources:');
    expect(written).toContain('PAN-123');
  });

  it.each(DESIGN_LANGUAGE_IDS)('saveDesignLanguage persists ui.theme %s (PAN-3410, PAN-7134)', async (theme) => {
    const { saveDesignLanguage } = await import('../settings-api.js');

    await saveDesignLanguage(theme);

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('ui:');
    expect(written).toContain(`theme: ${theme}`);
  });

  it('the general saveSettingsApi never honors a caller-supplied ui.theme — only saveDesignLanguage may write it (PAN-3410 review finding, cycle 8)', async () => {
    // A whole-document PUT /api/settings payload can carry a `ui.theme`
    // snapshot materialized before a since-completed theme save (another
    // tab, or the top-level Settings form's own pre-save refetch losing a
    // race). Trusting it would silently revert the newer theme once this
    // save's queued turn runs — saveSettingsApi must always carry forward
    // whatever theme is *currently* on disk instead, regardless of what
    // the caller's own `ui.theme` says.
    mockLoadConfig.mockReturnValue(baseConfig({
      ui: { openInEditorCommand: null, theme: 'ledger', colorTheme: { light: null, dark: null } },
    }));
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      ui: { theme: 'broadsheet' },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('theme: ledger');
    expect(written).not.toContain('theme: broadsheet');
  });

  it('preserves an existing open_in_editor_command when saveDesignLanguage changes only the theme (no-loss, PAN-3410)', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      ui: { openInEditorCommand: 'cursor {path}', theme: 'ledger', colorTheme: { light: null, dark: null } },
    }));
    const { saveDesignLanguage } = await import('../settings-api.js');

    await saveDesignLanguage('broadsheet');

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('open_in_editor_command: cursor {path}');
    expect(written).toContain('theme: broadsheet');
  });

  it('saveDesignLanguage preserves a settings field changed by a concurrent save instead of overwriting it with a stale snapshot (no-loss regression, PAN-3410 FR-7)', async () => {
    // Models the exact race the review finding described: a concurrent
    // settings save (another tab, or the top-level Settings form) commits
    // workhorses.mid = 'gpt-5.5' to config.yaml. saveDesignLanguage must not
    // hold a stale pre-concurrent-save snapshot of that field — it reads
    // `loadSettingsApi()` fresh, in the same call, with no client round trip
    // in between where staleness could creep in.
    mockLoadConfig.mockReturnValue(baseConfig({
      workhorses: { mid: 'gpt-5.5' },
      ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
    }));
    const { saveDesignLanguage } = await import('../settings-api.js');

    await saveDesignLanguage('ledger');

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('mid: gpt-5.5');
    expect(written).toContain('theme: ledger');
  });

  it('a theme save and a full-document save fired concurrently both survive — the second write reads the first write\'s result, never a pre-write snapshot (real overlapping-writes regression, PAN-3410 FR-7 cycle-6)', async () => {
    // Unlike the previous test (the concurrent change is already committed
    // *before* saveDesignLanguage is even called), this drives the two saves
    // through Promise.all so their reads and writes can genuinely interleave.
    // mockLoadConfig/mockWriteFile model a real config.yaml: every write
    // replaces `state` with exactly what that write's content says for
    // `mid`/`theme` (never leaves a field untouched the way "if includes X"
    // checks would), and every read reflects the current `state`. Two
    // independent protections are exercised here: `workhorses.mid` surviving
    // proves runSettingsWriteSerialized defers the second call's read until
    // the first call's write has landed (cycle 6); `theme` surviving proves
    // saveSettingsApi's `honorThemeFromSettings` gate (cycle 8) — this is
    // the general full-document path, so its own `ui.theme` snapshot must
    // never reach disk regardless of write ordering.
    let state = { workhorses: { mid: 'claude-sonnet-4-6' }, ui: { openInEditorCommand: null, theme: 'broadsheet' as const, colorTheme: { light: null, dark: null } } };
    mockLoadConfig.mockImplementation(() => baseConfig(state));
    mockWriteFile.mockImplementation(async (_path: string, content: string) => {
      const mid = /mid: (\S+)/.exec(content)?.[1];
      const theme = /theme: (\S+)/.exec(content)?.[1];
      state = {
        workhorses: { mid: mid ?? state.workhorses.mid },
        ui: { ...state.ui, theme: (theme as 'ledger' | 'broadsheet' | undefined) ?? state.ui.theme },
      };
    });

    const { loadSettingsApi, saveSettingsApi, saveDesignLanguage } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await Promise.all([
      saveSettingsApi({ ...settings, workhorses: { ...settings.workhorses, mid: 'gpt-5.5' } }),
      saveDesignLanguage('ledger'),
    ]);

    expect(state.workhorses.mid).toBe('gpt-5.5');
    expect(state.ui.theme).toBe('ledger');
    expect(mockWriteFile).toHaveBeenCalledTimes(2);
  });

  it('preserves conversations.handoff_author_model across a provider-toggle save (PAN-3884)', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      conversations: {
        compactionModel: 'claude-haiku-4-5',
        manualCompactMode: 'claude-code',
        richCompaction: true,
        titleModel: 'claude-haiku-4-5',
        handoffAuthorModel: 'claude-sonnet-4-6',
      },
    }));
    mockReadFile.mockResolvedValue(
      'conversations:\n  title_model: claude-haiku-4-5\n  handoff_author_model: claude-sonnet-4-6\nmodels:\n  providers:\n    anthropic: true\n',
    );
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    expect(settings.conversations?.handoff_author_model).toBe('claude-sonnet-4-6');

    await saveSettingsApi({
      ...settings,
      models: {
        ...settings.models,
        providers: { ...settings.models.providers, openai: true },
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('handoff_author_model: claude-sonnet-4-6');
    expect(written).toContain('openai:');
  });

  it('returns and saves the model ids as written, also a retired one (PAN-8044)', async () => {
    const actual = await vi.importActual<typeof import('../config-yaml.js')>('../config-yaml.js');
    const { resolveModelId } = await vi.importActual<typeof import('../model-capabilities.js')>('../model-capabilities.js');
    mockResolveModelId.mockImplementation(resolveModelId);
    const load = (text: string) => actual.mergeConfigs(parseYaml(text)).config;
    let file = [
      'conversations:', '  title_model: gemini-4-argon', '  compaction_model: grok-build-0.1', '  handoff_author_model: codestral-latest',
      'models:', '  default_conversation_model: gemini-4-argon', '  providers:', '    google: true', '',
    ].join('\n');
    mockReadFile.mockImplementation(async () => file);
    mockLoadConfig.mockImplementation(() => ({ config: load(file) }));
    const { getDefaultConversationModelApi, loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const ids = (settings: ApiSettingsConfig) => [
      settings.conversations?.title_model, settings.conversations?.compaction_model,
      settings.conversations?.handoff_author_model, settings.models.default_conversation_model,
    ];
    const written = ['gemini-4-argon', 'grok-build-0.1', 'codestral-latest', 'gemini-4-argon'];
    try {
      const first = loadSettingsApi();
      expect(ids(first)).toEqual(written);
      await saveSettingsApi(first);
      file = String(mockWriteFile.mock.calls[0]?.[1]);
      expect(ids(loadSettingsApi())).toEqual(written);
      expect(load(file).conversations).toMatchObject({
        titleModel: 'gemini-4-carbon', compactionModel: 'grok-4.7', handoffAuthorModel: 'mistral-large-latest',
      });
      expect(getDefaultConversationModelApi()).toBe('gemini-4-carbon');
    } finally {
      mockResolveModelId.mockImplementation((modelId: string) => modelId);
      mockReadFile.mockReset();
    }
  });

  it('preserves unknown keys under conversations, models.providers, and swarm across GET then save (PAN-3884)', async () => {
    mockReadFile.mockResolvedValue(
      [
        'swarm:',
        '  mode: auto',
        '  maxSlots: 3',
        '  autoAdvance: true',
        '  future_swarm_key: keep-me',
        'conversations:',
        '  title_model: claude-haiku-4-5',
        '  future_conv_key: keep-me',
        'models:',
        '  providers:',
        '    anthropic: true',
        '    future_provider: true',
        '',
      ].join('\n'),
    );
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');
    const settings = loadSettingsApi();

    await saveSettingsApi({
      ...settings,
      models: {
        ...settings.models,
        providers: { ...settings.models.providers, openai: true },
      },
    });

    const written = String(mockWriteFile.mock.calls[0]?.[1]);
    expect(written).toContain('future_swarm_key: keep-me');
    expect(written).toContain('future_conv_key: keep-me');
    expect(written).toContain('future_provider: true');
    expect(written).toContain('openai:');
  });

  it('keeps user_access of another home across a save (PAN-7850)', async () => {
    mockReadFile.mockResolvedValue('user_access: [env-file, gh]\nmodels:\n  providers:\n    anthropic: true\n');
    const { loadSettingsApi, saveSettingsApi } = await import('../settings-api.js');

    await saveSettingsApi(loadSettingsApi());

    expect(String(mockWriteFile.mock.calls[0]?.[1])).toMatch(/^user_access: \[ ?env-file, gh ?\]$/m);
  });
});

describe('validateSettingsApi', () => {
  const validSettings = {
    workhorses: {
      expensive: 'claude-opus-4-7',
      mid: 'claude-sonnet-4-6',
      cheap: 'claude-haiku-4-5',
    },
    roles: {
      plan: { model: 'workhorse:expensive' },
      work: { model: 'workhorse:mid' },
      review: { model: 'workhorse:expensive', sub: { security: { model: 'claude-opus-4-7' }, correctness: { model: 'claude-haiku-4-5' } } },
      test: { model: 'workhorse:mid' },
      ship: { model: 'workhorse:mid' },
      flywheel: { harness: 'claude-code', model: 'claude-opus-4-7', effort: 'high', maxAgents: 8, scope: 'pan-only' },
    },
    models: {
      providers: {
        anthropic: true,
        openai: false,
        google: false,
        minimax: false,
        zai: false,
        kimi: false,
        mimo: false,
        openrouter: false,
        nous: false,
        dashscope: false,
      },
      gemini_thinking_level: 3,
    },
    api_keys: {},
    tracker_keys: {},
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(['opencode', 'opencode-go'] as const)('accepts discovered %s model IDs in role settings', async (provider) => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({ ...validSettings,
      roles: { ...validSettings.roles, work: { model: `${provider}/kimi-k3`, harness: 'opencode', effort: 'high' } },
    });
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it('accepts a Grok Build role with the grok harness (PAN-5078)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({ ...validSettings,
      roles: { ...validSettings.roles, work: { model: 'grok/grok-4.6', harness: 'grok', effort: 'high' } },
    });
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it('accepts role and workhorse model references', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');

    expect(validateSettingsApi(validSettings).valid).toBe(true);
  });

  it('accepts, and ignores, the retired work.inspect sub-roles (#3927)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        work: { model: 'workhorse:mid', sub: { inspect: { model: 'parent' }, 'inspect-deep': { model: 'parent' } } },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('accepts, and ignores, the retired review.synthesis sub-role (#4131)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        review: { model: 'workhorse:expensive', sub: { synthesis: { model: 'workhorse:expensive' } } },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
  });

  it('accepts the plan.critic sub-role (PAN-4341)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        plan: { model: 'workhorse:expensive', sub: { critic: { model: 'gpt-5.5' } } },
      },
    });

    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
  });

  it('rejects unknown roles and sub-roles', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        banana: { model: 'claude-sonnet-4-6' },
        work: { model: 'workhorse:mid', sub: { banana: { model: 'claude-haiku-4-5' } } },
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Unknown role "banana"');
    expect(result.errors).toContain('Unknown sub-role "banana" for role "work"');
  });

  it('rejects invalid, chained, and unresolved model references', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      workhorses: {
        expensive: 'workhorse:mid',
        mid: 'not-a-model',
      },
      roles: {
        plan: { model: 'workhorse:missing' },
        work: { model: 'not-a-model' },
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('workhorses.expensive cannot reference another workhorse');
    expect(result.errors).toContain('Invalid model reference "not-a-model" at workhorses.mid');
    expect(result.errors).toContain('roles.plan.model references unknown workhorse slot "missing"');
    expect(result.errors).toContain('Invalid model reference "not-a-model" at roles.work.model');
  });

  it('rejects invalid flywheel role fields', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        flywheel: { model: 'claude-opus-4-7', harness: 'bad', effort: 'maximum', maxAgents: 0, scope: 'everything' } as never,
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('roles.flywheel.harness must be claude-code, pi, ohmypi, codex, acp, kimi-code, opencode, muse, prime-agent, grok, antigravity, null, or empty string');
    expect(result.errors).toContain('roles.flywheel.effort must be one of low, medium, high, xhigh, max');
    expect(result.errors).toContain('roles.flywheel.maxAgents must be a positive integer');
    expect(result.errors).toContain('roles.flywheel.scope must be pan-only or all-tracked-projects');
  });

  it('accepts prime-agent as a provider harness and a role harness (PAN-3668)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      models: {
        ...validSettings.models,
        provider_harnesses: { openai: 'prime-agent' },
      },
      roles: {
        ...validSettings.roles,
        flywheel: { model: 'claude-opus-4-7', harness: 'prime-agent' },
      },
    });

    expect(result.errors.filter((error) => error.includes('harness'))).toEqual([]);
  });

  it('accepts null and empty string role harness clear sentinels', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        work: { model: 'workhorse:mid', harness: null } as never,
        review: { model: 'workhorse:expensive', harness: '' } as never,
      },
    });

    expect(result.valid).toBe(true);
  });

  it('accepts xhigh and max effort on an Opus 4.7 role', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        work: { model: 'workhorse:expensive', effort: 'xhigh' },
        review: { model: 'claude-opus-4-7', effort: 'max' },
      },
    });

    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('rejects an effort level the role model does not support (model-aware)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      roles: {
        ...validSettings.roles,
        // workhorse:mid resolves to claude-sonnet-4-6, which supports low/medium/high/max.
        test: { model: 'workhorse:mid', effort: 'xhigh' },
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain(
      "roles.test.effort 'xhigh' is not supported by claude-sonnet-4-6 (supported: low, medium, high, max)",
    );
  });

  it('rejects unknown tts settings', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      tts: {
        enabled: true,
        daemonPort: 22,
      } as never,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('Unknown tts setting(s): daemonPort');
  });

  it('rejects invalid experimental flag types', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      experimental: {
        claudeCodeChannels: 'yes',
        claudeCodeChannelsMcp: 'yes',
        experimentalFeatures: 'yes',
        streamdownRenderer: 'yes',
        showHarnessModelPermutations: 'yes',
      } as never,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('experimental.claudeCodeChannels must be a boolean');
    expect(result.errors).toContain('experimental.claudeCodeChannelsMcp must be a boolean');
    expect(result.errors).toContain('experimental.experimentalFeatures must be a boolean');
    expect(result.errors).toContain('experimental.streamdownRenderer must be a boolean');
    expect(result.errors).toContain('experimental.showHarnessModelPermutations must be a boolean');
  });

  it('rejects invalid tts field types', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      tts: {
        enabled: 'yes',
        dropInfoWhenFull: 'no',
        voice: 1,
        statusVoice: 2,
        voiceMap: { good: 'voice-1', bad: 3 },
        utteranceTemplates: [],
        mutedSources: {},
        mutedIssues: [1],
      } as never,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('tts.enabled must be a boolean');
    expect(result.errors).toContain('tts.dropInfoWhenFull must be a boolean');
    expect(result.errors).toContain('tts.voice must be a string');
    expect(result.errors).toContain('tts.statusVoice must be a string');
    expect(result.errors).toContain('tts.voiceMap must be a string record');
    expect(result.errors).toContain('tts.utteranceTemplates must be a string record');
    expect(result.errors).toContain('tts.mutedSources must be an array of strings');
    expect(result.errors).toContain('tts.mutedIssues must be an array of strings');
  });

  it('rejects invalid tts numeric settings', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      tts: {
        volume: 1.2,
        rate: 0,
        maxChars: 0,
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('tts.volume must be between 0 and 1');
    expect(result.errors).toContain('tts.rate must be greater than 0');
    expect(result.errors).toContain('tts.maxChars must be greater than 0');
  });

  it('rejects invalid memory numeric settings', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');
    const result = validateSettingsApi({
      ...validSettings,
      memory: {
        per_day_cost_cap_usd: -1,
        rollup_pending_threshold: 0,
        sidebar_refresh_interval_ms: 0,
      },
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toContain('memory.per_day_cost_cap_usd must be greater than or equal to 0');
    expect(result.errors).toContain('memory.rollup_pending_threshold must be a positive integer');
    expect(result.errors).toContain('memory.sidebar_refresh_interval_ms must be a positive integer');
  });

  it('accepts an ui.theme value that matches the current on-disk theme and rejects an invalid enum value (PAN-3410)', async () => {
    mockLoadConfig.mockReturnValue(baseConfig({
      ui: { openInEditorCommand: null, theme: 'ledger' },
    }));
    const { validateSettingsApi } = await import('../settings-api.js');

    expect(validateSettingsApi({ ...validSettings, ui: { theme: 'ledger' } }).valid).toBe(true);

    const result = validateSettingsApi({ ...validSettings, ui: { theme: 'neon' as never } });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain(`ui.theme ${DESIGN_LANGUAGE_RULE}`);
  });

  it('rejects PUT /api/settings attempting to change ui.theme away from the current on-disk value instead of silently discarding it (PAN-3410 review finding, cycle 9)', async () => {
    // A valid enum value that does NOT match what's currently on disk means
    // the caller is trying to CHANGE the theme through the general endpoint
    // — saveSettingsApiPromiseUnlocked's honorThemeFromSettings gate would
    // silently drop it and report success; reject it here instead, at
    // validation time, with a message pointing at the correct endpoint.
    mockLoadConfig.mockReturnValue(baseConfig({
      ui: { openInEditorCommand: null, theme: 'broadsheet' },
    }));
    const { validateSettingsApi } = await import('../settings-api.js');

    const result = validateSettingsApi({ ...validSettings, ui: { theme: 'ledger' } });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('ui.theme cannot be changed through PUT /api/settings — use PUT /api/settings/design-language instead');

    // Echoing back the theme unchanged (the ordinary whole-document round
    // trip) is unaffected.
    expect(validateSettingsApi({ ...validSettings, ui: { theme: 'broadsheet' } }).valid).toBe(true);
  });

  it('accepts a valid dashboard.require_token_mint boolean', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');

    expect(validateSettingsApi({ ...validSettings, dashboard: { require_token_mint: true } }).valid).toBe(true);
  });

  it('rejects a non-object dashboard with 400-worthy errors (FR-6)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');

    const result = validateSettingsApi({ ...validSettings, dashboard: 'yes' as unknown as ApiSettingsConfig['dashboard'] });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('dashboard must be an object');
  });

  it('rejects a non-boolean dashboard.require_token_mint (FR-6)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');

    const result = validateSettingsApi({
      ...validSettings,
      dashboard: { require_token_mint: 'yes' as unknown as boolean },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('dashboard.require_token_mint must be a boolean');
  });

  it('rejects a non-boolean harnesses.auto_update (PAN-5108 FR-2)', async () => {
    const { validateSettingsApi } = await import('../settings-api.js');

    const result = validateSettingsApi({
      ...validSettings,
      harnesses: { auto_update: 'yes' as unknown as boolean },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toContain('harnesses.auto_update must be a boolean');
    expect(validateSettingsApi({ ...validSettings, harnesses: { auto_update: false } }).valid).toBe(true);
  });

  describe('validateSettingsApi Jev toggles (PAN-4508)', () => {
    const settingsWithJevToggleOn = {
      ...validSettings,
      background_ai: { features: { jevTurnEndAssessment: true } },
    };

    it('errors when a Jev toggle is flipped on with no model configured', async () => {
      const { validateSettingsApi } = await import('../settings-api.js');
      mockLoadConfig.mockReturnValue(baseConfig({
        backgroundAi: { cheapMode: false, features: { jevTurnEndAssessment: false } },
        jev: { configured: false, apiKeyRef: 'TYPESAFE_API_KEY', timeoutMs: 2000 },
      }));

      const result = validateSettingsApi(settingsWithJevToggleOn);

      expect(result.valid).toBe(false);
      expect(result.errors.some((error) => error.includes('jevTurnEndAssessment'))).toBe(true);
    });

    it('warns instead of erroring when the toggle is already on in the saved config', async () => {
      const { validateSettingsApi } = await import('../settings-api.js');
      mockLoadConfig.mockReturnValue(baseConfig({
        backgroundAi: { cheapMode: false, features: { jevTurnEndAssessment: true } },
        jev: { configured: true, apiKeyRef: 'TYPESAFE_API_KEY', timeoutMs: 2000 },
      }));

      const result = validateSettingsApi(settingsWithJevToggleOn);

      expect(result.valid).toBe(true);
      expect(result.warnings.some((warning) => warning.includes('jev.model is not set'))).toBe(true);
    });

    it('does not throw when loadConfigSync returns undefined', async () => {
      const { validateSettingsApi } = await import('../settings-api.js');
      mockLoadConfig.mockReturnValue(undefined);

      expect(() => validateSettingsApi(settingsWithJevToggleOn)).not.toThrow();
    });
  });
});

describe('getAvailableModelsApi — MODEL_DEPRECATIONS filter (PAN-1122 follow-up)', () => {
  // Regression guard: PR #1425 added the dropped OpenAI models to
  // MODEL_DEPRECATIONS but did not update this endpoint, so the dropdown
  // continued to surface them. Settings picker reads from this endpoint.
  // We use a scoped vi.doMock here so the test exercises the filter against
  // a CAPABILITIES catalog that actually contains a deprecated model — the
  // file-level mock at the top of this file doesn't.
  it('excludes any model whose ID appears in MODEL_DEPRECATIONS', async () => {
    vi.resetModules();
    vi.doMock('../model-capabilities.js', () => ({
      MODEL_CAPABILITIES: {
        'gpt-5.5': { provider: 'openai', displayName: 'GPT-5.5', costPer1MTokens: 1 },
        'gpt-5.4': { provider: 'openai', displayName: 'GPT-5.4', costPer1MTokens: 1 },
        'gpt-4o': { provider: 'openai', displayName: 'GPT-4o', costPer1MTokens: 1 },
        'gpt-5.5-pro': { provider: 'openai', displayName: 'GPT-5.5 Pro', costPer1MTokens: 1 },
        'o4-mini': { provider: 'openai', displayName: 'O4 Mini', costPer1MTokens: 1 },
      },
      MODEL_DEPRECATIONS: {
        'gpt-4o': 'gpt-5.4',
        'gpt-5.5-pro': 'gpt-5.5',
        'o4-mini': 'gpt-5.4-mini',
      },
      getModelCapability: vi.fn(),
      hasModelCapability: () => true,
      resolveModelId: (modelId: string) => modelId,
    }));

    const { getAvailableModelsApi } = await import('../settings-api.js');
    const openaiIds = getAvailableModelsApi().openai.map(m => m.id);

    // Kept models pass through.
    expect(openaiIds).toContain('gpt-5.5');
    expect(openaiIds).toContain('gpt-5.4');
    // Dropped models — present in capabilities for back-compat (cost lookups
    // on historical conversations) but excluded from user-facing pickers.
    expect(openaiIds).not.toContain('gpt-4o');
    expect(openaiIds).not.toContain('gpt-5.5-pro');
    expect(openaiIds).not.toContain('o4-mini');

    vi.doUnmock('../model-capabilities.js');
    vi.resetModules();
  });
});

describe('getAvailableModelsApi — Kimi harness annotations (2026-08-02 harness-labeled rows)', () => {
  // The model picker renders one row per (model, harness) launch route. The
  // API marks each Kimi id with the harness family its id space belongs to —
  // bare ids are the claude-code route, kimi-code/* ids are the native CLI
  // catalog (shared with ACP) — plus the effort levels that route offers, and
  // suffixes native names so flat config panels never show two identical
  // "Kimi K3 (1M)" rows with different launch validity.
  it('annotates kimi entries with harness, effort levels, and a CLI-marked name for native ids', async () => {
    vi.resetModules();
    vi.doMock('../model-capabilities.js', () => ({
      MODEL_CAPABILITIES: {
        'k3': { provider: 'kimi', displayName: 'Kimi K3 (256K)', costPer1MTokens: 9, contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        'k3[1m]': { provider: 'kimi', displayName: 'Kimi K3 (1M)', costPer1MTokens: 9, contextWindow: 1048576, effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        'kimi-code/k3': { provider: 'kimi', displayName: 'Kimi K3 (1M)', costPer1MTokens: 9, contextWindow: 1048576, effortLevels: ['low', 'high', 'max'] },
        'kimi-code/kimi-for-coding': { provider: 'kimi', displayName: 'Kimi K2.7 Coding', costPer1MTokens: 2.5, contextWindow: 262144, effortLevels: ['low', 'high', 'max'] },
        'gpt-5.5': { provider: 'openai', displayName: 'GPT-5.5', costPer1MTokens: 1 },
      },
      MODEL_DEPRECATIONS: {},
      getModelCapability: vi.fn(),
      hasModelCapability: () => true,
      resolveModelId: (modelId: string) => modelId,
    }));

    const { getAvailableModelsApi } = await import('../settings-api.js');
    const kimi = getAvailableModelsApi().kimi;

    const bare = kimi.find((m) => m.id === 'k3[1m]');
    expect(bare).toMatchObject({
      name: 'Kimi K3 (1M context)',
      baseName: 'Kimi K3 (1M context)',
      harness: 'claude-code',
      effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    });

    const native = kimi.find((m) => m.id === 'kimi-code/k3');
    expect(native).toMatchObject({
      name: 'Kimi K3 (1M context) — Kimi Code CLI',
      baseName: 'Kimi K3 (1M context)',
      harness: 'kimi-code',
      effortLevels: ['low', 'high', 'max'],
    });

    const coding = kimi.find((m) => m.id === 'kimi-code/kimi-for-coding');
    expect(coding?.name).toBe('Kimi K2.7 Coding (256K context) — Kimi Code CLI');
    expect(coding?.harness).toBe('kimi-code');

    // No entry may carry the retired "(native)" marker.
    expect(kimi.some((m) => m.name.includes('(native)'))).toBe(false);

    // Non-kimi providers stay unannotated.
    const openai = getAvailableModelsApi().openai;
    expect(openai[0]).not.toHaveProperty('harness');

    vi.doUnmock('../model-capabilities.js');
    vi.resetModules();
  });
});
