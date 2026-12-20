import { describe, expect, it, vi } from 'vitest';
import type { HarnessUpdatePlan } from '../../fleet/harness-update-plan.js';
import { resolveCodexPolicyContext, resolveInstalledCodexPolicyContext } from '../policy-context.js';

describe('resolveCodexPolicyContext (PAN-4363)', () => {
  it('returns the installed version and path for a floored model under subscription auth', async () => {
    const listInstalls = vi.fn(async () => []);
    const context = await resolveCodexPolicyContext('codex', 'gpt-6-luna', 'subscription', {
      resolveBinary: async () => '/usr/local/bin/codex',
      readVersion: async () => '0.179.0',
      listInstalls,
    });
    expect(context).toEqual({ codexCliVersion: '0.179.0', codexBinaryPath: '/usr/local/bin/codex' });
    expect(listInstalls).not.toHaveBeenCalled();
  });

  it('returns {} without calling readVersion for a model without a floor', async () => {
    const readVersion = vi.fn(async () => '0.153.4');
    const resolveBinary = vi.fn(async () => '/usr/local/bin/codex');
    const context = await resolveCodexPolicyContext('codex', 'gpt-6-astra', 'subscription', { resolveBinary, readVersion });
    expect(context).toEqual({});
    expect(readVersion).not.toHaveBeenCalled();
    expect(resolveBinary).not.toHaveBeenCalled();
  });

  it('returns {} without calling readVersion for api-key auth', async () => {
    const readVersion = vi.fn(async () => '0.153.4');
    const resolveBinary = vi.fn(async () => '/usr/local/bin/codex');
    const context = await resolveCodexPolicyContext('codex', 'gpt-6-luna', 'api-key', { resolveBinary, readVersion });
    expect(context).toEqual({});
    expect(readVersion).not.toHaveBeenCalled();
    expect(resolveBinary).not.toHaveBeenCalled();
  });

  it('returns {} without calling readVersion for the claude-code harness', async () => {
    const readVersion = vi.fn(async () => '0.153.4');
    const resolveBinary = vi.fn(async () => '/usr/local/bin/codex');
    const context = await resolveCodexPolicyContext('claude-code', 'gpt-6-luna', 'subscription', { resolveBinary, readVersion });
    expect(context).toEqual({});
    expect(readVersion).not.toHaveBeenCalled();
    expect(resolveBinary).not.toHaveBeenCalled();
  });

  it('returns {} when the binary cannot be resolved', async () => {
    const readVersion = vi.fn(async () => '0.153.4');
    const resolveBinary = vi.fn(async () => null);
    const context = await resolveCodexPolicyContext('codex', 'gpt-6-luna', 'subscription', { resolveBinary, readVersion });
    expect(context).toEqual({});
    expect(readVersion).not.toHaveBeenCalled();
  });

  it('returns {} when the version cannot be read', async () => {
    const readVersion = vi.fn(async () => undefined);
    const resolveBinary = vi.fn(async () => '/usr/local/bin/codex');
    const context = await resolveCodexPolicyContext('codex', 'gpt-6-luna', 'subscription', { resolveBinary, readVersion });
    expect(context).toEqual({});
  });
});

describe('several installs and auto-update (PAN-6891 D2, D11)', () => {
  const FIRST = '/home/u/.local/bin/codex';
  const SECOND = '/opt/npm/bin/codex';
  const runnable = async (path: string): Promise<HarnessUpdatePlan> => ({ argv: [path, 'update'], display: 'codex update', reason: null, npmPackage: null });
  const homebrew = async (): Promise<HarnessUpdatePlan> => ({ argv: null, display: 'brew upgrade codex', reason: 'installed with Homebrew', npmPackage: null });
  const deps = (versions: Record<string, string>, planFor = runnable, autoUpdate = true) => ({
    resolveBinary: async () => FIRST,
    readVersion: async (path: string) => versions[path],
    listInstalls: async () => Object.keys(versions),
    planFor,
    autoUpdateEnabled: async () => autoUpdate,
  });
  const old = { [FIRST]: '0.157.1' };

  it('returns the second install when only it meets the floor', async () => {
    await expect(resolveCodexPolicyContext('codex', 'gpt-6.3-astra', 'subscription', deps({ ...old, [SECOND]: '0.179.0' }, runnable, false)))
      .resolves.toEqual({ codexCliVersion: '0.179.0', codexBinaryPath: SECOND });
  });

  it('returns {} when the launch gate can update the install', async () => {
    await expect(resolveCodexPolicyContext('codex', 'gpt-6.3-astra', 'subscription', deps(old))).resolves.toEqual({});
  });

  it.each([
    ['auto-update is off', runnable, false, `${FIRST} update`],
    ['no update can run', homebrew, true, 'brew upgrade codex'],
  ])('returns the version, path and update command when %s', async (_label, planFor, autoUpdate, command) => {
    await expect(resolveCodexPolicyContext('codex', 'gpt-6.3-astra', 'subscription', deps(old, planFor, autoUpdate)))
      .resolves.toEqual({ codexCliVersion: '0.157.1', codexBinaryPath: FIRST, codexUpdateCommand: command });
  });

  it('reports the first install for Fly even when another is newer and an update can run', async () => {
    await expect(resolveInstalledCodexPolicyContext('codex', 'gpt-6.3-astra', 'subscription', deps({ ...old, [SECOND]: '0.179.0' })))
      .resolves.toEqual({ codexCliVersion: '0.157.1', codexBinaryPath: FIRST, codexUpdateCommand: `${FIRST} update` });
  });

  it('returns {} for Fly when no floor applies or nothing can be read', async () => {
    await expect(resolveInstalledCodexPolicyContext('codex', 'gpt-6.3-astra', 'api-key', deps(old))).resolves.toEqual({});
    await expect(resolveInstalledCodexPolicyContext('codex', 'gpt-6.3-astra', 'subscription', deps({}))).resolves.toEqual({});
    await expect(resolveInstalledCodexPolicyContext('codex', 'gpt-6.3-astra', 'subscription', { ...deps(old), resolveBinary: async () => null })).resolves.toEqual({});
  });
});
