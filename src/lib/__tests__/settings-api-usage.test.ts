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

  it('is wired into validateSettingsApi', () => {
    const errors = validateSettingsApi({ usage: { refresh_minutes: 2 } } as Partial<ApiSettingsConfig> as ApiSettingsConfig).errors;
    expect(errors.some((e) => e.includes('usage.refresh_minutes'))).toBe(true);
  });
});

describe('usageSettingsFromConfig', () => {
  it('defaults to polling on and 5 minutes when there is no usage block', () => {
    invalidatePlanUsageConfig();
    expect(usageSettingsFromConfig()).toEqual({ claude_polling: true, refresh_minutes: 5 });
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

    expect(readPlanUsageConfig()).toEqual({ claudePolling: false, refreshMinutes: 15, preferredAccounts: { claude: null, codex: null } });
    expect(loadSettingsApi().usage).toEqual({ claude_polling: false, refresh_minutes: 15 });
  });

  it('keeps a pinned account through a Settings save and never exposes it (PAN-6058)', async () => {
    await savePreferredAccount('codex', 'codex:pool:work.json');
    const current = loadSettingsApi();
    expect(current.usage).toEqual({ claude_polling: false, refresh_minutes: 15 });
    await saveSettingsApi({ ...current, usage: { claude_polling: true, refresh_minutes: 5 } });

    expect(readPlanUsageConfig()).toEqual({ claudePolling: true, refreshMinutes: 5, preferredAccounts: { claude: null, codex: 'codex:pool:work.json' } });
    expect(JSON.stringify(loadSettingsApi())).not.toContain('work.json');
  });
});
