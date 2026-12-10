/**
 * PAN-6367: the xAI API route, end to end on a clean OVERDECK_HOME. A key saved through the
 * real Settings save lands in config.yaml (mode 0600) and stays masked on read.
 * Nothing here mocks config-yaml or settings-api: the point is the real save and load.
 */
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isSecretMask, maskSettingsSecrets } from '@overdeck/contracts';

// GLOBAL_CONFIG_PATH is fixed at module load, so the clean home must exist before any import.
const { overdeckHome } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'xai-api-route-home-'));
  process.env.OVERDECK_HOME = home;
  return { overdeckHome: home };
});

import { clearConfigCache, rawSecretReferences } from '../../config-yaml.js';
import { loadSettingsApi, updateProviderApiKey } from '../../settings-api.js';

const configPath = join(overdeckHome, 'config.yaml');
const SAVED_KEY = 'xai-test-0123456789';
let inheritedXaiKey: string | undefined;

beforeEach(() => {
  rmSync(configPath, { force: true });
  inheritedXaiKey = process.env.XAI_API_KEY;
  delete process.env.XAI_API_KEY;
  clearConfigCache();
});

afterEach(() => {
  if (inheritedXaiKey === undefined) delete process.env.XAI_API_KEY;
  else process.env.XAI_API_KEY = inheritedXaiKey;
  clearConfigCache();
});

afterAll(() => {
  rmSync(overdeckHome, { recursive: true, force: true });
});

describe('xAI key saved through Settings (PAN-6367)', () => {
  it('writes the key to api_keys.xai in config.yaml and loads it back', async () => {
    await updateProviderApiKey('xai', SAVED_KEY);
    clearConfigCache();

    expect(loadSettingsApi().api_keys.xai).toBe(SAVED_KEY);
    const written = parse(readFileSync(configPath, 'utf8')) as { api_keys?: { xai?: string } };
    expect(written.api_keys?.xai).toBe(SAVED_KEY);
  });

  it('creates config.yaml readable only by its owner', async () => {
    await updateProviderApiKey('xai', SAVED_KEY);

    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it('tightens an existing world-readable config.yaml to 0600', async () => {
    writeFileSync(configPath, '{}\n', { mode: 0o644 });
    expect(statSync(configPath).mode & 0o777).toBe(0o644);

    await updateProviderApiKey('xai', SAVED_KEY);

    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it('masks the saved key on read', async () => {
    await updateProviderApiKey('xai', SAVED_KEY);
    clearConfigCache();

    const masked = maskSettingsSecrets(loadSettingsApi(), rawSecretReferences()).api_keys.xai;
    expect(isSecretMask(masked)).toBe(true);
    expect(masked).not.toContain(SAVED_KEY);
  });
});
