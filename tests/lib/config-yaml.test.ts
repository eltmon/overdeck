import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, writeFileSync, unlinkSync, mkdirSync, rmSync, readFileSync, utimesSync } from 'fs';
import { join } from 'path';
import {
  loadConfigSync,
  hasProjectConfig,
  hasGlobalConfig,
  getGlobalConfigPath,
  getProjectConfigPath,
  mergeConfigs,
} from '../../src/lib/config-yaml.js';

describe('config-yaml', () => {
  const testDir = join(process.cwd(), '.test-config-yaml');
  const testGlobalConfig = join(testDir, 'global-config.yaml');
  const testProjectConfig = join(testDir, 'project', '.pan.yaml');

  beforeEach(() => {
    // Create test directories
    mkdirSync(testDir, { recursive: true });
    mkdirSync(join(testDir, 'project', '.git'), { recursive: true });
  });

  afterEach(() => {
    // Clean up test files
    if (existsSync(testDir)) {
      rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('loadConfig', () => {
    it.skip('should return default config when no config files exist', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      const config = loadConfigSync();

      expect(config).toBeDefined();
      expect(config.preset).toBe('balanced');
      expect(config.enabledProviders).toContain('anthropic');
      expect(config.geminiThinkingLevel).toBe(3);
    });

    it.skip('should load global config when it exists', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      // Write test global config
      const yamlContent = `
models:
  preset: premium
  providers:
    anthropic: true
    openai: true
    google: false
    zai: false
`;
      writeFileSync(testGlobalConfig, yamlContent, 'utf-8');

      // Mock the global config path
      process.env.HOME = testDir;

      const config = loadConfigSync();

      expect(config.preset).toBe('premium');
      expect(config.enabledProviders.has('openai')).toBe(true);
      expect(config.enabledProviders.has('google')).toBe(false);
    });

    it('should enable quantumllama from QUANTUMLLAMA_API_KEY env (PAN-3252)', async () => {
      const prevHome = process.env.HOME;
      process.env.HOME = testDir;
      process.env.QUANTUMLLAMA_API_KEY = 'ql-env-key';
      try {
        vi.resetModules();
        const { loadConfigSync: loadIsolatedConfigSync } = await import('../../src/lib/config-yaml.js');
        const { config } = loadIsolatedConfigSync();
        expect(config.apiKeys.quantumllama).toBe('ql-env-key');
        expect(config.enabledProviders.has('quantumllama')).toBe(true);
      } finally {
        delete process.env.QUANTUMLLAMA_API_KEY;
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        vi.resetModules();
      }
    });

    it('PAN-6441: loadConfigSync skips mtime stat checks within the stat cooldown window and invalidates on clearConfigCache', async () => {
      const prevOverdeckHome = process.env.OVERDECK_HOME;
      const overdeckHome = join(testDir, 'cooldown-home');
      mkdirSync(overdeckHome, { recursive: true });
      const configPath = join(overdeckHome, 'config.yaml');
      writeFileSync(configPath, 'resources:\n  quality_gate_slots: 3\n', 'utf-8');
      process.env.OVERDECK_HOME = overdeckHome;
      vi.useFakeTimers();
      try {
        vi.resetModules();
        const isolated = await import('../../src/lib/config-yaml.js');
        isolated.__setConfigStatCooldownMsForTests(1_000);
        expect(isolated.loadConfigSync().config.resources.qualityGateSlots).toBe(3);

        // A write inside the window is not seen: the mtimes are not re-checked.
        writeFileSync(configPath, 'resources:\n  quality_gate_slots: 4\n', 'utf-8');
        vi.advanceTimersByTime(999);
        expect(isolated.loadConfigSync().config.resources.qualityGateSlots).toBe(3);

        // clearConfigCache() invalidates at once.
        isolated.clearConfigCache();
        expect(isolated.loadConfigSync().config.resources.qualityGateSlots).toBe(4);

        // After the window, the mtime check runs again and sees a new write.
        writeFileSync(configPath, 'resources:\n  quality_gate_slots: 12\n', 'utf-8');
        utimesSync(configPath, 2_000_000_000, 2_000_000_000); // a distinct mtime, whatever the fs resolution
        vi.advanceTimersByTime(1_000);
        expect(isolated.loadConfigSync().config.resources.qualityGateSlots).toBe(12);
      } finally {
        vi.useRealTimers();
        if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
        else process.env.OVERDECK_HOME = prevOverdeckHome;
        vi.resetModules();
      }
    });

    // Loads `original` as the global config.yaml twice (cache cleared between) in a
    // fresh module instance, so the module-level warn-once guard starts clean.
    async function loadRetiredOverridesConfig(original: string) {
      const prevOverdeckHome = process.env.OVERDECK_HOME;
      const overdeckHome = join(testDir, 'overdeck-home');
      mkdirSync(overdeckHome, { recursive: true });
      const configPath = join(overdeckHome, 'config.yaml');
      writeFileSync(configPath, original, 'utf-8');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      process.env.OVERDECK_HOME = overdeckHome;
      try {
        vi.resetModules();
        const isolated = await import('../../src/lib/config-yaml.js');
        expect(isolated.getGlobalConfigPath()).toBe(configPath);

        const { config } = isolated.loadConfigSync();
        isolated.clearConfigCache();
        isolated.loadConfigSync();

        return {
          config,
          configPath,
          fileAfter: readFileSync(configPath, 'utf-8'),
          backupExists: existsSync(`${configPath}.bak`),
          overridesWarnings: warn.mock.calls.filter(([msg]) => String(msg).includes('models.overrides')),
        };
      } finally {
        warn.mockRestore();
        if (prevOverdeckHome === undefined) delete process.env.OVERDECK_HOME;
        else process.env.OVERDECK_HOME = prevOverdeckHome;
        vi.resetModules();
      }
    }

    it('loads a config that still carries the retired models.overrides key without rewriting it, and warns once (#4131)', async () => {
      // claude-opus-4-5 is a deprecated ID: the old load-time migration rewrote it and wrote config.yaml.bak.
      const original = [
        '# operator comment',
        'models:',
        '  overrides:',
        '    issue-agent:planning: claude-opus-4-5',
        '    review:security: claude-sonnet-4-5',
        'roles:',
        '  work:',
        '    model: claude-sonnet-4-6',
        '',
      ].join('\n');

      const result = await loadRetiredOverridesConfig(original);

      expect(result.fileAfter).toBe(original);
      expect(result.backupExists).toBe(false);
      expect(result.config.roles?.work?.model).toBe('claude-sonnet-4-6');
      expect(result.config).not.toHaveProperty('overrides');
      expect(result.overridesWarnings).toHaveLength(1);
    });

    it('does not warn for an empty models.overrides map, as pan admin migrate-config wrote (#4131)', async () => {
      const original = [
        'models:',
        '  providers:',
        '    anthropic: true',
        '  overrides: {}',
        '',
      ].join('\n');

      const result = await loadRetiredOverridesConfig(original);

      expect(result.fileAfter).toBe(original);
      expect(result.config).not.toHaveProperty('overrides');
      expect(result.overridesWarnings).toHaveLength(0);
    });

    it.skip('should merge project config with higher precedence', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      // Write global config
      const globalYaml = `
models:
  preset: balanced
  providers:
    anthropic: true
    openai: true
`;
      writeFileSync(testGlobalConfig, globalYaml, 'utf-8');

      // Write project config
      const projectYaml = `
models:
  preset: premium
`;
      writeFileSync(testProjectConfig, projectYaml, 'utf-8');

      const config = loadConfigSync();

      expect(config.preset).toBe('premium');
    });

    it.skip('should handle legacy api_keys format', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      const yamlContent = `
api_keys:
  openai: sk-test-123
  google: AIza-test-456
`;
      writeFileSync(testGlobalConfig, yamlContent, 'utf-8');

      const config = loadConfigSync();

      expect(config.apiKeys.openai).toBe('sk-test-123');
      expect(config.apiKeys.google).toBe('AIza-test-456');
      expect(config.enabledProviders.has('openai')).toBe(true);
      expect(config.enabledProviders.has('google')).toBe(true);
    });

    it.skip('should resolve environment variables in API keys', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      process.env.TEST_OPENAI_KEY = 'sk-from-env';

      const yamlContent = `
api_keys:
  openai: $TEST_OPENAI_KEY
`;
      writeFileSync(testGlobalConfig, yamlContent, 'utf-8');

      const config = loadConfigSync();

      expect(config.apiKeys.openai).toBe('sk-from-env');

      delete process.env.TEST_OPENAI_KEY;
    });

    it('normalizes DashScope provider and API key from models.providers', () => {
      const { config } = mergeConfigs({
        models: {
          providers: {
            anthropic: false,
            dashscope: { enabled: true, api_key: 'dashscope-test-key' },
          },
        },
      });

      expect(config.enabledProviders.has('anthropic')).toBe(false);
      expect(config.enabledProviders.has('dashscope')).toBe(true);
      expect(config.apiKeys.dashscope).toBe('dashscope-test-key');
    });

    it('normalizes provider default harnesses from object provider config', () => {
      const { config } = mergeConfigs({
        models: {
          providers: {
            openai: { enabled: true, harness: 'codex' },
          },
        },
      });

      expect(config.enabledProviders.has('openai')).toBe(true);
      expect(config.providerHarnesses.openai).toBe('codex');
    });

    it('carries Anthropic auth mode and plan into normalized config (ToS gate input)', () => {
      const { config } = mergeConfigs({
        models: {
          providers: {
            anthropic: { enabled: true, auth: 'subscription', plan: 'max' },
          },
        },
      });

      expect(config.enabledProviders.has('anthropic')).toBe(true);
      expect(config.providerAuth.anthropic).toBe('subscription');
      expect(config.providerPlan.anthropic).toBe('max');
    });

    it('rejects invalid provider default harnesses', () => {
      expect(() => mergeConfigs({
        models: {
          providers: {
            openai: { enabled: true, harness: 'bad' as never },
          },
        },
      })).toThrow('models.providers.openai.harness must be claude-code, pi, ohmypi, codex, acp, kimi-code, opencode, muse, prime-agent, grok, or antigravity');
    });

    it('accepts prime-agent as a provider default harness (PAN-3668)', () => {
      const { config } = mergeConfigs({
        models: {
          providers: {
            openai: { enabled: true, harness: 'prime-agent' },
          },
        },
      });

      expect(config.providerHarnesses.openai).toBe('prime-agent');
    });

    it('enables the grok provider with the grok harness (PAN-5078)', () => {
      const { config } = mergeConfigs({
        models: {
          providers: {
            grok: { enabled: true, harness: 'grok' },
          },
        },
      });

      expect(config.enabledProviders.has('grok')).toBe(true);
      expect(config.providerHarnesses.grok).toBe('grok');
    });

    it('accepts grok as a role harness (PAN-5078)', () => {
      expect(() => mergeConfigs({ roles: { work: { model: 'grok/grok-4.6', harness: 'grok' } } })).not.toThrow();
    });

    it('accepts antigravity as a role harness and a Google provider harness (PAN-5587)', () => {
      expect(() => mergeConfigs({ roles: { work: { model: 'gemini-4-argon', harness: 'antigravity' } } })).not.toThrow();
      const { config } = mergeConfigs({
        models: {
          providers: {
            google: { enabled: true, harness: 'antigravity' },
          },
        },
      });
      expect(config.providerHarnesses.google).toBe('antigravity');
    });

    it('normalizes legacy DashScope API keys without re-enabling an explicitly disabled provider', () => {
      const { config } = mergeConfigs({
        models: { providers: { anthropic: false, dashscope: false } },
        api_keys: { dashscope: 'dashscope-test-key' },
      });

      expect(config.apiKeys.dashscope).toBe('dashscope-test-key');
      expect(config.enabledProviders.has('dashscope')).toBe(false);
    });


    it('defaults memory governor swap runway and PSI thresholds', () => {
      expect(mergeConfigs().config.resources).toMatchObject({
        governorSwapSoftFreePercent: 25,
        governorSwapRecoveryFreePercent: 50,
        governorPsiFullShedAvg10: 1,
        governorPsiCalmReadmitAvg10: 0.05,
        governorPsiCalmWindowMs: 600_000,
        governorCpuSoftLoadPerCore: 1.5,
        governorCpuRecoveryLoadPerCore: 1,
      });
    });

    it('defaults the PAN-4311 CPU weight, nice and PSI keys', () => {
      expect(mergeConfigs().config.resources).toMatchObject({
        dashboardCpuWeight: 1000,
        verificationCpuWeight: 20,
        agentNice: 10,
        laneNice: 15,
        governorCpuPsiHoldAvg60: 50,
        governorCpuPsiRecoveryAvg60: 25,
        governorCpuHoldDispatch: false,
        qualityGateSlots: 2,
        qualityGatePsiStartAvg10: 25,
        qualityGateCpuBypassMinutes: 10,
        qualityGateStarvationMinutes: 15,
      });
    });

    it('applies valid PAN-4311 CPU overrides', () => {
      expect(mergeConfigs({
        resources: {
          dashboard_cpu_weight: 400,
          verification_cpu_weight: 35,
          agent_nice: 5,
          lane_nice: 19,
          governor_cpu_psi_hold_avg60: 60,
          governor_cpu_psi_recovery_avg60: 30,
          governor_cpu_hold_dispatch: true,
          quality_gate_slots: 3,
          quality_gate_psi_start_avg10: 40,
          quality_gate_cpu_bypass_minutes: 5,
          quality_gate_starvation_minutes: 20,
        },
      }).config.resources).toMatchObject({
        dashboardCpuWeight: 400,
        verificationCpuWeight: 35,
        agentNice: 5,
        laneNice: 19,
        governorCpuPsiHoldAvg60: 60,
        governorCpuPsiRecoveryAvg60: 30,
        governorCpuHoldDispatch: true,
        qualityGateSlots: 3,
        qualityGatePsiStartAvg10: 40,
        qualityGateCpuBypassMinutes: 5,
        qualityGateStarvationMinutes: 20,
      });
    });

    it('ignores out-of-range PAN-4311 CPU values and keeps the defaults', () => {
      expect(mergeConfigs({
        resources: {
          dashboard_cpu_weight: 0,
          verification_cpu_weight: 10_001,
          agent_nice: 25,
          lane_nice: 2.5,
          governor_cpu_psi_hold_avg60: 101,
          governor_cpu_psi_recovery_avg60: -1,
          governor_cpu_hold_dispatch: 'yes' as never,
          quality_gate_slots: 0,
          quality_gate_psi_start_avg10: 0,
          quality_gate_cpu_bypass_minutes: 30,
          quality_gate_starvation_minutes: 0,
        },
      }).config.resources).toMatchObject({
        dashboardCpuWeight: 1000,
        verificationCpuWeight: 20,
        agentNice: 10,
        laneNice: 15,
        governorCpuPsiHoldAvg60: 50,
        governorCpuPsiRecoveryAvg60: 25,
        governorCpuHoldDispatch: false,
        qualityGateSlots: 2,
        qualityGatePsiStartAvg10: 25,
        qualityGateCpuBypassMinutes: 10,
        qualityGateStarvationMinutes: 15,
      });
    });

    it.each([0, 30])('ignores quality_gate_starvation_minutes %s and keeps the default of 15 (PAN-5621)', (minutes) => {
      expect(mergeConfigs({
        resources: { quality_gate_starvation_minutes: minutes },
      }).config.resources.qualityGateStarvationMinutes).toBe(15);
    });

    it.each([1.5, 17])('ignores quality_gate_slots %s and keeps the default of 2 (PAN-4546)', (slots) => {
      expect(mergeConfigs({ resources: { quality_gate_slots: slots } }).config.resources.qualityGateSlots).toBe(2);
    });

    it('warns and falls back to defaults when CPU PSI recovery is at or above hold', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { resources } = mergeConfigs({
          resources: {
            governor_cpu_psi_hold_avg60: 40,
            governor_cpu_psi_recovery_avg60: 45,
          },
        }).config;
        expect(resources.governorCpuPsiHoldAvg60).toBe(50);
        expect(resources.governorCpuPsiRecoveryAvg60).toBe(25);
        expect(warn).toHaveBeenCalledWith(expect.stringMatching(
          /governor_cpu_psi_recovery_avg60 must be lower than resources\.governor_cpu_psi_hold_avg60/,
        ));
      } finally {
        warn.mockRestore();
      }
    });

    it('rejects CPU governor recovery at or above the soft threshold', () => {
      expect(() => mergeConfigs({
        resources: {
          governor_cpu_soft_load_per_core: 1.5,
          governor_cpu_recovery_load_per_core: 1.5,
        },
      })).toThrow('recovery_load_per_core must be lower than');
    });

    it('normalizes memory governor swap runway config', () => {
      expect(mergeConfigs({
        resources: {
          governor_swap_soft_free_percent: 30,
          governor_swap_recovery_free_percent: 60,
          governor_psi_full_shed_avg10: 2.5,
          governor_psi_calm_readmit_avg10: 0.02,
          governor_psi_calm_window_ms: 300_000,
        },
      }).config.resources).toMatchObject({
        governorSwapSoftFreePercent: 30,
        governorSwapRecoveryFreePercent: 60,
        governorPsiFullShedAvg10: 2.5,
        governorPsiCalmReadmitAvg10: 0.02,
        governorPsiCalmWindowMs: 300_000,
      });

      expect(mergeConfigs({
        resources: {
          governor_swap_soft_free_percent: 95,
          governor_swap_recovery_free_percent: 20,
        },
      }).config.resources.governorSwapRecoveryFreePercent).toBe(100);
    });

    it('retains calm-PSI defaults for unsafe numeric values', () => {
      expect(mergeConfigs({
        resources: { governor_psi_calm_readmit_avg10: 0 },
      }).config.resources.governorPsiCalmReadmitAvg10).toBe(0);

      for (const governor_psi_calm_readmit_avg10 of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(mergeConfigs({
          resources: { governor_psi_calm_readmit_avg10 },
        }).config.resources.governorPsiCalmReadmitAvg10).toBe(0.05);
      }

      for (const governor_psi_calm_window_ms of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        expect(mergeConfigs({
          resources: { governor_psi_calm_window_ms },
        }).config.resources.governorPsiCalmWindowMs).toBe(600_000);
      }
    });

    it('normalizes compliance mode with advisory as the default', () => {
      expect(mergeConfigs().config.compliance.mode).toBe('advisory');
      expect(mergeConfigs({ compliance: { mode: 'off' } }).config.compliance.mode).toBe('off');
      expect(mergeConfigs({ compliance: { mode: 'advisory' } }).config.compliance.mode).toBe('advisory');
      expect(mergeConfigs({ compliance: { mode: 'enforcing' } }).config.compliance.mode).toBe('enforcing');
    });

    it('rejects unknown compliance modes', () => {
      expect(() => mergeConfigs({ compliance: { mode: 'strict' } } as never)).toThrow(
        'config.yaml: compliance.mode must be off, advisory, enforcing',
      );
    });

    it('normalizes low-cost registry classification config', () => {
      expect(mergeConfigs().config.registry.classification).toEqual({
        enabled: true,
        provider: 'cliproxy',
        model: 'gpt-4.1-nano',
        perDayCostCapUsd: 1,
      });

      expect(mergeConfigs({
        registry: {
          classification: {
            enabled: false,
            provider: 'anthropic',
            model: 'claude-haiku-4-5',
            per_day_cost_cap_usd: 0.25,
          },
        },
      }).config.registry.classification).toEqual({
        enabled: false,
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        perDayCostCapUsd: 0.25,
      });
    });

    it('normalizes remote tier and concurrency settings', () => {
      expect(mergeConfigs().config.remote).toBeUndefined();

      const { config } = mergeConfigs({
        remote: {
          resiliency_tier: 'durable',
          max_concurrent_agents: 5,
        },
      });

      expect(config.remote).toEqual({
        resiliencyTier: 'durable',
        maxConcurrentAgents: 5,
      });
    });

    it('rejects invalid remote settings', () => {
      expect(() => mergeConfigs({
        remote: { resiliency_tier: 'permanent' },
      } as never)).toThrow('config.yaml: remote.resiliency_tier must be one of ephemeral, durable');

      expect(() => mergeConfigs({
        remote: { max_concurrent_agents: -1 },
      } as never)).toThrow('config.yaml: remote.max_concurrent_agents must be a non-negative integer');

      expect(() => mergeConfigs({
        remote: { max_concurrent_agents: 1.5 },
      } as never)).toThrow('config.yaml: remote.max_concurrent_agents must be a non-negative integer');
    });
  });

  describe('hasGlobalConfig', () => {
    it.skip('should return false when global config does not exist', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      expect(hasGlobalConfig()).toBe(false);
    });

    it.skip('should return true when global config exists', () => {
      // Skipped: Cannot isolate from real config file without mocking module-level imports
      writeFileSync(testGlobalConfig, 'models: {}', 'utf-8');
      process.env.HOME = testDir;

      expect(hasGlobalConfig()).toBe(true);
    });
  });

  describe('hasProjectConfig', () => {
    it.skip('should return false when not in a git project', () => {
      // Skipped: process.chdir() not supported in Vitest workers
      process.chdir(testDir);
      expect(hasProjectConfig()).toBe(false);
    });

    it.skip('should return false when in git project but no config exists', () => {
      // Skipped: process.chdir() not supported in Vitest workers
      process.chdir(join(testDir, 'project'));
      expect(hasProjectConfig()).toBe(false);
    });

    it.skip('should return true when project config exists', () => {
      // Skipped: process.chdir() not supported in Vitest workers
      writeFileSync(testProjectConfig, 'models: {}', 'utf-8');
      process.chdir(join(testDir, 'project'));

      expect(hasProjectConfig()).toBe(true);
    });
  });

  describe('getGlobalConfigPath', () => {
    it('should return the config path under OVERDECK_HOME', () => {
      expect(getGlobalConfigPath()).toBe(join(process.env.OVERDECK_HOME!, 'config.yaml'));
    });
  });

  describe('getProjectConfigPath', () => {
    it.skip('should return null when not in a git project', () => {
      // Skipped: process.chdir() not supported in Vitest workers
      process.chdir(testDir);
      const path = getProjectConfigPath();
      expect(path).toBeNull();
    });

    it.skip('should return path to project config when in git project', () => {
      // Skipped: process.chdir() not supported in Vitest workers
      process.chdir(join(testDir, 'project'));
      const path = getProjectConfigPath();

      expect(path).toBeDefined();
      expect(path).toContain('.pan.yaml');
    });
  });
});
