import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath } from 'url';
import { parse as parseYaml } from 'yaml';
import { loadConfigSync } from '../../src/lib/config-yaml.js';
import { loadSettingsApi, saveJiraToken, saveSettingsApi, validateSettingsApi, getAvailableModelsApi, getMiniMaxDefaultsApi, getDefaultConversationModelApi, saveOpenRouterFavorites, getOpenRouterFavorites } from '../../src/lib/settings-api.js';
import type { ApiSettingsConfig } from '../../src/lib/settings-api.js';

const makeTtsConfig = vi.hoisted(() => () => ({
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
}));

// Mock the config-yaml module
vi.mock('../../src/lib/config-yaml.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/lib/config-yaml.js')>('../../src/lib/config-yaml.js');
  return {
    ...actual,
    loadConfigSync: vi.fn(() => ({
      config: {
        preset: 'balanced',
        enabledProviders: new Set(['anthropic', 'openai']),
        apiKeys: {
          openai: 'sk-test-123',
        },
        geminiThinkingLevel: 3,
        tmux: {
          configMode: 'managed',
        },
        ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
        conversations: {
          compactionModel: 'claude-haiku-4-5',
          manualCompactMode: 'claude-code',
          richCompaction: false,
        },
        defaultConversationModel: 'claude-sonnet-4-6',
        trackerKeys: {},
        tts: makeTtsConfig(),
      },
    })),
    getGlobalConfigPath: vi.fn(() => '/test/config.yaml'),
    clearConfigCache: vi.fn(),
    // PAN-5746: the mocked config stands for config.yaml itself, so every resolved secret is file-held.
    fileHeldSecrets: (resolved: unknown) => resolved,
    withoutEnvironmentOnlySecrets: (settings: unknown) => settings,
  };
});

// Mock fs module to prevent actual file writes
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    writeFileSync: vi.fn(),
  };
});

// Mock fs/promises module for async file operations
vi.mock('fs/promises', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  return {
    ...actual,
    readFile: vi.fn(async () => {
      const error = new Error('ENOENT') as Error & { code: string };
      error.code = 'ENOENT';
      throw error;
    }),
    writeFile: vi.fn(),
    // PAN-6367: the save chmods config.yaml to 0600; the file here is never written.
    chmod: vi.fn(async () => undefined),
  };
});

const validTieredExecution = {
  enabled: true,
  tiers: {
    cheap: { model: 'claude-haiku-4-5', harness: 'claude-code' as const, difficulties: ['trivial', 'simple'] },
    frontier: { model: 'claude-opus-4-8', harness: 'claude-code' as const, difficulties: ['medium', 'complex', 'expert'] },
  },
  supervisor: { model: 'claude-opus-4-8', harness: 'claude-code' as const, subscribe: 'flagged' as const },
  by_kind: {},
  feed: { callouts: 'off' as const, exclude: [], exclude_subjects: [], max_diff_bytes: null },
  escalation: { enabled: false, retries_at_tier: 0, max_promotions: 0 },
  compaction_reroute: 'off' as const,
  replay_threshold: 0.5,
};


