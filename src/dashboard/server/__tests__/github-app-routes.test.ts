/**
 * PAN-6896 WI-12: the three /api/github/app routes. HOME is a temp folder before the server code is
 * imported, so the App folder is never the real one. GitHub, the relay and the activation are
 * fakes; credentials and peers go through the real dashboard auth.
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import type { GitHubAppCheck, GitHubAppView } from '@overdeck/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/github-app-activation.js', () => ({ activateGitHubApp: vi.fn(async () => undefined) }));
vi.mock('../../../lib/github-quota/identity.js', () => ({ getGitHubLogin: async () => 'octo' }));
vi.mock('../../../lib/github-repo-identity.js', () => ({
  collectGitHubIdentities: async () => ({ ghLogin: 'octo', appSlug: null, owners: [{ owner: 'acme', projects: [] }] }),
}));

const INTERNAL_TOKEN = 'github-app-internal-token-0123';
const SESSION_TOKEN = 'github-app-session-token-0123';
const KEY_TEXT = 'fake-key-text';
const HOOK_VALUE = 'fake-hook-value';
const ROOT = { cookie: `overdeck_session=${SESSION_TOKEN}` };
const JSON_TYPE = { 'content-type': 'application/json' };
const INTERNAL = { ...JSON_TYPE, 'x-overdeck-internal-token': INTERNAL_TOKEN };
const ENV_KEYS = ['HOME', 'OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'OVERDECK_DASHBOARD_SESSION_TOKEN', 'OVERDECK_DISABLE_DEACON', 'API_PORT', 'PORT', 'HOST'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function loadModules() {
  return {
    tokens: await import('../../../lib/access-tokens.js'),
    internal: await import('../../../lib/internal-token.js'),
    remote: await import('../../../lib/remote-access/config.js'),
    auth: await import('../routes/dashboard-auth.js'),
    routes: await import('../routes/github-app.js'),
    connect: await import('../services/github-app-connect.js'),
    checks: await import('../services/github-app-check-service.js'),
    appDir: (await import('../../../lib/github-app-auth.js')).APP_DIR,
  };
}

let home: string;
let m: Awaited<ReturnType<typeof loadModules>>;
const check = vi.fn(async (): Promise<GitHubAppCheck> => ({
  checkedAt: '2026-12-20T00:00:00.000Z', slug: 'overdeck-octo', permissionsUrl: null, missing: [], installations: [], error: null,
}));
const bodies: string[] = [];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-app-routes-'));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  process.env.OVERDECK_DASHBOARD_SESSION_TOKEN = SESSION_TOKEN;
  process.env.API_PORT = '3999';
  m = await loadModules();
  expect(m.appDir.startsWith(home)).toBe(true);
}, 30_000);
afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  m.internal._resetInternalTokenCacheForTests();
  m.auth._resetDashboardSessionTokenForTests();
  m.remote.invalidateRemoteAccessConfig();
  await rm(home, { recursive: true, force: true });
});
beforeEach(async () => {
  m.internal._resetInternalTokenCacheForTests();
  m.auth._resetDashboardSessionTokenForTests();
  m.tokens._resetAccessTokensForTests();
  m.remote.invalidateRemoteAccessConfig();
  await mkdir(dirname(m.appDir), { recursive: true });
  m.connect.setGitHubAppConnectServiceForTests(new m.connect.GitHubAppConnectService({
    ...m.connect.defaultGitHubAppConnectDeps(),
    createRelayChannel: async () => 'https://smee.io/fake',
    findInstallation: async () => null,
  }));
  check.mockClear();
  m.checks.startGitHubAppCheckService({ check, findInstallation: async () => null });
  bodies.length = 0;
});
afterEach(async () => {
  for (const text of bodies) for (const secret of [KEY_TEXT, HOOK_VALUE]) expect(text).not.toContain(secret);
  m.checks.stopGitHubAppCheckService();
  m.connect.setGitHubAppConnectServiceForTests(null);
  await m.tokens._settleAccessTokenWritesForTests();
  m.tokens._resetAccessTokensForTests();
  await rm(dirname(m.appDir), { recursive: true, force: true });
});

async function call(method: string, path: string, opts: { headers?: Record<string, string>; peer?: string; body?: unknown } = {}) {
  const init: RequestInit = { method, headers: opts.headers };
  if (opts.body !== undefined) init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  const request = HttpServerRequest.fromWeb(new Request(`http://127.0.0.1:3999${path}`, init))
    .modify({ remoteAddress: Option.some(opts.peer ?? '127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(m.routes.githubAppRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  const text = raw.body?.body ? new TextDecoder().decode(raw.body.body) : '';
  bodies.push(text);
  return { status: raw.status, headers: raw.headers, json: JSON.parse(text) as GitHubAppView & { startUrl?: string; error?: string } };
}

const rootMutation = () => ({ ...ROOT, ...JSON_TYPE, 'x-overdeck-csrf-token': m.auth.dashboardCsrfToken() });
const placeApp = async (names: string[]) => {
  const values: Record<string, string> = { 'app-id': '1', 'private-key.pem': KEY_TEXT, 'installation-id': '5', 'webhook-secret': HOOK_VALUE, 'app-slug': 'overdeck-octo' };
  await mkdir(m.appDir, { recursive: true });
  for (const name of names) await writeFile(join(m.appDir, name), values[name]!);
};
const deviceHeaders = async (scopes: ['admin'] | ['read:state']) => {
  const device = await m.tokens.createAccessToken({ name: 'phone', scopes, kind: 'device' });
  return { ...JSON_TYPE, authorization: `Bearer ${device.token}` };
};
const agentHeaders = async () => {
  const agent = await m.tokens.createAccessToken({ name: 'agent', scopes: ['read:state', 'tell'], kind: 'token', agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
  return { ...JSON_TYPE, authorization: `Bearer ${agent.token}` };
};

describe('GET /api/github/app', () => {
  it('offers a root session on this machine the setup, its owners and the whole list', async () => {
    const res = await call('GET', '/api/github/app', { headers: ROOT });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toMatchObject({
      state: 'none', slug: null, installUrl: null, canConnect: true, blockedReason: null, check: null, missingSince: null,
      owners: [{ kind: 'user', login: 'octo' }, { kind: 'organization', login: 'acme' }],
      connect: { state: 'idle', startUrl: null },
    });
    expect(res.json.requirements).toHaveLength(23);
  });

  it('gives the start link to that session only, not to a paired device', async () => {
    const { json: { startUrl } } = await call('POST', '/api/github/app/connect', { headers: rootMutation(), body: { kind: 'user' } });
    expect((await call('GET', '/api/github/app', { headers: ROOT })).json.connect).toMatchObject({ state: 'pending', startUrl });
    const phone = await call('GET', '/api/github/app', { headers: await deviceHeaders(['read:state']) });
    expect(phone.status).toBe(200);
    expect(phone.json).toMatchObject({ canConnect: false, owners: [], connect: { state: 'pending', startUrl: null } });
    const remote = await call('GET', '/api/github/app', { headers: ROOT, peer: '192.0.2.44' });
    expect(remote.json).toMatchObject({ canConnect: false, connect: { startUrl: null } });
  });

  it('answers 401 without a credential', async () => {
    expect((await call('GET', '/api/github/app', { peer: '192.0.2.44' })).status).toBe(401);
  });

  it('names the missing file of an incomplete setup', async () => {
    await placeApp(['app-id']);
    const { json } = await call('GET', '/api/github/app', { headers: ROOT });
    expect(json).toMatchObject({ state: 'incomplete', canConnect: false, blockedReason: expect.stringContaining('private-key.pem is missing') });
  });

  it('shows the install link of an App that is created', async () => {
    await placeApp(['app-id', 'private-key.pem', 'app-slug', 'webhook-secret']);
    const { json } = await call('GET', '/api/github/app', { headers: ROOT });
    expect(json).toMatchObject({ state: 'created', slug: 'overdeck-octo', installUrl: 'https://github.com/apps/overdeck-octo/installations/new' });
  });
});

describe('POST /api/github/app/connect', () => {
  it.each([
    ['a root session', rootMutation],
    ['the CLI', () => INTERNAL],
  ])('returns a start link to %s', async (_name, headers) => {
    const res = await call('POST', '/api/github/app/connect', { headers: headers(), body: { kind: 'organization', login: 'acme' } });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toEqual({ startUrl: expect.stringMatching(/^http:\/\/localhost:3999\/oauth\/github-app\/start\?state=[0-9a-f]{64}$/) });
  });

  it('refuses an agent token, a device token and a caller on another machine', async () => {
    const body = { kind: 'user' };
    for (const headers of [await agentHeaders(), await deviceHeaders(['admin'])]) {
      const res = await call('POST', '/api/github/app/connect', { headers, body });
      expect(res.status).toBe(403);
    }
    expect((await call('POST', '/api/github/app/connect', { headers: INTERNAL, body, peer: '192.0.2.44' })).status).toBe(403);
    const forwarded = await call('POST', '/api/github/app/connect', { headers: { ...rootMutation(), 'x-forwarded-for': '192.0.2.44' }, body });
    expect(forwarded.status).toBe(403);
    expect((await call('GET', '/api/github/app', { headers: ROOT })).json.connect.state).toBe('idle');
  });

  it('applies the mutation guard to a root session without CSRF', async () => {
    const res = await call('POST', '/api/github/app/connect', { headers: { ...ROOT, ...JSON_TYPE }, body: { kind: 'user' } });
    expect(res.status).toBe(403);
  });

  it('answers 409 when an App is set up', async () => {
    await placeApp(['app-id', 'private-key.pem', 'installation-id', 'webhook-secret']);
    const res = await call('POST', '/api/github/app/connect', { headers: INTERNAL, body: { kind: 'user' } });
    expect(res.status).toBe(409);
    expect(res.json.error).toBe('A GitHub App is already set up on this machine.');
  });

  it.each([
    'not json', 'null', '{}', { kind: 'organization' }, { kind: 'user', login: 5 }, { kind: 'organization', login: 'a/b' },
    { kind: 'user', optional: 'issues:write' }, { kind: 'user', optional: [1] }, { kind: 'user', optional: null },
  ])('answers 400 to %j', async (body) => {
    expect((await call('POST', '/api/github/app/connect', { headers: INTERNAL, body })).status).toBe(400);
  });

  it('review-fix: names the owner or the optional list, whichever is malformed', async () => {
    const badOwner = await call('POST', '/api/github/app/connect', { headers: INTERNAL, body: { kind: 'organization' } });
    expect(badOwner.json.error).toBe('Choose your account or an organization.');
    const badOptional = await call('POST', '/api/github/app/connect', { headers: INTERNAL, body: { kind: 'user', optional: null } });
    expect(badOptional.json.error).toBe('optional must be a list of optional permission or event ids.');
  });

  it('connect-optional.ac1, ac2: a picked row reaches the manifest; a required or unknown pick is refused before the relay channel opens', async () => {
    const createRelayChannel = vi.fn(async () => 'https://smee.io/fake');
    m.connect.setGitHubAppConnectServiceForTests(new m.connect.GitHubAppConnectService({
      ...m.connect.defaultGitHubAppConnectDeps(), createRelayChannel, findInstallation: async () => null,
    }));
    for (const optional of [['issues:read'], ['nonsense']]) {
      const res = await call('POST', '/api/github/app/connect', { headers: INTERNAL, body: { kind: 'user', optional } });
      expect(res.status).toBe(400);
      expect(res.json.error).toBe('This is not an optional permission or event.');
    }
    expect(createRelayChannel).not.toHaveBeenCalled();
    const res = await call('POST', '/api/github/app/connect', { headers: INTERNAL, body: { kind: 'user', optional: ['issues:write'] } });
    expect(res.status).toBe(200);
    const state = new URL(res.json.startUrl!).searchParams.get('state')!;
    const service = m.connect.gitHubAppConnectService();
    expect(service.startPage(state)?.manifest.default_permissions.issues).toBe('write');
  });
});

describe('POST /api/github/app/check', () => {
  it('runs one pass and returns the new view', async () => {
    await placeApp(['app-id', 'private-key.pem', 'installation-id', 'webhook-secret']);
    expect((await call('GET', '/api/github/app', { headers: ROOT })).json.check).toBeNull();
    const res = await call('POST', '/api/github/app/check', { headers: rootMutation(), body: {} });
    expect(res.status).toBe(200);
    expect(check).toHaveBeenCalledTimes(1);
    expect(res.json).toMatchObject({ state: 'connected', slug: 'overdeck-octo', check: { checkedAt: '2026-12-20T00:00:00.000Z', error: null } });
  });

  it('refuses an agent token and a device token', async () => {
    for (const headers of [await agentHeaders(), await deviceHeaders(['admin'])]) {
      expect((await call('POST', '/api/github/app/check', { headers, body: {} })).status).toBe(403);
    }
    expect(check).not.toHaveBeenCalled();
  });
});
