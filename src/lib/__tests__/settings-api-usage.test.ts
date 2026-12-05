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
  it('defaults to polling on and 5 minutes when there is no usage block', () => {
    invalidatePlanUsageConfig();
    expect(usageSettingsFromConfig()).toEqual({ claude_polling: true, refresh_minutes: 5, zai_site: 'z.ai', model_prices: {} });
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

    expect(readPlanUsageConfig()).toMatchObject({ claudePolling: false, refreshMinutes: 15, modelPrices: {} });
    expect(loadSettingsApi().usage).toEqual({ claude_polling: false, refresh_minutes: 15, zai_site: 'z.ai', model_prices: {} });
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
