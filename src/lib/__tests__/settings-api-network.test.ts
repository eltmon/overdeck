/** PAN-7396: `network.data_mode` from the config file and the settings API to `isLowData()`, without a restart. */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-api-network-home-'));
  process.env.OVERDECK_HOME = dir;
  return { home: dir };
});

import { DEFAULT_CONFIG } from '../config-yaml/defaults.js';
import { clearConfigCache, stripProjectSecurity } from '../config-yaml/load.js';
import { mergeConfigs } from '../config-yaml/merge.js';
import { DATA_MODE_CHECK_MS, dataModeState, isLowData, onDataModeChange, resetDataModeForTests, startDataModeWatch } from '../network/data-mode.js';
import { readDataModeSetting } from '../network/data-mode-setting.js';
import { loadSettingsApi, saveSettingsApi, validateSettingsApi, type ApiSettingsConfig } from '../settings-api.js';

const file = join(home, 'config.yaml');
const quietLink = { gateways: async () => [], metered: async () => false };

beforeEach(() => {
  writeFileSync(file, '# keep this\nunrelated_key: x\n');
  clearConfigCache();
  resetDataModeForTests();
});
afterEach(() => { vi.useRealTimers(); });
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('network.data_mode', () => {
  it('is normal by default, and an unknown value keeps the default', () => {
    expect(DEFAULT_CONFIG.network).toEqual({ dataMode: 'normal' });
    expect(mergeConfigs({ network: { data_mode: 'low' } }).config.network.dataMode).toBe('low');
    expect(mergeConfigs({ network: { data_mode: 'lwo' } }).config.network.dataMode).toBe('normal');
  });

  it('is never taken from a project file', () => {
    expect(stripProjectSecurity({ network: { data_mode: 'low' } })).toEqual({});
  });

  it('is checked by the settings API', () => {
    const errorsOf = (network: unknown) => validateSettingsApi({ network } as Partial<ApiSettingsConfig> as ApiSettingsConfig).errors.filter((error) => error.startsWith('network'));
    expect(errorsOf({ data_mode: 'low' })).toEqual([]);
    expect(errorsOf({ data_mode: 'fast' })).toEqual(['network.data_mode must be one of: auto, normal, low']);
    expect(errorsOf('low')).toEqual(['network must be an object']);
  });

  it('is saved, applies at once, and keeps the rest of the file', async () => {
    expect(loadSettingsApi().network).toEqual({ data_mode: 'normal' });
    await saveSettingsApi({ ...loadSettingsApi(), network: { data_mode: 'low' } });
    expect(readFileSync(file, 'utf8')).toMatch(/network:\s*\n\s*data_mode: low/);
    expect(readFileSync(file, 'utf8')).toContain('# keep this');
    expect(loadSettingsApi().network).toEqual({ data_mode: 'low' });
    expect(dataModeState()).toEqual({ setting: 'low', low: true, reason: 'set in the config' });

    await saveSettingsApi({ ...loadSettingsApi(), network: { data_mode: 'normal' } });
    expect(isLowData()).toBe(false);
  });

  it('is not added to the file by a save that does not change it', async () => {
    await saveSettingsApi(loadSettingsApi());
    expect(readFileSync(file, 'utf8')).not.toContain('network:');
  });

  it('applies an edit of the file at the next check, without a restart', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const watch = startDataModeWatch(readDataModeSetting, quietLink);
    await watch.ready;
    expect(isLowData()).toBe(false);
    writeFileSync(file, 'network:\n  data_mode: low\n# longer\n');
    const applied = new Promise((resolve) => { onDataModeChange(resolve); });
    vi.advanceTimersByTime(DATA_MODE_CHECK_MS);
    await applied;
    expect(isLowData()).toBe(true);
    watch.stop();
  });
});