describe('settings-api', () => {
  describe('loadSettingsApi', () => {
    it.skip('should convert NormalizedConfig to ApiSettingsConfig format', () => {
      const settings = loadSettingsApi();

      // Note: preset was removed - we now use smart capability-based selection
      expect(settings.models.providers.anthropic).toBe(true);
      expect(settings.models.providers.openai).toBe(true);
      expect(settings.models.providers.google).toBe(false);
      expect(settings.models.providers.minimax).toBe(false);
      expect(settings.models.providers.zai).toBe(false);
      expect(settings.models.providers.kimi).toBe(false);
      expect(settings.models.gemini_thinking_level).toBe(3);
    });

    it.skip('should always enable anthropic provider', () => {
      const settings = loadSettingsApi();
      expect(settings.models.providers.anthropic).toBe(true);
    });

    it('reports anthropic:false when Anthropic is not in enabledProviders (PAN-540 behavior change)', () => {
      // Regression: before PAN-540, Anthropic was always forced on. Now providers
      // are reported as-is. Verify loadSettingsApi does NOT override the persisted value.
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['kimi']),
          apiKeys: {},
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' },
          ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
          conversations: { compactionModel: 'claude-haiku-4-5', manualCompactMode: 'claude-code', richCompaction: false },
          trackerKeys: {},
          tts: makeTtsConfig(),
        },
      } as any);
      const settings = loadSettingsApi();
      expect(settings.models.providers.anthropic).toBe(false);
      expect(settings.models.providers.kimi).toBe(true);
    });

    it('returns default remote settings when none are configured', () => {
      const settings = loadSettingsApi();
      expect(settings.remote).toEqual({
        resiliency_tier: 'ephemeral',
        max_concurrent_agents: 0,
      });
    });

    it('returns configured remote settings from config.yaml', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['anthropic']),
          apiKeys: {},
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' },
          ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
          conversations: { compactionModel: 'claude-haiku-4-5', manualCompactMode: 'claude-code', richCompaction: false },
          trackerKeys: {},
          tts: makeTtsConfig(),
          remote: { resiliencyTier: 'durable', maxConcurrentAgents: 5 },
        },
      } as any);
      const settings = loadSettingsApi();
      expect(settings.remote).toEqual({
        resiliency_tier: 'durable',
        max_concurrent_agents: 5,
      });
    });

    it('surfaces normalized tiered execution config for read-only Settings visibility', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['anthropic']),
          apiKeys: {},
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' },
          ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
          conversations: { compactionModel: 'claude-haiku-4-5', manualCompactMode: 'claude-code', richCompaction: false },
          trackerKeys: {},
          tts: makeTtsConfig(),
          tieredExecution: {
            enabled: true,
            tiers: {
              cheap: { model: 'claude-haiku-4-5', harness: 'claude-code', difficulties: ['trivial', 'simple'] },
              frontier: { model: 'claude-opus-4-8', harness: 'claude-code', difficulties: ['medium', 'complex', 'expert'] },
            },
            supervisor: { model: 'claude-opus-4-8', harness: 'claude-code', subscribe: 'flagged' },
            by_kind: {},
            byKind: {},
            feed: { callouts: 'off', exclude: [], exclude_subjects: [], max_diff_bytes: null },
            escalation: { enabled: false, retries_at_tier: 0, max_promotions: 0 },
            compaction_reroute: 'off',
            replay_threshold: 0.5,
            difficultyToTier: {
              trivial: 'cheap',
              simple: 'cheap',
              medium: 'frontier',
              complex: 'frontier',
              expert: 'frontier',
            },
          },
        },
      } as any);

      const settings = loadSettingsApi();
      expect(settings.tiered_execution?.enabled).toBe(true);
      expect(settings.tiered_execution?.tiers.cheap.model).toBe('claude-haiku-4-5');
      expect(settings.tiered_execution?.difficultyToTier?.expert).toBe('frontier');
    });

    it('does not surface legacy model-route overrides in the settings API', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['anthropic']),
          apiKeys: {},
          overrides: {
            'convoy:security-reviewer': 'claude-opus-4-6',
            'specialist-review-agent': 'claude-haiku-4-5',
          },
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' },
          ui: { openInEditorCommand: null, theme: 'broadsheet', colorTheme: { light: null, dark: null } },
          conversations: {
            compactionModel: 'claude-haiku-4-5',
            manualCompactMode: 'claude-code',
            richCompaction: false,
          },
          trackerKeys: {},
          tts: makeTtsConfig(),
        },
      } as any);

      const settings = loadSettingsApi();

      expect(settings.models).not.toHaveProperty('overrides');
      expect(settings.roles?.review?.sub?.security?.model).toBe('workhorse:expensive');
      expect(settings.roles?.review?.sub?.correctness?.model).toBe('workhorse:mid');
    });
  });

  describe('validateSettingsApi', () => {
    const validSettings: ApiSettingsConfig = {
      models: {
        providers: {
          anthropic: true,
          openai: true,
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
      api_keys: {
        openai: 'sk-test-123',
      },
    };

    it('rejects invalid remote settings', () => {
      const invalid = {
        ...validSettings,
        remote: {
          resiliency_tier: 'permanent',
          max_concurrent_agents: -1,
        },
      };
      const result = validateSettingsApi(invalid);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('remote.resiliency_tier must be ephemeral or durable');
      expect(result.errors).toContain('remote.max_concurrent_agents must be a non-negative integer');
    });

    it('accepts valid remote settings', () => {
      const settings = {
        ...validSettings,
        remote: {
          resiliency_tier: 'durable',
          max_concurrent_agents: 10,
        },
      };
      const result = validateSettingsApi(settings);
      expect(result.valid).toBe(true);
    });

    it('accepts a valid tiered_execution table', () => {
      const result = validateSettingsApi({
        ...validSettings,
        tiered_execution: validTieredExecution,
      });
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('rejects invalid tiered_execution tables with the validator message', () => {
      const result = validateSettingsApi({
        ...validSettings,
        tiered_execution: {
          ...validTieredExecution,
          tiers: {
            cheap: { model: 'claude-haiku-4-5', harness: 'claude-code', difficulties: ['trivial', 'simple'] },
          },
        },
      });
      expect(result.valid).toBe(false);
      expect(result.errors).toContain("tiered_execution difficulty 'medium' is not mapped to any tier");
    });

    it('should return valid for valid settings', () => {
      const result = validateSettingsApi(validSettings);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should reject missing models configuration', () => {
      const invalid = { ...validSettings, models: undefined } as any;
      const result = validateSettingsApi(invalid);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Missing providers configuration');
    });

    it('should reject missing providers configuration', () => {
      const invalid = {
        ...validSettings,
        models: {
          ...validSettings.models,
          providers: undefined as any,
        },
      };
      const result = validateSettingsApi(invalid);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Missing providers configuration');
    });

    describe('a Google harness other than Antigravity (PAN-7431)', () => {
      const message = 'models.provider_harnesses.google is pi. Gemini models run only through Antigravity. Select the Antigravity harness.';
      const withGoogle = (harness: string) => ({
        ...validSettings,
        models: { ...validSettings.models, provider_harnesses: { google: harness } },
      }) as ApiSettingsConfig;

      it('is an error when the save sets it anew', () => {
        const result = validateSettingsApi(withGoogle('pi'));
        expect(result.valid).toBe(false);
        expect(result.errors).toEqual([message]);
      });

      it('is only a warning when the save carries the value that is already stored', () => {
        const stored = vi.mocked(loadConfigSync)();
        vi.mocked(loadConfigSync).mockReturnValue({ ...stored, config: { ...stored.config, providerHarnesses: { google: 'pi' } } });
        try {
          const result = validateSettingsApi(withGoogle('pi'));
          expect(result).toMatchObject({ valid: true, errors: [] });
          expect(result.warnings).toContain(message);
          expect(validateSettingsApi(withGoogle('codex')).valid).toBe(false);
        } finally {
          vi.mocked(loadConfigSync).mockReturnValue(stored);
        }
      });

      it('accepts antigravity and the default', () => {
        for (const harness of ['antigravity', '']) expect(validateSettingsApi(withGoogle(harness))).toMatchObject({ valid: true });
      });
    });

    it('should reject invalid gemini thinking level', () => {
      const invalid = {
        ...validSettings,
        models: {
          ...validSettings.models,
          gemini_thinking_level: 5,
        },
      };
      const result = validateSettingsApi(invalid);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Gemini thinking level must be between 1 and 4');
    });

    it('should accept valid gemini thinking levels (1-4)', () => {
      for (let level = 1; level <= 4; level++) {
        const settings = {
          ...validSettings,
          models: {
            ...validSettings.models,
            gemini_thinking_level: level,
          },
        };
        const result = validateSettingsApi(settings);
        expect(result.valid).toBe(true);
      }
    });

    it('accepts every RoleId the RolesPanel offers (PAN-1753 frontend/backend drift)', () => {
      const testDir = dirname(fileURLToPath(import.meta.url));
      const panelSource = readFileSync(
        join(testDir, '../../src/dashboard/frontend/src/components/Settings/RolesPanel.tsx'),
        'utf8',
      );
      const unionMatch = panelSource.match(/type RoleId\s*=\s*([^;]+);/);
      expect(unionMatch).not.toBeNull();
      const panelRoleIds = [...unionMatch![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
      expect(panelRoleIds.length).toBeGreaterThan(0);

      for (const roleId of panelRoleIds) {
        const settings = {
          ...validSettings,
          roles: { [roleId]: { model: 'workhorse:mid' } },
        };
        const result = validateSettingsApi(settings);
        expect(result.errors).not.toContain(`Unknown role "${roleId}"`);
      }
    });
  });

  describe('getAvailableModelsApi', () => {
    it('should return all providers with model objects', () => {
      const models = getAvailableModelsApi();

      // All providers should be defined as arrays
      expect(models.anthropic).toBeDefined();
      expect(models.openai).toBeDefined();
      expect(models.google).toBeDefined();
      expect(models.minimax).toBeDefined();
      expect(models.zai).toBeDefined();
      expect(models.kimi).toBeDefined();
      expect(models.nous).toBeDefined();
      expect(models.dashscope).toBeDefined();

      // Each model should have id and name properties
      if (models.anthropic.length > 0) {
        expect(models.anthropic[0]).toHaveProperty('id');
        expect(models.anthropic[0]).toHaveProperty('name');
      }
    });

    it('should include all anthropic models', () => {
      const models = getAvailableModelsApi();

      const anthropicIds = models.anthropic.map(m => m.id);
      expect(anthropicIds).toContain('claude-opus-4-7');
      expect(anthropicIds).toContain('claude-sonnet-4-6');
      expect(anthropicIds).toContain('claude-haiku-4-5');
    });

    it('should include Nous Portal models as objects', () => {
      const models = getAvailableModelsApi();

      const nousIds = models.nous.map(m => m.id);
      expect(nousIds).toContain('qwen/qwen3.6-plus');
    });

    it('should include openai models as objects', () => {
      const models = getAvailableModelsApi();

      const openaiIds = models.openai.map(m => m.id);
      expect(openaiIds).not.toContain('gpt-5.5');
      expect(openaiIds).not.toContain('gpt-5.4');
      expect(openaiIds).not.toContain('gpt-5.4-mini');
      expect(openaiIds).not.toContain('gpt-5.3-codex');
      expect(openaiIds).not.toContain('gpt-5.2');
    });
  });

  describe('getMiniMaxDefaultsApi', () => {
    it('should return ApiSettingsConfig with minimax as the only enabled provider', () => {
      const settings = getMiniMaxDefaultsApi();

      expect(settings.models.providers.minimax).toBe(true);
      expect(settings.models.providers.anthropic).toBe(false);
      expect(settings.models.providers.openai).toBe(false);
      expect(settings.models.providers.google).toBe(false);
      expect(settings.models.providers.zai).toBe(false);
      expect(settings.models.providers.kimi).toBe(false);
    });

    it('should set the MiniMax workhorse slots to M4 and M3.1 Flash', () => {
      const settings = getMiniMaxDefaultsApi();

      expect(settings.workhorses).toEqual({
        expensive: 'MiniMax-M4',
        mid: 'MiniMax-M3.1-Flash',
        cheap: 'MiniMax-M3.1-Flash',
      });
    });

    it('should cover all unified roles without legacy model-route overrides', () => {
      const settings = getMiniMaxDefaultsApi();

      expect(settings.models).not.toHaveProperty('overrides');
      for (const role of ['plan', 'work', 'review', 'test', 'ship'] as const) {
        expect(settings.roles?.[role]?.model).toBeDefined();
      }
      expect(settings.roles?.work?.sub).toBeUndefined();
      expect(settings.roles?.review?.sub?.security?.model).toBeDefined();
    });

    it('should return a valid ApiSettingsConfig shape', () => {
      const settings = getMiniMaxDefaultsApi();

      expect(settings).toHaveProperty('workhorses');
      expect(settings).toHaveProperty('roles');
      expect(settings).toHaveProperty('models');
      expect(settings).toHaveProperty('models.providers');
      expect(settings.models).not.toHaveProperty('overrides');
      expect(settings).toHaveProperty('api_keys');
      expect(settings).toHaveProperty('tracker_keys');
    });

    it('getMiniMaxDefaultsApi result passes validateSettingsApi (save path is valid)', () => {
      const settings = getMiniMaxDefaultsApi();
      const result = validateSettingsApi(settings);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });
  });

  describe('validateSettingsApi provider constraints', () => {
    it('rejects settings with all providers disabled', () => {
      const settings = getMiniMaxDefaultsApi();
      const allDisabled = {
        ...settings,
        models: {
          ...settings.models,
          providers: {
            anthropic: false,
            openai: false,
            google: false,
            zai: false,
            kimi: false,
            minimax: false,
            mimo: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
      };
      const result = validateSettingsApi(allDisabled);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('At least one provider must be enabled');
    });

    it('rejects invalid provider default harnesses', () => {
      const settings = getMiniMaxDefaultsApi();
      const result = validateSettingsApi({
        ...settings,
        models: {
          ...settings.models,
          provider_harnesses: {
            openai: 'bad' as never,
          },
        },
      });

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('models.provider_harnesses.openai must be claude-code, pi, ohmypi, codex, acp, kimi-code, opencode, muse, prime-agent, grok, antigravity, or empty string');
    });
  });

  describe('saveSettingsApi', () => {
    it('round-trips default_conversation_model through save', async () => {
      const { writeFile } = await import('fs/promises');
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
          default_conversation_model: 'gpt-5.4',
        },
        api_keys: {},
      };
      await saveSettingsApi(settings);
      const callArgs = vi.mocked(writeFile).mock.calls.at(-1)!;
      const yamlContent = callArgs[1] as string;
      expect(yamlContent).toContain('default_conversation_model: gpt-5.4');
    });

    it('round-trips roles.review.stallMinutes through save (PAN-4433)', async () => {
      const { writeFile } = await import('fs/promises');
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
        api_keys: {},
        roles: { review: { model: 'claude-sonnet-4-6', stallMinutes: 5 } },
      } as ApiSettingsConfig;
      await saveSettingsApi(settings);
      const callArgs = vi.mocked(writeFile).mock.calls.at(-1)!;
      const yamlContent = callArgs[1] as string;
      expect(yamlContent).toContain('stallMinutes: 5');
    });

    it('persists provider default harnesses in object-form provider config', async () => {
      const { writeFile } = await import('fs/promises');
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: true,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            mimo: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
          provider_harnesses: {
            openai: 'codex',
          },
        },
        api_keys: {},
      };

      await saveSettingsApi(settings);

      const callArgs = vi.mocked(writeFile).mock.calls.at(-1)!;
      const yamlContent = callArgs[1] as string;
      expect(yamlContent).toContain('openai:');
      expect(yamlContent).toContain('enabled: true');
      expect(yamlContent).toContain('harness: codex');
    });

    it('getDefaultConversationModelApi prefers stored defaultConversationModel over provider heuristics', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['openai']),
          apiKeys: {},
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' as const },
          ui: { openInEditorCommand: null, theme: 'broadsheet' as const, colorTheme: { light: null, dark: null } },
          conversations: { compactionModel: 'claude-haiku-4-5' as any, manualCompactMode: 'claude-code' as const, richCompaction: false },
          trackerKeys: {},
          tts: makeTtsConfig(),
          openrouterFavorites: [],
          defaultConversationModel: 'claude-haiku-4-5',
        } as any,
      });
      const model = getDefaultConversationModelApi();
      expect(model).toBe('claude-haiku-4-5');
    });

    it('should convert ApiSettingsConfig to YAML format', async () => {
      const { writeFile } = await import('fs/promises');
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: true,
            google: false,
            minimax: true,
            zai: true,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: true,
          },
          gemini_thinking_level: 4,
        },
        api_keys: {
          openai: 'sk-test-123',
          minimax: 'minimax-test-123',
          zai: 'zai-test-123',
          dashscope: 'dashscope-test-123',
        },
      };

      // Should not throw
      await saveSettingsApi(settings);

      // Verify writeFile was called
      expect(writeFile).toHaveBeenCalled();

      // Verify the YAML content contains expected fields
      const { writeFile: mockedWriteFile } = await import('fs/promises');
      const callArgs = vi.mocked(mockedWriteFile).mock.calls.at(-1)!;
      const yamlContent = callArgs[1] as string;
      // Note: preset was removed from the API
            expect(yamlContent).toContain('anthropic: true');
      expect(yamlContent).toContain('openai: true');
      expect(yamlContent).toContain('minimax: true');
      expect(yamlContent).toContain('zai: true');
      expect(yamlContent).toContain('dashscope: true');
      expect(yamlContent).toContain('openai: sk-test-123');
      expect(yamlContent).toContain('minimax: minimax-test-123');
      expect(yamlContent).toContain('zai: zai-test-123');
      expect(yamlContent).toContain('dashscope: dashscope-test-123');
      expect(yamlContent).toContain('gemini_thinking_level: 4');
    });

    it('persists remote tier and concurrency to YAML', async () => {
      const { writeFile } = await import('fs/promises');
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
        api_keys: {},
        remote: {
          resiliency_tier: 'durable',
          max_concurrent_agents: 7,
        },
      };
      await saveSettingsApi(settings);
      const callArgs = vi.mocked(writeFile).mock.calls.at(-1)!;
      const yamlContent = callArgs[1] as string;
      expect(yamlContent).toContain('remote:');
      expect(yamlContent).toContain('resiliency_tier: durable');
      expect(yamlContent).toContain('max_concurrent_agents: 7');
    });

    it('persists background_ai.cheap_mode: false to YAML (Low-cost mode toggle sticks)', async () => {
      // Regression: writeYamlConfigPreservingComments omitted the background_ai
      // section from the persisted allow-list, so toggling Low-cost mode off
      // never reached disk and the read path defaulted cheap_mode back to true.
      const { writeFile } = await import('fs/promises');
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
        api_keys: {},
        background_ai: {
          cheap_mode: false,
          features: { conversationTitles: true },
        },
      };
      await saveSettingsApi(settings);
      const callArgs = vi.mocked(writeFile).mock.calls.at(-1)!;
      const yamlContent = callArgs[1] as string;
      expect(yamlContent).toContain('background_ai:');
      expect(yamlContent).toContain('cheap_mode: false');
    });

    it('persists tiered_execution while preserving unrelated comments and keys', async () => {
      const { readFile, writeFile } = await import('fs/promises');
      vi.mocked(readFile).mockResolvedValueOnce(`# keep this comment
custom_key: still-here
models:
  # keep provider comment
  providers:
    anthropic: true
`);
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
        api_keys: {},
        tiered_execution: validTieredExecution,
      };

      await saveSettingsApi(settings);

      const callArgs = vi.mocked(writeFile).mock.calls.at(-1)!;
      const yamlContent = String(callArgs[1]);
      expect(yamlContent).toContain('# keep this comment');
      expect(yamlContent).toContain('custom_key: still-here');
      expect(yamlContent).toContain('# keep provider comment');
      expect(yamlContent).toContain('tiered_execution:');
      expect(yamlContent).toContain('cheap:');
      expect(yamlContent).toContain('supervisor:');
      expect(yamlContent).toContain('replay_threshold: 0.5');
      expect(yamlContent).not.toContain('difficultyToTier');
    });

    it('drops a removed crew tier from config.yaml and retargets by_kind to the heir tier (PAN-4674)', async () => {
      const { readFile, writeFile } = await import('fs/promises');
      vi.mocked(readFile).mockResolvedValueOnce(`tiered_execution:
  enabled: true
  tiers:
    trivial: { model: claude-haiku-4-5, harness: claude-code, difficulties: [trivial] }
    simple-medium: { model: claude-sonnet-5, harness: claude-code, difficulties: [simple, medium] }
    complex: { model: claude-opus-5-5, harness: claude-code, difficulties: [complex] }
    expert: { model: claude-fable-5-1, harness: claude-code, difficulties: [expert] }
  supervisor: { model: claude-opus-5-5, harness: claude-code, subscribe: all }
  by_kind: { design: complex, spike: complex }
  replay_threshold: 0.5
`);
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
        api_keys: {},
        tiered_execution: {
          ...validTieredExecution,
          tiers: {
            trivial: { model: 'claude-haiku-4-5', harness: 'claude-code', difficulties: ['trivial'] },
            'simple-medium': { model: 'claude-sonnet-5', harness: 'claude-code', difficulties: ['simple', 'medium'] },
            'complex-expert': { model: 'claude-opus-5-5', harness: 'claude-code', difficulties: ['complex', 'expert'] },
          },
          by_kind: { design: 'complex-expert', spike: 'complex-expert' },
        },
      };

      await saveSettingsApi(settings);

      const written = parseYaml(String(vi.mocked(writeFile).mock.calls.at(-1)![1])) as {
        tiered_execution: { tiers: Record<string, { model: string; difficulties: string[] }>; by_kind: Record<string, string> };
      };
      expect(Object.keys(written.tiered_execution.tiers)).toEqual(['trivial', 'simple-medium', 'complex-expert']);
      expect(written.tiered_execution.tiers['complex-expert']).toMatchObject({ model: 'claude-opus-5-5', difficulties: ['complex', 'expert'] });
      expect(JSON.stringify(written.tiered_execution)).not.toContain('fable');
      expect(written.tiered_execution.by_kind).toEqual({ design: 'complex-expert', spike: 'complex-expert' });
    });

    it('rejects enabled tiered_execution with an incomplete table before writing', async () => {
      const { writeFile } = await import('fs/promises');
      vi.mocked(writeFile).mockClear();
      const settings: ApiSettingsConfig = {
        models: {
          providers: {
            anthropic: true,
            openai: false,
            google: false,
            minimax: false,
            zai: false,
            kimi: false,
            openrouter: false,
            nous: false,
            dashscope: false,
          },
        },
        api_keys: {},
        tiered_execution: {
          enabled: true,
          tiers: {},
          replay_threshold: 0.5,
        },
      };

      await expect(saveSettingsApi(settings)).rejects.toMatchObject({
        message: "tiered_execution difficulty 'trivial' is not mapped to any tier",
      });
      expect(writeFile).not.toHaveBeenCalled();
    });
  });

  describe('getDefaultConversationModelApi', () => {
    it('returns the explicitly configured default conversation model', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['openai', 'minimax']),
          apiKeys: {},
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' as const },
          ui: { openInEditorCommand: null, theme: 'broadsheet' as const, colorTheme: { light: null, dark: null } },
          conversations: { compactionModel: 'claude-haiku-4-5' as any, manualCompactMode: 'claude-code' as const, richCompaction: false },
          trackerKeys: {},
          tts: makeTtsConfig(),
          openrouterFavorites: [],
          defaultConversationModel: 'claude-haiku-4-5',
        } as any,
      });
      const model = getDefaultConversationModelApi();
      expect(model).toBe('claude-haiku-4-5');
    });

    it('returns undefined when no default conversation model is configured (PAN-2589: Settings must still render)', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: {
          preset: 'balanced',
          enabledProviders: new Set(['openai', 'minimax', 'google']),
          apiKeys: {},
          geminiThinkingLevel: 3,
          tmux: { configMode: 'managed' as const },
          ui: { openInEditorCommand: null, theme: 'broadsheet' as const, colorTheme: { light: null, dark: null } },
          conversations: { compactionModel: 'claude-haiku-4-5' as any, manualCompactMode: 'claude-code' as const, richCompaction: false },
          trackerKeys: {},
          tts: makeTtsConfig(),
          openrouterFavorites: [],
        } as any,
      });
      expect(getDefaultConversationModelApi()).toBeUndefined();
    });
  });
});

