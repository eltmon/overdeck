import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildPhonePairLink, parsePhonePairLink } from '@overdeck/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  accountRpcStubSource,
  assertResettable,
  buildPairLink,
  compareVersions,
  createAccountStub,
  MACHINE_ENVIRONMENT_ID,
  MACHINE_TOKEN,
  machineEnv,
  machineHomeFiles,
  NATIVE_REDIRECT,
  phoneSimPaths,
  phoneTokenFor,
  planMachineVersion,
  readMinPanVersion,
  readPorts,
  resolvePort,
  verifyPhoneToken,
  writePorts,
} from '../../../scripts/anywhere/phone-sim-lib.mjs';

const CLIENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function s256Challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

describe('phoneTokenFor / verifyPhoneToken', () => {
  it('binds a phone token to its client id', async () => {
    const token = await phoneTokenFor(CLIENT_ID);
    expect(token).toMatch(/^odd_[0-9a-f]{64}$/);
    await expect(verifyPhoneToken(token)).resolves.toEqual({
      environmentId: CLIENT_ID,
      deviceId: `d-phone-${CLIENT_ID.slice(0, 8)}`,
    });
  });

  it('refuses a tampered or foreign token', async () => {
    const token = await phoneTokenFor(CLIENT_ID);
    const tampered = `${token.slice(0, -1)}${token.endsWith('0') ? '1' : '0'}`;
    await expect(verifyPhoneToken(tampered)).resolves.toBeNull();
    await expect(verifyPhoneToken(MACHINE_TOKEN)).resolves.toBeNull();
    await expect(verifyPhoneToken(`odd_${'0'.repeat(64)}`)).resolves.toBeNull();
  });
});

describe('accountRpcStubSource', () => {
  it('the stub source embeds the same verifier', () => {
    const source = accountRpcStubSource();
    expect(source).toContain(verifyPhoneToken.toString());
    expect(source).toContain(MACHINE_ENVIRONMENT_ID);
  });
});

describe('createAccountStub', () => {
  it('redirects /auth/start to the app with code=stub', async () => {
    const stub = createAccountStub({ pairLink: async () => null });
    const response = await stub.answer({
      method: 'GET',
      url: `/auth/start?redirect_uri=${encodeURIComponent(NATIVE_REDIRECT)}&state=s1&code_challenge=abc&environment_id=${CLIENT_ID}`,
      body: '',
    });
    expect(response.status).toBe(302);
    expect(response.headers.location).toBe(`${NATIVE_REDIRECT}?code=stub&state=s1`);
  });

  it('refuses /auth/start without state, with a foreign redirect_uri, without code_challenge, or with a malformed environment_id', async () => {
    const stub = createAccountStub({ pairLink: async () => null });
    const base = { redirect_uri: NATIVE_REDIRECT, state: 's1', code_challenge: 'abc', environment_id: CLIENT_ID };
    const cases: Array<Record<string, string>> = [
      { ...base, state: '' },
      { ...base, redirect_uri: 'https://evil.example/callback' },
      { ...base, code_challenge: '' },
      { ...base, environment_id: 'not-a-uuid' },
    ];
    for (const fields of cases) {
      const params = new URLSearchParams(fields);
      for (const key of Object.keys(fields)) {
        if (fields[key] === '') params.delete(key);
      }
      const response = await stub.answer({ method: 'GET', url: `/auth/start?${params.toString()}`, body: '' });
      expect(response.status).toBe(400);
      expect(JSON.parse(response.body)).toEqual({ error: 'invalid_request' });
    }
  });

  it('exchanges a verifier whose challenge /auth/start recorded', async () => {
    const stub = createAccountStub({ pairLink: async () => null });
    const verifier = 'a-real-pkce-verifier-string';
    const challenge = await s256Challenge(verifier);
    await stub.answer({
      method: 'GET',
      url: `/auth/start?redirect_uri=${encodeURIComponent(NATIVE_REDIRECT)}&state=s1&code_challenge=${challenge}&environment_id=${CLIENT_ID}`,
      body: '',
    });
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'stub',
      code_verifier: verifier,
      redirect_uri: NATIVE_REDIRECT,
    });
    const response = await stub.answer({ method: 'POST', url: '/oauth/token', body: form.toString() });
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as { access_token: string };
    await expect(verifyPhoneToken(body.access_token)).resolves.toMatchObject({ environmentId: CLIENT_ID });
  });

  it('refuses an unknown verifier or a code other than stub', async () => {
    const stub = createAccountStub({ pairLink: async () => null });
    const unknownVerifier = new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'stub',
      code_verifier: 'never-registered',
      redirect_uri: NATIVE_REDIRECT,
    });
    const unknownResponse = await stub.answer({ method: 'POST', url: '/oauth/token', body: unknownVerifier.toString() });
    expect(unknownResponse.status).toBe(400);
    expect(JSON.parse(unknownResponse.body)).toEqual({ error: 'invalid_grant' });

    const wrongCode = new URLSearchParams({
      grant_type: 'authorization_code',
      code: 'not-stub',
      code_verifier: 'never-registered',
      redirect_uri: NATIVE_REDIRECT,
    });
    const wrongCodeResponse = await stub.answer({ method: 'POST', url: '/oauth/token', body: wrongCode.toString() });
    expect(wrongCodeResponse.status).toBe(400);
    expect(JSON.parse(wrongCodeResponse.body)).toEqual({ error: 'invalid_grant' });
  });

  it('answers 204 to DELETE /v1/devices/<id> and 404 to anything else', async () => {
    const stub = createAccountStub({ pairLink: async () => null });
    const deviceResponse = await stub.answer({ method: 'DELETE', url: '/v1/devices/d-phone-aaaaaaaa', body: '' });
    expect(deviceResponse.status).toBe(204);

    const accountResponse = await stub.answer({ method: 'DELETE', url: '/v1/account', body: '' });
    expect(accountResponse.status).toBe(404);

    const unknownRouteResponse = await stub.answer({ method: 'GET', url: '/nowhere', body: '' });
    expect(unknownRouteResponse.status).toBe(404);
  });

  it("302s /pair to the machine's link and 503s without a machine", async () => {
    const withMachine = createAccountStub({ pairLink: async () => 'ai.overdeck.app:/pair#v=1&e=x&k=y&c=z' });
    const linked = await withMachine.answer({ method: 'GET', url: '/pair', body: '' });
    expect(linked.status).toBe(302);
    expect(linked.headers.location).toBe('ai.overdeck.app:/pair#v=1&e=x&k=y&c=z');

    const withoutMachine = createAccountStub({ pairLink: async () => null });
    const unlinked = await withoutMachine.answer({ method: 'GET', url: '/pair', body: '' });
    expect(unlinked.status).toBe(503);
  });
});

