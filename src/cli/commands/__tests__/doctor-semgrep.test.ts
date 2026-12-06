import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mergeConfigs } from '../../../lib/config-yaml/merge.js';
import type { SemgrepPlatformContext } from '../../../lib/semgrep/platform.js';
import { resolveSemgrepAppUrl } from '../../../lib/semgrep/platform.js';
import { checkSemgrep, SEMGREP_REGISTRY_PROBE_URL } from '../doctor-semgrep.js';

function enabledConfig() {
  return mergeConfigs(null, { security: { semgrep: { enabled: true } } }).config;
}

function disabledConfig() {
  return mergeConfigs(null).config;
}

function platformConfig() {
  return mergeConfigs(null, { security: { semgrep: { enabled: true, tier: 'platform' } } }).config;
}

function platformContext(token: string | undefined, env: NodeJS.ProcessEnv = {}): SemgrepPlatformContext {
  return {
    semgrep: platformConfig().security.semgrep,
    token,
    tokenSource: token ? 'config' : 'none',
    tokenConfigured: Boolean(token),
    appUrl: resolveSemgrepAppUrl(env),
  };
}

function registryOkFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    expect(String(input)).toBe(SEMGREP_REGISTRY_PROBE_URL);
    return { ok: true, status: 200 } as unknown as Response;
  }) as unknown as typeof fetch;
}

