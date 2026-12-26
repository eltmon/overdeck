/**
 * PAN-5587 WI-14 (FR-11), PAN-6434 WI-5: `pan doctor` reports the optional Antigravity CLI
 * as not installed, missing a credential, or ready with the method in use.
 */
import { describe, expect, it, vi } from 'vitest';

import { checkAntigravity } from '../../../src/cli/commands/doctor-antigravity.js';
import { ANTIGRAVITY_AUTH_REQUIRED } from '../../../src/lib/antigravity-auth.js';

const probe = async () => '1.5.29\n';
const installed = async () => '/home/test/.local/bin/agy';
const missing = async () => null;

function text(results: Array<{ message: string; fix?: string }>): string {
  return results.map((result) => `${result.message} ${result.fix ?? ''}`).join('\n');
}

describe('checkAntigravity (PAN-5587, PAN-6434)', () => {
  it('warns with the install command when agy is not installed', async () => {
    const readStatus = vi.fn(async () => ({ ready: true, method: 'gemini-api-key' as const }));
    const results = await checkAntigravity(probe, missing, readStatus);
    expect(results).toEqual([{
      name: 'Antigravity CLI',
      status: 'warn',
      message: 'Not installed (optional ACP harness)',
      fix: 'Install: curl -fsSL https://antigravity.google/cli/install.sh | bash, then sign in with agy login or set a Gemini API key.',
    }]);
    expect(readStatus).not.toHaveBeenCalled();
  });

  it('warns with the credential setup when no credential is ready', async () => {
    const results = await checkAntigravity(probe, installed, async () => ({ ready: false, method: null }));
    expect(results).toEqual([{
      name: 'Antigravity CLI',
      status: 'warn',
      message: 'No usable credential for the Antigravity credential setting',
      fix: ANTIGRAVITY_AUTH_REQUIRED,
    }]);
  });

  it('reports a config read failure as a warn row instead of throwing', async () => {
    const results = await checkAntigravity(probe, installed, async () => { throw new Error('config.yaml: bad indentation'); });
    expect(results).toEqual([{
      name: 'Antigravity CLI',
      status: 'warn',
      message: 'Could not check credentials: config.yaml: bad indentation',
      fix: ANTIGRAVITY_AUTH_REQUIRED,
    }]);
  });

  it('is ok with the version and google-sign-in when agy is signed in', async () => {
    const results = await checkAntigravity(probe, installed, async () => ({ ready: true, method: 'google-sign-in' }));
    expect(results).toEqual([{ name: 'Antigravity CLI', status: 'ok', message: '1.5.29, auth google-sign-in' }]);
  });

  it('is ok with the version and the API key method', async () => {
    const results = await checkAntigravity(probe, installed, async () => ({ ready: true, method: 'gemini-api-key' }));
    expect(results).toEqual([{ name: 'Antigravity CLI', status: 'ok', message: '1.5.29, auth gemini-api-key' }]);
  });

  it('never mentions clause 6 in any outcome', async () => {
    const outcomes = await Promise.all([
      checkAntigravity(probe, missing, async () => ({ ready: true, method: 'google-sign-in' })),
      checkAntigravity(probe, installed, async () => ({ ready: false, method: null })),
      checkAntigravity(probe, installed, async () => ({ ready: true, method: 'google-sign-in' })),
    ]);
    for (const results of outcomes) expect(text(results)).not.toContain('clause 6');
  });
});
