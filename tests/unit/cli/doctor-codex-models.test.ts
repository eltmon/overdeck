/**
 * PAN-4363: `pan doctor` reports the Codex per-model client-version floor
 * (gpt-6-sol/gpt-6-luna/gpt-6.1-sol/gpt-6.1-terra/gpt-6.2-astra/gpt-6.2-sol/gpt-6.3-astra
 * under ChatGPT sign-in).
 */
import { describe, expect, it, vi } from 'vitest';

import { checkCodexModelFloors } from '../../../src/cli/commands/doctor-codex-models.js';

const binary = async () => '/usr/local/bin/codex';
const listInstalls = async () => ['/usr/local/bin/codex'];
const planFor = async (path: string) => ({ argv: [path, 'update'], display: 'codex update', reason: null, npmPackage: null });

describe('checkCodexModelFloors (PAN-4363)', () => {
  it('returns no rows when the Codex CLI is not installed', async () => {
    await expect(checkCodexModelFloors({ resolveBinary: async () => null })).resolves.toEqual([]);
  });

  it('warns for both floored models when the installed version is below the floor', async () => {
    const results = await checkCodexModelFloors({
      resolveBinary: binary,
      listInstalls,
      planFor,
      autoUpdateEnabled: async () => false,
      readVersion: async () => '0.153.4',
      authMode: async () => 'subscription',
    });
    expect(results).toHaveLength(7);
    for (const result of results) {
      expect(result.status).toBe('warn');
      expect(result.fix).toBe('Update: /usr/local/bin/codex update');
      expect(result.message).toContain('/usr/local/bin/codex is 0.153.4. Overdeck refuses these launches');
    }
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6-sol');
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6-luna');
    expect(results.map(r => r.message).join('\n')).toContain('0.156.1');
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6.1-sol');
    expect(results.map(r => r.message).join('\n')).toContain('0.159.0');
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6.1-terra');
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6.2-astra');
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6.2-sol');
    expect(results.map(r => r.message).join('\n')).toContain('0.170.0');
    expect(results.map(r => r.message).join('\n')).toContain('gpt-6.3-astra');
    expect(results.map(r => r.message).join('\n')).toContain('0.177.1');
  });

  it('is ok for all floored models at or above the floor', async () => {
    const results = await checkCodexModelFloors({
      resolveBinary: binary,
      readVersion: async () => '0.177.1',
      authMode: async () => 'subscription',
    });
    expect(results).toHaveLength(7);
    for (const result of results) {
      expect(result.status).toBe('ok');
    }
  });

  it('is ok for api-key auth regardless of installed version', async () => {
    const results = await checkCodexModelFloors({
      resolveBinary: binary,
      readVersion: async () => '0.153.4',
      authMode: async () => 'api-key',
    });
    expect(results).toHaveLength(7);
    for (const result of results) {
      expect(result.status).toBe('ok');
      expect(result.message).toContain('API-key auth, no client-version floor');
    }
  });

  it('warns with "version unknown" when the version cannot be read', async () => {
    const results = await checkCodexModelFloors({
      resolveBinary: binary,
      readVersion: async () => undefined,
      authMode: async () => 'subscription',
    });
    expect(results).toHaveLength(7);
    for (const result of results) {
      expect(result.status).toBe('warn');
      expect(result.message).toContain('version unknown');
    }
  });

  it('is ok and names the install when only a second install meets the floor (PAN-6891)', async () => {
    const readVersion = vi.fn(async (path: string) => (path === '/opt/npm/bin/codex' ? '0.179.0' : '0.157.1'));
    const results = await checkCodexModelFloors({
      resolveBinary: binary,
      readVersion,
      authMode: async () => 'subscription',
      listInstalls: async () => ['/usr/local/bin/codex', '/opt/npm/bin/codex'],
      planFor,
    });
    const row = results.find(({ message }) => message.startsWith('gpt-6.3-astra'));
    expect(row).toMatchObject({ status: 'ok', message: 'gpt-6.3-astra: Codex CLI 0.179.0 at /opt/npm/bin/codex meets 0.177.1' });
    // One read per install, not one per model.
    expect(readVersion).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['updates it when auto-update can run', planFor, 'Overdeck updates it at the next launch', 'Update: /usr/local/bin/codex update'],
    [
      'refuses when the install has no update it can run',
      async () => ({ argv: null, display: 'brew upgrade codex', reason: 'installed with Homebrew', npmPackage: null }),
      'Overdeck refuses these launches',
      'Update: brew upgrade codex',
    ],
  ])('says that Overdeck %s (PAN-6891)', async (_label, plan, ending, fix) => {
    const results = await checkCodexModelFloors({
      resolveBinary: binary,
      readVersion: async () => '0.153.4',
      authMode: async () => 'subscription',
      listInstalls,
      planFor: plan,
      autoUpdateEnabled: async () => true,
    });
    for (const result of results) {
      expect(result.status).toBe('warn');
      expect(result.message.endsWith(ending)).toBe(true);
      expect(result.fix).toBe(fix);
    }
  });
});