// ── OpenRouter favorites persistence ──────────────────────────────────────────

describe('OpenRouter favorites', () => {
  const baseConfig = {
    preset: 'balanced' as const,
    enabledProviders: new Set(['anthropic']) as Set<string>,
    apiKeys: {},
    geminiThinkingLevel: 3,
    tmux: { configMode: 'managed' as const },
    ui: { openInEditorCommand: null, theme: 'broadsheet' as const, colorTheme: { light: null, dark: null } },
    conversations: {
      compactionModel: 'claude-haiku-4-5' as any,
      manualCompactMode: 'claude-code' as const,
      richCompaction: false,
    },
    trackerKeys: {},
    tts: makeTtsConfig(),
    openrouterFavorites: [] as string[],
    defaultConversationModel: 'claude-sonnet-4-6' as const,
  };

  describe('getOpenRouterFavorites', () => {
    it('returns favorites stored in config', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: { ...baseConfig, openrouterFavorites: ['openai/gpt-4o', 'openai/o3'] } as any,
      });
      expect(getOpenRouterFavorites()).toEqual(['openai/gpt-4o', 'openai/o3']);
    });

    it('returns empty array when no favorites are configured', () => {
      vi.mocked(loadConfigSync).mockReturnValueOnce({
        config: { ...baseConfig, openrouterFavorites: [] } as any,
      });
      expect(getOpenRouterFavorites()).toEqual([]);
    });
  });

  describe('saveOpenRouterFavorites', () => {
    it('writes config containing the provided favorites', async () => {
      // loadSettingsApi (called inside saveOpenRouterFavorites) + saveSettingsApi each call loadConfig
      vi.mocked(loadConfigSync).mockReturnValue({
        config: { ...baseConfig, openrouterFavorites: [] } as any,
      });

      await saveOpenRouterFavorites(['openai/gpt-4o', 'openai/o3']);

      const { writeFile } = await import('fs/promises');
      expect(vi.mocked(writeFile)).toHaveBeenCalled();
      const [, writtenContent] = vi.mocked(writeFile).mock.calls.at(-1)!;
      expect(String(writtenContent)).toContain('openai/gpt-4o');
      expect(String(writtenContent)).toContain('openai/o3');
    });

    it('persists an empty array when clearing favorites', async () => {
      vi.mocked(loadConfigSync).mockReturnValue({
        config: { ...baseConfig, openrouterFavorites: ['openai/gpt-4o'] } as any,
      });

      await saveOpenRouterFavorites([]);

      const { writeFile } = await import('fs/promises');
      const [, writtenContent] = vi.mocked(writeFile).mock.calls.at(-1)!;
      // YAML dump of empty array produces "favorites: []\n" or similar
      expect(String(writtenContent)).toContain('favorites:');
    });
  });

  describe('validateSettingsApi distribution model (PAN-1832)', () => {
    const baseProviders: ApiSettingsConfig = {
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
    };

    it('accepts a valid distribution for a role model', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: {
          work: {
            model: [
              { model: 'claude-opus-4-8', weight: 70 },
              { model: 'claude-sonnet-4-6', weight: 30 },
            ],
          },
        },
      } as ApiSettingsConfig);
      expect(result.errors).toHaveLength(0);
    });

    it('rejects a distribution entry with weight 0', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: {
          work: {
            model: [{ model: 'claude-opus-4-8', weight: 0 }],
          },
        },
      } as ApiSettingsConfig);
      expect(result.errors.some((e) => /weight must be a positive integer/.test(e))).toBe(true);
    });

    it('rejects a distribution entry with negative weight', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: {
          work: {
            model: [{ model: 'claude-opus-4-8', weight: -1 }],
          },
        },
      } as ApiSettingsConfig);
      expect(result.errors.some((e) => /weight must be a positive integer/.test(e))).toBe(true);
    });

    it('rejects an empty distribution array', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: {
          work: {
            model: [],
          },
        },
      } as ApiSettingsConfig);
      expect(result.errors.some((e) => /distribution must be a non-empty array/.test(e))).toBe(true);
    });

    it('rejects a distribution on a sub-role model', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: {
          review: {
            model: 'claude-sonnet-4-6',
            sub: {
              security: {
                model: [{ model: 'claude-haiku-4-5', weight: 1 }],
              },
            },
          },
        },
      } as ApiSettingsConfig);
      expect(result.errors.some((e) => /distribution not allowed here/.test(e))).toBe(true);
    });

    it('rejects a distribution on a workhorse slot', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        workhorses: {
          mid: [{ model: 'claude-sonnet-4-6', weight: 1 }] as unknown as string,
        },
      } as ApiSettingsConfig);
      expect(result.errors.some((e) => /distribution not allowed here/.test(e))).toBe(true);
    });

    it('rejects a roles.review.stallMinutes that is not a positive integer (PAN-4433)', () => {
      for (const stallMinutes of [0, -1, 1.5, '5']) {
        const result = validateSettingsApi({
          ...baseProviders,
          roles: { review: { model: 'claude-sonnet-4-6', stallMinutes } },
        } as unknown as ApiSettingsConfig);
        expect(result.errors).toContain('roles.review.stallMinutes must be a positive integer');
      }
    });

    it('accepts a positive integer roles.review.stallMinutes (PAN-4433)', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: { review: { model: 'claude-sonnet-4-6', stallMinutes: 5 } },
      } as ApiSettingsConfig);
      expect(result.errors).toHaveLength(0);
    });

    it('scalar role model still validates correctly (back-compat)', () => {
      const result = validateSettingsApi({
        ...baseProviders,
        roles: { work: { model: 'claude-sonnet-4-6' } },
      } as ApiSettingsConfig);
      expect(result.errors).toHaveLength(0);
    });
  });
});