describe('buildPairLink', () => {
  it('builds the same pair link as the contract', () => {
    const input = { environmentId: CLIENT_ID, machineKeyHex: 'b'.repeat(64), code: `odp_${'c'.repeat(64)}` };
    const link = buildPairLink(input);
    expect(link).toBe(buildPhonePairLink(input));
    expect(parsePhonePairLink(link)).toEqual(input);
  });
});

describe('planMachineVersion', () => {
  it('stamps only below the minimum', () => {
    expect(planMachineVersion('0.73.1', '0.74.0')).toEqual({ stamp: true, version: '0.74.0' });
    expect(planMachineVersion('0.74.0', '0.74.0')).toEqual({ stamp: false });
    expect(planMachineVersion('0.96.6', '0.74.0')).toEqual({ stamp: false });
  });

  it('reads MIN_PAN_VERSION out of the config text', () => {
    expect(readMinPanVersion("export const MIN_PAN_VERSION = '0.74.0';")).toBe('0.74.0');
  });
});

describe('compareVersions', () => {
  it('orders versions numerically, not lexically', () => {
    expect(compareVersions('0.9.0', '0.10.0')).toBe(-1);
    expect(compareVersions('1.0.0', '1.0.0')).toBe(0);
    expect(compareVersions('1.2.0', '1.1.9')).toBe(1);
  });
});

