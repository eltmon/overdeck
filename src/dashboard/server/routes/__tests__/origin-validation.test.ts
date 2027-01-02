import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { addSavedTrustedOrigin } from '../../../../lib/remote-access/trusted-origins.js';
import {
  _resetTrustedOriginsForTests,
  getTrustedOrigins,
  invalidateTrustedOriginsCache,
  localHttpsOrigin,
  validateOriginHeaders,
} from '../origin-validation.js';

const ORIGIN_ENV_KEYS = [
  'OVERDECK_TRAEFIK_ENABLED',
  'OVERDECK_TRAEFIK_DOMAIN',
  'TRAEFIK_DOMAIN',
  'OVERDECK_TRUSTED_ORIGINS',
  'DASHBOARD_URL',
  'OVERDECK_HOME',
  'OVERDECK_MODE',
  'DASHBOARD_PORT',
] as const;

describe('getTrustedOrigins', () => {
  let savedEnv: Record<string, string | undefined>;
  let tempDirs: string[];

  function makeHome(configYaml?: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'origin-validation-test-'));
    tempDirs.push(dir);
    if (configYaml !== undefined) {
      writeFileSync(join(dir, 'config.yaml'), configYaml, 'utf8');
    }
    process.env['OVERDECK_HOME'] = dir;
    return dir;
  }

  beforeEach(() => {
    savedEnv = {};
    tempDirs = [];
    for (const key of ORIGIN_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    _resetTrustedOriginsForTests();
  });

  afterEach(() => {
    for (const key of ORIGIN_ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    _resetTrustedOriginsForTests();
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a write from a page that was opened from a file, whose origin is null (PAN-8319)', () => {
    makeHome();
    expect(validateOriginHeaders({ origin: 'null' }, 'POST')).toEqual({ ok: false, error: 'Invalid origin' });
  });

  it('names the HTTPS address only when Traefik fronts this server (PAN-7164)', () => {
    makeHome('traefik:\n  enabled: true\n  domain: deck.example\n');
    expect(localHttpsOrigin()).toBe('https://deck.example');
    process.env['OVERDECK_TRAEFIK_ENABLED'] = '0';
    invalidateTrustedOriginsCache();
    expect(localHttpsOrigin()).toBeNull();
    process.env['OVERDECK_TRAEFIK_ENABLED'] = '1';
    process.env['OVERDECK_TRAEFIK_DOMAIN'] = 'overdeck.localhost';
    invalidateTrustedOriginsCache();
    expect(localHttpsOrigin()).toBe('https://overdeck.localhost');
  });

  it('always trusts loopback origins', () => {
    makeHome();
    const origins = getTrustedOrigins();
    expect(origins).toContain('http://localhost:3011');
    expect(origins).toContain('http://127.0.0.1:3011');
  });

  it('does not trust the dev UI origin outside development mode (PAN-6231)', () => {
    makeHome();
    for (const mode of [undefined, 'production', 'desktop']) {
      if (mode === undefined) delete process.env['OVERDECK_MODE'];
      else process.env['OVERDECK_MODE'] = mode;
      _resetTrustedOriginsForTests();
      const origins = getTrustedOrigins();
      expect(origins, String(mode)).not.toContain('http://localhost:3010');
      expect(origins, String(mode)).not.toContain('http://127.0.0.1:3010');
      expect(validateOriginHeaders({ origin: 'http://localhost:3010' }, 'POST')).toEqual({ ok: false, error: 'Invalid origin' });
    }
  });

  it('does not trust the dev UI port of a production launch that names one (PAN-6231)', () => {
    makeHome();
    process.env['OVERDECK_MODE'] = 'production';
    process.env['DASHBOARD_PORT'] = '3010';
    expect(getTrustedOrigins()).not.toContain('http://localhost:3010');
  });

  it('trusts the dev UI origin in development mode, on the default port (PAN-6231)', () => {
    makeHome();
    process.env['OVERDECK_MODE'] = 'development';
    const origins = getTrustedOrigins();
    expect(origins).toContain('http://localhost:3010');
    expect(origins).toContain('http://127.0.0.1:3010');
  });

  it('trusts the dev UI origin on the configured port only (PAN-6231)', () => {
    makeHome();
    process.env['OVERDECK_MODE'] = 'development';
    process.env['DASHBOARD_PORT'] = '4310';
    const origins = getTrustedOrigins();
    expect(origins).toContain('http://localhost:4310');
    expect(origins).toContain('http://127.0.0.1:4310');
    expect(origins).not.toContain('http://localhost:3010');
    expect(origins).not.toContain('http://127.0.0.1:3010');
  });

  it('trusts no dev UI origin when DASHBOARD_PORT is not a port (PAN-6231)', () => {
    makeHome();
    process.env['OVERDECK_MODE'] = 'development';
    process.env['DASHBOARD_PORT'] = 'not-a-port';
    const origins = getTrustedOrigins();
    expect(origins.filter((origin) => origin.endsWith(':3010') || origin.includes('NaN'))).toEqual([]);
  });

  it('trusts the env-provided traefik domain when enabled via env', () => {
    makeHome('traefik:\n  enabled: true\n  domain: yaml-domain.localhost\n');
    process.env['OVERDECK_TRAEFIK_ENABLED'] = '1';
    process.env['OVERDECK_TRAEFIK_DOMAIN'] = 'env-domain.localhost';
    const origins = getTrustedOrigins();
    expect(origins).toContain('https://env-domain.localhost');
    expect(origins).not.toContain('https://yaml-domain.localhost');
  });

  it('falls back to config.yaml when no origin env is present (bare launch)', () => {
    makeHome('traefik:\n  enabled: true\n  domain: overdeck.localhost\n');
    expect(getTrustedOrigins()).toContain('https://overdeck.localhost');
  });

  it('does not fall back when config.yaml has traefik disabled', () => {
    makeHome('traefik:\n  enabled: false\n  domain: overdeck.localhost\n');
    expect(getTrustedOrigins()).not.toContain('https://overdeck.localhost');
  });

  it('does not fall back when config.yaml is missing', () => {
    makeHome();
    expect(getTrustedOrigins()).not.toContain('https://overdeck.localhost');
  });

  it('does not fall back when config.yaml is invalid', () => {
    makeHome('traefik: [this is not: valid yaml');
    expect(() => getTrustedOrigins()).not.toThrow();
    expect(getTrustedOrigins()).not.toContain('https://overdeck.localhost');
  });

  it('an explicit env disable wins over an enabled config.yaml', () => {
    makeHome('traefik:\n  enabled: true\n  domain: overdeck.localhost\n');
    process.env['OVERDECK_TRAEFIK_ENABLED'] = '0';
    expect(getTrustedOrigins()).not.toContain('https://overdeck.localhost');
  });

  it('explicit OVERDECK_TRUSTED_ORIGINS wins over the config.yaml fallback', () => {
    makeHome('traefik:\n  enabled: true\n  domain: overdeck.localhost\n');
    process.env['OVERDECK_TRUSTED_ORIGINS'] = 'https://foo.example';
    const origins = getTrustedOrigins();
    expect(origins).toContain('https://foo.example');
    expect(origins).not.toContain('https://overdeck.localhost');
  });

  it('trusts saved origins even when the launch env configures Traefik (PAN-4445 D-4)', () => {
    const home = makeHome();
    writeFileSync(join(home, 'trusted-origins.json'), JSON.stringify({ version: 1, origins: ['https://desk.tailnet.ts.net'] }), 'utf8');
    process.env['OVERDECK_TRAEFIK_ENABLED'] = '1';
    process.env['OVERDECK_TRAEFIK_DOMAIN'] = 'env-domain.localhost';
    const origins = getTrustedOrigins();
    expect(origins).toContain('https://desk.tailnet.ts.net');
    expect(origins).toContain('https://env-domain.localhost');
  });

  it('trusts a newly saved origin after invalidation, without resetting env (PAN-4445 FR-3)', async () => {
    makeHome();
    const headers = { origin: 'https://desk.tailnet.ts.net' };
    expect(validateOriginHeaders(headers, 'POST')).toEqual({ ok: false, error: 'Invalid origin' });

    const result = await addSavedTrustedOrigin('https://desk.tailnet.ts.net', getTrustedOrigins());
    expect(result).toEqual({ ok: true, origin: 'https://desk.tailnet.ts.net', added: true });
    expect(validateOriginHeaders(headers, 'POST')).toEqual({ ok: false, error: 'Invalid origin' });

    invalidateTrustedOriginsCache();
    expect(validateOriginHeaders(headers, 'POST')).toEqual({ ok: true });
  });
});

