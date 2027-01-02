/**
 * PAN-8580: a stored default that names a Gemini model of the Grok CLI fails with
 * the Antigravity sentence. Real policy and providers; only the config is a stub.
 */
import { describe, expect, it, vi } from 'vitest';

const stored = vi.hoisted(() => ({
  config: {
    roles: { work: { model: 'grok/gemini-3.1-pro' } },
    // A stale Google setting must not show up in the text for a Grok CLI model.
    providerHarnesses: { google: 'pi' },
    workhorses: {},
  },
}));
vi.mock('../config-yaml.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config-yaml.js')>()),
  loadConfigSync: () => ({ config: stored.config }),
}));

import { loadConfigSync, resolveModel } from '../config-yaml.js';
import { resolveHarness } from '../harness-resolve.js';

const SENTENCE = 'Gemini models run only through Antigravity. Select the Antigravity harness.';

describe('a stored default that names a Gemini model of the Grok CLI (PAN-8580)', () => {
  const model = resolveModel('work', undefined, loadConfigSync().config, 'work:PAN-1');

  it('stays the stored model: nothing takes its place', () => {
    expect(model).toBe('grok/gemini-3.1-pro');
  });

  it.each([undefined, 'grok', 'claude-code'] as const)('refuses the start with harness %s', async (explicit) => {
    await expect(resolveHarness({ model, role: 'work', explicit })).rejects.toMatchObject({
      name: 'HarnessResolutionError',
      message: SENTENCE,
    });
  });
});
