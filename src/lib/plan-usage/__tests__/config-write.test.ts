/**
 * PAN-6055 WI-5: `updatePlanUsageServerConfig` writes `usage.access` and
 * `usage.sources` through the settings write queue (D-6), against a temp
 * OVERDECK_HOME set before the config path is computed.
 */
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-usage-config-write-'));
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

import { loadSettingsApi, saveSettingsApi } from '../../settings-api.js';
import { invalidatePlanUsageConfig, readPlanUsageConfig } from '../config.js';
import { updatePlanUsageServerConfig } from '../config-write.js';

const configPath = join(overdeckHome, 'config.yaml');

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(configPath, '# keep this comment\nunrelated_key: keep-me\nusage:\n  refresh_minutes: 15\n', { mode: 0o644 });
  invalidatePlanUsageConfig();
});

describe('updatePlanUsageServerConfig', () => {
  it('writes usage.sources, keeps unrelated keys and comments, and leaves the file 0600', async () => {
    await updatePlanUsageServerConfig((usage) => {
      usage.sources.push({ id: '3f9c2a1b', kind: 'hub', url: 'https://hub.example.ts.net:8318', label: 'Home hub' });
    });

    const text = readFileSync(configPath, 'utf8');
    expect(text).toContain('# keep this comment');
    expect(text).toContain('unrelated_key: keep-me');
    expect(text).toContain('refresh_minutes: 15');
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(readPlanUsageConfig().sources).toEqual([
      { id: '3f9c2a1b', kind: 'hub', url: 'https://hub.example.ts.net:8318', label: 'Home hub' },
    ]);
  });

  it('sets and clears usage.access', async () => {
    await updatePlanUsageServerConfig((usage) => {
      usage.access['copilot'] = 'allowed';
    });
    expect(readPlanUsageConfig().access).toEqual({ copilot: 'allowed' });

    await updatePlanUsageServerConfig((usage) => {
      delete usage.access['copilot'];
    });
    expect(readFileSync(configPath, 'utf8')).not.toContain('access');
    expect(readPlanUsageConfig().access).toEqual({});
  });

  it('keeps both changes when a settings save runs in the same queue', async () => {
    const current = loadSettingsApi();
    await Promise.all([
      saveSettingsApi({ ...current, usage: { claude_polling: false, refresh_minutes: 15, zai_site: 'bigmodel' } }),
      updatePlanUsageServerConfig((usage) => {
        usage.access['kimi'] = 'denied';
      }),
    ]);

    invalidatePlanUsageConfig();
    expect(readPlanUsageConfig()).toMatchObject({
      claudePolling: false,
      zaiSite: 'bigmodel',
      access: { kimi: 'denied' },
    });
  });

  it('writes atomically, leaves no partial file, and keeps a symlinked config.yaml a link', async () => {
    const { lstatSync, readdirSync, symlinkSync, renameSync } = await import('node:fs');
    const real = join(overdeckHome, 'real-config.yaml');
    renameSync(configPath, real);
    symlinkSync(real, configPath);
    await updatePlanUsageServerConfig((usage) => {
      usage.access['grok'] = 'denied';
    });
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(real, 'utf8')).toContain('grok: denied');
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(readdirSync(overdeckHome).filter((name) => name.endsWith('.partial'))).toEqual([]);
    rmSync(configPath);
    renameSync(real, configPath);
  });

  it('creates the usage block when config.yaml has none', async () => {
    writeFileSync(configPath, 'unrelated_key: keep-me\n');
    await updatePlanUsageServerConfig((usage) => {
      usage.access['deepseek'] = 'allowed';
    });
    expect(readFileSync(configPath, 'utf8')).toContain('unrelated_key: keep-me');
    expect(readPlanUsageConfig().access).toEqual({ deepseek: 'allowed' });
  });
});