describe('Jira tracker keys (PAN-5152)', () => {
  const jiraEnvKeys = ['JIRA_API_TOKEN', 'JIRA_EMAIL', 'JIRA_BASE_URL', 'OVERDECK_HOME'] as const;
  let savedEnv: Record<string, string | undefined>;
  let isolatedHome: string;

  beforeEach(() => {
    savedEnv = Object.fromEntries(jiraEnvKeys.map(key => [key, process.env[key]]));
    isolatedHome = mkdtempSync(join(tmpdir(), 'pan-5152-jira-'));
  });

  afterEach(() => {
    for (const key of jiraEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(isolatedHome, { recursive: true, force: true });
    vi.resetModules();
  });

  it('fills trackerKeys.jira, jiraEmail and jiraBaseUrl from the environment', async () => {
    const fakeToken = ['fake', 'jira', 'token'].join('-');
    process.env.OVERDECK_HOME = isolatedHome;
    process.env.JIRA_API_TOKEN = fakeToken;
    process.env.JIRA_EMAIL = 'dev@example.com';
    process.env.JIRA_BASE_URL = 'https://acme.atlassian.net';
    vi.resetModules();
    const actual = await vi.importActual<typeof import('../../src/lib/config-yaml.js')>('../../src/lib/config-yaml.js');
    const { config } = actual.loadConfigSync();
    expect(config.trackerKeys.jira).toBe(fakeToken);
    expect(config.trackerKeys.jiraEmail).toBe('dev@example.com');
    expect(config.trackerKeys.jiraBaseUrl).toBe('https://acme.atlassian.net');
  });

  it('round-trips tracker_keys.jira_email and jira_base_url from PUT to GET', async () => {
    const { writeFile } = await import('fs/promises');
    const { mergeConfigs } = await vi.importActual<typeof import('../../src/lib/config-yaml.js')>('../../src/lib/config-yaml.js');
    const settings: ApiSettingsConfig = {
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
      },
      api_keys: {},
      tracker_keys: { jira_email: 'dev@example.com', jira_base_url: 'https://acme.atlassian.net' },
    };
    await saveSettingsApi(settings);
    const yamlContent = vi.mocked(writeFile).mock.calls.at(-1)![1] as string;
    const written = parseYaml(yamlContent);
    expect(written.tracker_keys).toMatchObject({ jira_email: 'dev@example.com', jira_base_url: 'https://acme.atlassian.net' });

    const { config: merged } = mergeConfigs(written);
    const base = loadConfigSync();
    vi.mocked(loadConfigSync).mockReturnValueOnce({ ...base, config: { ...base.config, trackerKeys: merged.trackerKeys } });
    const readBack = loadSettingsApi();
    expect(readBack.tracker_keys).toMatchObject({ jira_email: 'dev@example.com', jira_base_url: 'https://acme.atlassian.net' });
    expect(readBack.tracker_keys).not.toHaveProperty('jiraEmail');
    expect(readBack.tracker_keys).not.toHaveProperty('jiraBaseUrl');
  });

  it('saveJiraToken writes only the given fields over a fresh read (PAN-8217)', async () => {
    const { writeFile } = await import('fs/promises');
    const base = loadConfigSync();
    const stored = { ...base, config: { ...base.config, trackerKeys: { linear: 'linear-key', jira: 'old-value', jiraBaseUrl: 'https://acme.atlassian.net' } } };
    vi.mocked(loadConfigSync).mockReturnValueOnce(stored).mockReturnValueOnce(stored);
    await saveJiraToken({ jira: 'new-value', jira_email: 'dev@example.com' });
    const written = parseYaml(vi.mocked(writeFile).mock.calls.at(-1)![1] as string);
    expect(written.tracker_keys).toEqual({ linear: 'linear-key', jira: 'new-value', jira_email: 'dev@example.com', jira_base_url: 'https://acme.atlassian.net' });
  });
});