describe('machineEnv', () => {
  it('builds an isolated machine environment', () => {
    const paths = phoneSimPaths('/repo', { PHONE_SIM_DIR: '/repo/.tmp/phone-sim' });
    const base = {
      OVERDECK_INTERNAL_TOKEN: 'secret',
      OVERDECK_AGENT_ID: 'agent-1',
      OVERDECK_DASHBOARD_SPAWNED_BY: 'conv-1',
      DASHBOARD_URL: 'http://old',
      HOST: 'old-host',
      PATH: '/usr/bin',
    };
    const env = machineEnv(base, paths);
    expect(env.OVERDECK_INTERNAL_TOKEN).toBeUndefined();
    expect(env.OVERDECK_AGENT_ID).toBeUndefined();
    expect(env.OVERDECK_DASHBOARD_SPAWNED_BY).toBeUndefined();
    expect(env.HOST).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env).toMatchObject({
      HOME: paths.home,
      OVERDECK_HOME: paths.overdeckHome,
      API_PORT: '3061',
      PORT: '3061',
      OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:3061',
      DASHBOARD_URL: 'http://127.0.0.1:3061',
      OVERDECK_DISABLE_DEACON: '1',
      OVERDECK_ANYWHERE_SUPERVISOR: '1',
      OVERDECK_ANYWHERE_DEBUG: '1',
      OVERDECK_NO_RESUME: '1',
      OVERDECK_TELEMETRY: '0',
    });
  });

  it('honors an explicit machine port over the historical default', () => {
    const paths = phoneSimPaths('/repo', { PHONE_SIM_DIR: '/repo/.tmp/phone-sim' });
    const env = machineEnv({}, paths, 54321);
    expect(env).toMatchObject({
      API_PORT: '54321',
      PORT: '54321',
      OVERDECK_DASHBOARD_URL: 'http://127.0.0.1:54321',
      DASHBOARD_URL: 'http://127.0.0.1:54321',
    });
  });
});

describe('machineHomeFiles', () => {
  it('writes the machine environment id and the account bound to MACHINE_TOKEN', () => {
    const files = machineHomeFiles(0);
    const environmentFile = JSON.parse(files['environment-id.json']);
    expect(environmentFile.environmentId).toBe(MACHINE_ENVIRONMENT_ID);
    const accountFile = JSON.parse(files['account.json']);
    expect(accountFile.accessToken).toBe(MACHINE_TOKEN);
    expect(files['config.yaml']).toContain('directory_url: http://127.0.0.1:8790');
  });

  it('honors explicit account/directory ports over the historical defaults', () => {
    const files = machineHomeFiles(0, { accountPort: 19191, directoryPort: 19190 });
    const accountFile = JSON.parse(files['account.json']);
    expect(accountFile.baseUrl).toBe('http://127.0.0.1:19191');
    expect(files['config.yaml']).toContain('directory_url: http://127.0.0.1:19190');
  });
});

describe('assertResettable', () => {
  it('refuses to reset a path outside phone-sim', () => {
    expect(() => assertResettable('/home/x')).toThrow();
    expect(() => assertResettable('/repo/.tmp/phone-sim/home')).not.toThrow();
  });
});

describe('createAccountStub /pair 503', () => {
  it('blames the caller-supplied machine port, defaulting to the historical one', async () => {
    const stub = createAccountStub({ pairLink: async () => null });
    const response = await stub.answer({ method: 'GET', url: '/pair', body: '' });
    expect(response.body).toBe('test machine not running on 127.0.0.1:3061');

    const customStub = createAccountStub({ pairLink: async () => null, machinePort: 54321 });
    const customResponse = await customStub.answer({ method: 'GET', url: '/pair', body: '' });
    expect(customResponse.body).toBe('test machine not running on 127.0.0.1:54321');
  });
});

describe('resolvePort', () => {
  it('picks a free port when asked for 0, and resolves a free explicit port', async () => {
    const picked = await resolvePort(0);
    expect(picked).toBeGreaterThan(0);
    const confirmed = await resolvePort(picked);
    expect(confirmed).toBe(picked);
  });

  it('refuses a requested port already bound', async () => {
    const { createServer } = await import('node:net');
    const busy = await resolvePort(0);
    const blocker = createServer();
    await new Promise<void>((done) => blocker.listen(busy, '127.0.0.1', done));
    try {
      await expect(resolvePort(busy)).rejects.toThrow(`port ${busy} is in use`);
    } finally {
      await new Promise<void>((done) => blocker.close(() => done()));
    }
  });
});

describe('readPorts / writePorts', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('merges writes instead of clobbering another process\'s keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'phone-sim-ports-'));
    roots.push(dir);
    const paths = phoneSimPaths('/repo', { PHONE_SIM_DIR: dir });
    expect(readPorts(paths)).toEqual({});
    writePorts(paths, { directoryPort: 1 });
    writePorts(paths, { accountPort: 2 });
    expect(readPorts(paths)).toEqual({ directoryPort: 1, accountPort: 2 });
  });
});
