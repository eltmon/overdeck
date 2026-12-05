/**
 * PAN-6054 WI-5: the `usage` block of the settings API — validation,
 * defaults, and a real save/load round trip against a temp OVERDECK_HOME.
 */
import { readFileSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';

const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-api-usage-home-'));
  fs.writeFileSync(
    path.join(home, 'config.yaml'),
    '# a comment the save must keep\nunrelated_key: keep-me\n',
    'utf8',
  );
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

import { loadSettingsApi, saveSettingsApi, validateSettingsApi, type ApiSettingsConfig } from '../settings-api.js';
import { invalidatePlanUsageConfig, readPlanUsageConfig } from '../plan-usage/config.js';
import { usageSettingsFromConfig, validateUsageSettings } from '../settings-api-usage.js';
import { savePreferredAccount } from '../plan-usage/preferred-accounts.js';

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('validateUsageSettings', () => {
  it('rejects a refresh_minutes outside 1/5/15', () => {
    const errors: string[] = [];
    validateUsageSettings({ refresh_minutes: 2 }, errors);
    expect(errors.some((e) => e.includes('usage.refresh_minutes'))).toBe(true);
  });

  it('rejects a non-boolean claude_polling', () => {
    const errors: string[] = [];
    validateUsageSettings({ claude_polling: 'yes' }, errors);
    expect(errors.some((e) => e.includes('usage.claude_polling'))).toBe(true);
  });

  it('accepts valid values', () => {
    const errors: string[] = [];
    validateUsageSettings({ claude_polling: false, refresh_minutes: 15 }, errors);
    expect(errors).toEqual([]);
  });

  // PAN-6057 config.ac2
  it('rejects an out-of-range warn_percent, a bad fallback_model and an unknown idle_compaction, one error each', () => {
    const errors: string[] = [];
    validateUsageSettings({ warn_percent: 101, fallback_model: 'a b', idle_compaction: 'sometimes' as never }, errors);
    expect(errors).toHaveLength(3);
    expect(errors.filter((e) => e.startsWith('usage.warn_percent must '))).toHaveLength(1);
    expect(errors.filter((e) => e.startsWith('usage.fallback_model must '))).toHaveLength(1);
    expect(errors.filter((e) => e.startsWith('usage.idle_compaction must '))).toHaveLength(1);
  });

  it('rejects non-boolean notify, auto_continue and snooze_limited', () => {
    const errors: string[] = [];
    validateUsageSettings({ notify: 'yes', auto_continue: 1, snooze_limited: 'no' } as never, errors);
    expect(errors).toEqual([
      'usage.notify must be true or false',
      'usage.auto_continue must be true or false',
      'usage.snooze_limited must be true or false',
    ]);
  });

  it('accepts the S4 limit settings, including a null fallback_model', () => {
    const errors: string[] = [];
    validateUsageSettings(
      {
        warn_percent: 50,
        notify: false,
        auto_continue: true,
        snooze_limited: true,
        fallback_model: 'claude-sonnet-5-5[1m]',
        idle_compaction: 'never',
      },
      errors,
    );
    validateUsageSettings({ fallback_model: null, warn_percent: 99 }, errors);
    expect(errors).toEqual([]);
  });

  // PAN-6055 D-3: access and sources are written only by the plan-usage routes.
  it('refuses usage.access and usage.sources', () => {
    const errors: string[] = [];
    validateUsageSettings({ access: { copilot: 'allowed' }, sources: [] }, errors);
    expect(errors).toContain('usage.access is not a settings field');
    expect(errors).toContain('usage.sources is not a settings field');
  });

  it('accepts zai_site z.ai or bigmodel only', () => {
    const ok: string[] = [];
    validateUsageSettings({ zai_site: 'bigmodel' }, ok);
    expect(ok).toEqual([]);
    const bad: string[] = [];
    validateUsageSettings({ zai_site: 'z.ai.cn' }, bad);
    expect(bad).toEqual(['usage.zai_site must be z.ai or bigmodel']);
  });

  it('is wired into validateSettingsApi', () => {
    const errors = validateSettingsApi({ usage: { refresh_minutes: 2 } } as Partial<ApiSettingsConfig> as ApiSettingsConfig).errors;
    expect(errors.some((e) => e.includes('usage.refresh_minutes'))).toBe(true);
  });
});

describe('usageSettingsFromConfig', () => {
  // PAN-6057 config.ac3
  it('returns all eight usage keys with their defaults, fallback_model null, when there is no usage block', () => {
    invalidatePlanUsageConfig();
    expect(usageSettingsFromConfig()).toEqual({
      claude_polling: true,
      refresh_minutes: 5,
      zai_site: 'z.ai',
      warn_percent: 80,
      notify: true,
      auto_continue: true,
      snooze_limited: false,
      fallback_model: null,
      idle_compaction: 'on_return',
      model_prices: {},
    });
  });
});

describe('saveSettingsApi — usage round trip', () => {
  it('persists the usage block, keeping unrelated keys and comments', async () => {
    const current = loadSettingsApi();
    await saveSettingsApi({ ...current, usage: { claude_polling: false, refresh_minutes: 15 } });

    const yaml = readFileSync(`${overdeckHome}/config.yaml`, 'utf8');
    expect(yaml).toContain('a comment the save must keep');
    expect(yaml).toContain('unrelated_key: keep-me');
    expect(yaml).toMatch(/usage:\s*\n\s*claude_polling: false\s*\n\s*refresh_minutes: 15/);

    expect(readPlanUsageConfig()).toMatchObject({ claudePolling: false, refreshMinutes: 15 });
    expect(loadSettingsApi().usage).toMatchObject({ claude_polling: false, refresh_minutes: 15 });
  });

  // PAN-6057 config.ac4
  it('round-trips a saved fallback_model and clears it with null', async () => {
    await saveSettingsApi({ ...loadSettingsApi(), usage: { fallback_model: 'gpt-5.5', warn_percent: 90 } });
    invalidatePlanUsageConfig();
    expect(readPlanUsageConfig()).toMatchObject({ fallbackModel: 'gpt-5.5', warnPercent: 90 });
    expect(loadSettingsApi().usage).toMatchObject({ fallback_model: 'gpt-5.5', warn_percent: 90 });

    await saveSettingsApi({ ...loadSettingsApi(), usage: { fallback_model: null } });
    invalidatePlanUsageConfig();
    expect(readPlanUsageConfig().fallbackModel).toBeNull();
    expect(loadSettingsApi().usage?.fallback_model).toBeNull();
  });

  it('keeps a pinned account through a Settings save and never exposes it (PAN-6058)', async () => {
    await savePreferredAccount('codex', 'codex:pool:work.json');
    const current = loadSettingsApi();
    expect(current.usage).toMatchObject({ claude_polling: false, refresh_minutes: 15 });
    await saveSettingsApi({ ...current, usage: { claude_polling: true, refresh_minutes: 5 } });

    expect(readPlanUsageConfig()).toMatchObject({ claudePolling: true, refreshMinutes: 5, preferredAccounts: { claude: null, codex: 'codex:pool:work.json' } });
    expect(JSON.stringify(loadSettingsApi())).not.toContain('work.json');
  });
});

describe('validateUsageSettings — model_prices (PAN-6056)', () => {
  it('reports a non-numeric rate with its model and field', () => {
    const errors: string[] = [];
    validateUsageSettings({ model_prices: { m1: { output: 'x' } } }, errors);
    expect(errors).toContain('usage.model_prices.m1.output must be a number ≥ 0');
  });

  it('reports a negative rate and an empty map_to', () => {
    const errors: string[] = [];
    validateUsageSettings({ model_prices: { m1: { input: -1 }, m2: { map_to: ' ' } } }, errors);
    expect(errors).toContain('usage.model_prices.m1.input must be a number ≥ 0');
    expect(errors).toContain('usage.model_prices.m2.map_to must be a non-empty string');
  });

  it('accepts overrides and mappings', () => {
    const errors: string[] = [];
    validateUsageSettings({ model_prices: { m1: { input: 1, output: 0, cache_read: 0.1 }, m2: { map_to: 'gpt-5.5' } } }, errors);
    expect(errors).toEqual([]);
  });
});

describe('saveSettingsApi — model_prices round trip (PAN-6056)', () => {
  it('replaces the whole map on save and keeps it when a save omits it', async () => {
    await saveSettingsApi({ ...loadSettingsApi(), usage: { model_prices: { a: { input: 1 } } } });
    expect(loadSettingsApi().usage?.model_prices).toEqual({ a: { input: 1 } });

    await saveSettingsApi({ ...loadSettingsApi(), usage: { model_prices: {} } });
    const cleared = readFileSync(`${overdeckHome}/config.yaml`, 'utf8');
    expect(cleared).not.toMatch(/^\s+a:/m);
    expect(loadSettingsApi().usage?.model_prices).toEqual({});

    await saveSettingsApi({ ...loadSettingsApi(), usage: { model_prices: { b: { output: 3 } } } });
    await saveSettingsApi({ ...loadSettingsApi(), usage: { claude_polling: true } });
    const kept = readFileSync(`${overdeckHome}/config.yaml`, 'utf8');
    expect(kept).toMatch(/model_prices:\s*\n\s+b:/);
    expect(loadSettingsApi().usage?.model_prices).toEqual({ b: { output: 3 } });
  });
});
