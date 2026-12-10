/**
 * PAN-6367: the xAI API route, end to end on a clean OVERDECK_HOME. A key saved through the
 * real Settings save lands in config.yaml (mode 0600), stays masked on read, and reaches the
 * pi launcher of a grok-4.7 worker; every other launch clears XAI_API_KEY.
 * Nothing here mocks config-yaml or settings-api: the point is the real save and load. Only the
 * network probe and the host binary lookup are mocked.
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

vi.mock('../../provider-health.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../provider-health.js')>()),
  validateProviderHealth: vi.fn(async () => undefined),
}));
vi.mock('../../harness-binary.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../harness-binary.js')>()),
  resolveHarnessBinary: vi.fn(async () => '/usr/bin/pi'),
}));

import { clearConfigCache, rawSecretReferences } from '../../config-yaml.js';
import { loadSettingsApi, updateProviderApiKey } from '../../settings-api.js';
import { resolveHarness } from '../../harness-resolve.js';
import { piFamilyProviderForModel } from '../../providers.js';
import { buildSpawnEnvForModel, getProviderExportsForModel } from '../provider-env.js';
import { buildGrokAcpSpawnInput } from '../../acp/grok.js';
import { getHarnessBehavior } from '../../runtimes/behavior.js';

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

describe('a Settings-saved xAI key reaches a Grok worker (PAN-6367)', () => {
  // A quote in the key proves the launcher export is shell-escaped.
  const QUOTED_KEY = "xai-e2e-'quote";

  it('routes grok-4.7 to pi with model xai/grok-4.7', async () => {
    await updateProviderApiKey('xai', QUOTED_KEY);
    clearConfigCache();

    await expect(resolveHarness({ model: 'grok-4.7' })).resolves.toBe('pi');
    expect(piFamilyProviderForModel('grok-4.7', 'pi')).toBe('xai');
  });

  it('exports the saved key after clearing an inherited one', async () => {
    await updateProviderApiKey('xai', QUOTED_KEY);
    clearConfigCache();

    const exports = await getProviderExportsForModel('grok-4.7', 'pi');
    const lines = exports.split('\n');
    const unsetAt = lines.indexOf('unset XAI_API_KEY');
    const exportAt = lines.indexOf("export XAI_API_KEY='xai-e2e-'\\''quote'");
    expect(unsetAt).toBeGreaterThanOrEqual(0);
    expect(exportAt).toBeGreaterThan(unsetAt);
  });

  it('clears XAI_API_KEY for every other launch', async () => {
    await updateProviderApiKey('xai', QUOTED_KEY);
    clearConfigCache();

    const exports = await getProviderExportsForModel('claude-sonnet-5-5');
    expect(exports.split('\n')).toContain('unset XAI_API_KEY');
    expect(exports).not.toContain('export XAI_API_KEY');

    process.env.XAI_API_KEY = 'xai-inherited';
    const env = await buildSpawnEnvForModel('claude-sonnet-5-5');
    expect(env).not.toHaveProperty('XAI_API_KEY');
  });
});

describe('a Grok Build agent never sees XAI_API_KEY (PAN-6367)', () => {
  it('keeps a Settings-saved key out of the dashboard environment and the Grok spawn env', async () => {
    await updateProviderApiKey('xai', 'xai-settings-key');

    expect(process.env.XAI_API_KEY).toBeUndefined();
    expect(buildGrokAcpSpawnInput(null, overdeckHome).env).not.toHaveProperty('XAI_API_KEY');
  });

  it('strips an inherited XAI_API_KEY from the Grok spawn env', () => {
    vi.stubEnv('XAI_API_KEY', 'xai-env-key');
    try {
      expect(buildGrokAcpSpawnInput(null, overdeckHome).env).not.toHaveProperty('XAI_API_KEY');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('launches grok as an ACP host, which gets no provider env or exports', () => {
    expect(getHarnessBehavior('grok').launchCommandKind).toBe('acp-host');
  });
});
