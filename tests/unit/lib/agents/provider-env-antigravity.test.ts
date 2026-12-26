import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PAN-6434 D18: an antigravity agent launches without a Google API key, because agy owns
 * its credential (Google sign-in, key or Agent Platform) and the ACP host resolves it.
 * Recovery and resume-on-message call getProviderEnvForModel, so it must not demand the key.
 */

const { loadConfigSync } = vi.hoisted(() => ({
  loadConfigSync: vi.fn(() => ({ config: { apiKeys: {} } })),
}));

vi.mock('../../../../src/lib/config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/config-yaml.js')>()),
  loadConfigSync,
}));

import { getProviderEnvForModel } from '../../../../src/lib/agents/provider-env.js';

describe('getProviderEnvForModel for antigravity (PAN-6434 D18)', () => {
  beforeEach(() => {
    loadConfigSync.mockClear();
  });

  it('returns no env for the antigravity harness when no Google API key is set', async () => {
    await expect(getProviderEnvForModel('gemini-4-argon', 'antigravity')).resolves.toEqual({});
  });

  it('refuses Gemini on other harnesses (PAN-7431)', async () => {
    await expect(getProviderEnvForModel('gemini-4-argon', 'pi')).rejects.toThrow('Gemini models run only through Antigravity.');
  });
});