describe('checkSemgrep', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns no rows when the feature is disabled', async () => {
    const checks = await checkSemgrep({ config: disabledConfig() });
    expect(checks).toEqual([]);
  });

  it('warns that Windows is unsupported and stops before any version/registry check', async () => {
    const readVersion = vi.fn();
    const checks = await checkSemgrep({
      config: enabledConfig(),
      platform: 'win32',
      readVersion,
    });
    expect(checks).toEqual([{
      name: 'Semgrep',
      status: 'warn',
      message: 'Enabled, but Semgrep support is Linux and macOS only',
    }]);
    expect(readVersion).not.toHaveBeenCalled();
  });

  it('errors when enabled but not installed', async () => {
    const checks = await checkSemgrep({
      config: enabledConfig(),
      platform: 'linux',
      readVersion: async () => null,
      fetchImpl: registryOkFetch(),
    });
    expect(checks[0]).toEqual({
      name: 'Semgrep',
      status: 'error',
      message: 'Enabled, but not installed at ~/.overdeck/bin/semgrep',
      fix: 'pan sync',
    });
  });

  it('warns on a version mismatch against the pin', async () => {
    const checks = await checkSemgrep({
      config: enabledConfig(),
      platform: 'linux',
      readVersion: async () => '1.179.0',
      fetchImpl: registryOkFetch(),
    });
    expect(checks[0]).toEqual({
      name: 'Semgrep',
      status: 'warn',
      message: 'Installed 1.179.0, expected 1.180.0',
      fix: 'pan sync',
    });
  });

  it('reports ok when the installed version matches the pin', async () => {
    const loadPlatformContext = vi.fn();
    const checks = await checkSemgrep({
      config: enabledConfig(),
      platform: 'linux',
      readVersion: async () => '1.180.0',
      fetchImpl: registryOkFetch(),
      loadPlatformContext,
    });
    expect(checks[0]).toEqual({ name: 'Semgrep', status: 'ok', message: '1.180.0 (pinned)' });
    expect(loadPlatformContext).not.toHaveBeenCalled();
  });

  it('reports the registry reachable on a redirect response', async () => {
    const checks = await checkSemgrep({
      config: enabledConfig(),
      platform: 'linux',
      readVersion: async () => '1.180.0',
      fetchImpl: (async () => ({ ok: false, status: 302 }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(checks[1]).toEqual({ name: 'Semgrep registry', status: 'ok', message: 'semgrep.dev reachable' });
  });

  it('warns when the registry responds with a non-2xx/3xx status', async () => {
    const checks = await checkSemgrep({
      config: enabledConfig(),
      platform: 'linux',
      readVersion: async () => '1.180.0',
      fetchImpl: (async () => ({ ok: false, status: 500 }) as unknown as Response) as unknown as typeof fetch,
    });
    expect(checks[1]).toEqual({
      name: 'Semgrep registry',
      status: 'warn',
      message: 'semgrep.dev unreachable — registry rule packs such as p/default cannot be downloaded',
      fix: 'Check network access to https://semgrep.dev',
    });
  });

  it('warns on a 5s registry timeout', async () => {
    vi.useFakeTimers();
    const neverResolves: typeof fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;

    const resultPromise = checkSemgrep({
      config: enabledConfig(),
      platform: 'linux',
      readVersion: async () => '1.180.0',
      fetchImpl: neverResolves,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const checks = await resultPromise;
    expect(checks[1]).toEqual({
      name: 'Semgrep registry',
      status: 'warn',
      message: 'semgrep.dev unreachable — registry rule packs such as p/default cannot be downloaded',
      fix: 'Check network access to https://semgrep.dev',
    });
  });

  it('errors without a Platform token and does not call the deployment endpoint', async () => {
    const platformFetchImpl = vi.fn();
    const checks = await checkSemgrep({
      config: platformConfig(), platform: 'linux', readVersion: async () => '1.180.0', fetchImpl: registryOkFetch(),
      loadPlatformContext: async () => platformContext(undefined), platformFetchImpl: platformFetchImpl as unknown as typeof fetch,
    });
    expect(checks[2]).toEqual({
      name: 'Semgrep Platform',
      status: 'error',
      message: 'Semgrep Platform token is not configured',
      fix: 'Set api_keys.semgrep in ~/.overdeck/config.yaml or SEMGREP_APP_TOKEN',
    });
    expect(platformFetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ SEMGREP_APP_URL: 'https://app.example', SEMGREP_URL: 'https://url.example' }, 'https://app.example/api/agent/deployments/current'],
    [{ SEMGREP_URL: 'https://url.example/' }, 'https://url.example/api/agent/deployments/current'],
    [{}, 'https://semgrep.dev/api/agent/deployments/current'],
  ])('validates the token at the resolved Platform URL for env %o', async (env, expectedUrl) => {
    const token = 'a'.repeat(64);
    const platformFetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(expectedUrl);
      expect(init).toMatchObject({ method: 'GET', headers: { Authorization: `Bearer ${token}` } });
      return { ok: true, status: 200 } as Response;
    });
    const checks = await checkSemgrep({
      config: platformConfig(), platform: 'linux', readVersion: async () => '1.180.0', fetchImpl: registryOkFetch(),
      loadPlatformContext: async () => platformContext(token, env), platformFetchImpl: platformFetchImpl as unknown as typeof fetch,
    });
    expect(checks[2]).toEqual({ name: 'Semgrep Platform', status: 'ok', message: 'Platform token is valid' });
    expect(JSON.stringify(checks)).not.toContain(token);
  });

  it.each([401, 403])('reports HTTP %s as an invalid Platform token without exposing it', async (status) => {
    const token = 'b'.repeat(64);
    const checks = await checkSemgrep({
      config: platformConfig(), platform: 'linux', readVersion: async () => '1.180.0', fetchImpl: registryOkFetch(),
      loadPlatformContext: async () => platformContext(token),
      platformFetchImpl: (async () => ({ ok: false, status }) as Response) as typeof fetch,
    });
    expect(checks[2]).toMatchObject({ status: 'error', message: 'Semgrep Platform token is invalid' });
    expect(JSON.stringify(checks)).not.toContain(token);
  });

  it('warns when Platform returns another HTTP failure', async () => {
    const checks = await checkSemgrep({
      config: platformConfig(), platform: 'linux', readVersion: async () => '1.180.0', fetchImpl: registryOkFetch(),
      loadPlatformContext: async () => platformContext('c'.repeat(64)),
      platformFetchImpl: (async () => ({ ok: false, status: 500 }) as Response) as typeof fetch,
    });
    expect(checks[2]).toMatchObject({ status: 'warn', message: 'Semgrep Platform token validation is unavailable' });
  });

  it('warns on a 5s Platform timeout using an abortable authenticated request', async () => {
    vi.useFakeTimers();
    const token = 'd'.repeat(64);
    const neverResolves: typeof fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        expect(init).toMatchObject({ headers: { Authorization: `Bearer ${token}` } });
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    const resultPromise = checkSemgrep({
      config: platformConfig(), platform: 'linux', readVersion: async () => '1.180.0', fetchImpl: registryOkFetch(),
      loadPlatformContext: async () => platformContext(token), platformFetchImpl: neverResolves,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const checks = await resultPromise;
    expect(checks[2]).toMatchObject({ status: 'warn', message: 'Semgrep Platform token validation is unavailable' });
    expect(JSON.stringify(checks)).not.toContain(token);
  });
});