describe('validateOriginHeaders with an odk_ Bearer (PAN-2351)', () => {
  beforeEach(() => _resetTrustedOriginsForTests());
  afterEach(() => _resetTrustedOriginsForTests());

  it('lets a POST with Authorization: Bearer odk_ and no Origin or Referer through', () => {
    expect(validateOriginHeaders({ authorization: 'Bearer odk_abc' }, 'POST')).toEqual({ ok: true });
    expect(validateOriginHeaders({ Authorization: 'bearer odk_abc' }, 'DELETE')).toEqual({ ok: true });
  });

  it('still reports Missing origin for any other Bearer', () => {
    expect(validateOriginHeaders({ authorization: 'Bearer something-else' }, 'POST')).toEqual({ ok: false, error: 'Missing origin' });
    expect(validateOriginHeaders({}, 'POST')).toEqual({ ok: false, error: 'Missing origin' });
  });

  it('still rejects an untrusted Origin alongside an odk_ Bearer', () => {
    expect(validateOriginHeaders({ authorization: 'Bearer odk_abc', origin: 'https://evil.example' }, 'POST'))
      .toEqual({ ok: false, error: 'Invalid origin' });
  });
});

describe('validateOriginHeaders with the internal token (PAN-6087)', () => {
  const token = 'test-internal-token';
  const withToken = { [INTERNAL_TOKEN_HEADER]: token };
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'origin-validation-token-'));
    vi.stubEnv('OVERDECK_HOME', home);
    vi.stubEnv('OVERDECK_INTERNAL_TOKEN', token);
    _resetInternalTokenCacheForTests();
    _resetTrustedOriginsForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetInternalTokenCacheForTests();
    _resetTrustedOriginsForTests();
    rmSync(home, { recursive: true, force: true });
  });

  it('lets a write with no Origin or Referer through', () => {
    for (const method of ['POST', 'PATCH', 'DELETE']) {
      expect(validateOriginHeaders(withToken, method), method).toEqual({ ok: true });
    }
  });

  it('still reports Missing origin for a wrong token and for none', () => {
    expect(validateOriginHeaders({ [INTERNAL_TOKEN_HEADER]: 'wrong-internal-token' }, 'POST'))
      .toEqual({ ok: false, error: 'Missing origin' });
    expect(validateOriginHeaders({}, 'POST')).toEqual({ ok: false, error: 'Missing origin' });
  });

  it('still rejects an untrusted Origin, and an untrusted Referer with no Origin', () => {
    expect(validateOriginHeaders({ ...withToken, origin: 'https://evil.example' }, 'POST'))
      .toEqual({ ok: false, error: 'Invalid origin' });
    expect(validateOriginHeaders({ ...withToken, referer: 'https://evil.example/page' }, 'POST'))
      .toEqual({ ok: false, error: 'Invalid referer' });
  });
});
