/**
 * PAN-6896 WI-13: the start page and the callback. The connect service is the real one over fakes,
 * except where a test needs an answer the real one never gives.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubAppConnectService } from '../services/github-app-connect.js';

vi.mock('../services/github-app-activation.js', () => ({ activateGitHubApp: vi.fn(async () => undefined) }));

const CODE = 'one-time-code-123';
const KEY = ['-----BEGIN', 'RSA PRIVATE KEY-----\nfake-key-text\n'].join(' ');
const HOOK_VALUE = 'fake-hook-value';
const ENV_KEYS = ['HOME', 'OVERDECK_HOME', 'OVERDECK_DISABLE_DEACON', 'API_PORT', 'PORT', 'HOST'] as const;
const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

async function loadModules() {
  return {
    routes: await import('../routes/github-app.js'),
    connect: await import('../services/github-app-connect.js'),
    ingress: await import('../public-ingress.js'),
    appDir: (await import('../../../lib/github-app-auth.js')).APP_DIR,
  };
}

let home: string;
let m: Awaited<ReturnType<typeof loadModules>>;
let service: GitHubAppConnectService;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-app-loopback-'));
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.HOME = home;
  process.env.API_PORT = '3999';
  m = await loadModules();
  expect(m.appDir.startsWith(home)).toBe(true);
}, 30_000);
afterAll(async () => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(home, { recursive: true, force: true });
});
beforeEach(() => {
  service = new m.connect.GitHubAppConnectService({
    ...m.connect.defaultGitHubAppConnectDeps(),
    createRelayChannel: async () => 'https://smee.io/fake',
    findInstallation: async () => null,
    exchange: async () => ({
      ok: true,
      app: {
        appId: '4242', slug: 'overdeck-octo', privateKey: KEY, webhookSecret: HOOK_VALUE,
        htmlUrl: 'https://github.com/apps/overdeck-octo', owner: { login: 'octo', type: 'User' },
      },
    }),
  });
  m.connect.setGitHubAppConnectServiceForTests(service);
});
afterEach(async () => {
  m.connect.setGitHubAppConnectServiceForTests(null);
  await rm(dirname(m.appDir), { recursive: true, force: true });
});

async function get(path: string, opts: { headers?: Record<string, string>; peer?: string; relay?: boolean } = {}) {
  const base = HttpServerRequest.fromWeb(new Request(`http://localhost:3999${path}`, { headers: opts.headers }));
  if (opts.relay) {
    const socket = new PassThrough();
    m.ingress.markRelaySocket(socket, { clientIp: '198.51.100.7' });
    Object.defineProperty(base.source, 'socket', { value: socket });
  }
  const request = base.modify({ remoteAddress: Option.some(opts.peer ?? '127.0.0.1') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(m.routes.githubAppRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  const raw = response as unknown as { status: number; headers: Record<string, string>; body: { body?: Uint8Array } };
  return { status: raw.status, headers: raw.headers, text: raw.body?.body ? new TextDecoder().decode(raw.body.body) : '' };
}
const begin = async () => {
  const result = await service.begin({ kind: 'user', login: 'octo' });
  if (!result.ok) throw new Error(result.error);
  return new URL(result.startUrl).searchParams.get('state')!;
};
const fake = (methods: Partial<GitHubAppConnectService>) =>
  m.connect.setGitHubAppConnectServiceForTests({ stop: () => undefined, ...methods } as GitHubAppConnectService);

describe('who may load the pages', () => {
  it.each([
    ['a LAN peer', { peer: '192.0.2.44' }],
    ['a forwarded request', { headers: { 'x-forwarded-for': '127.0.0.1' } }],
    ['a relay request', { relay: true }],
  ])('answers 404 to %s and keeps the slot', async (_name, opts) => {
    const state = await begin();
    for (const path of [`/oauth/github-app/start?state=${state}`, `/oauth/github-app/callback?state=${state}&code=${CODE}`]) {
      const res = await get(path, opts);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain('manifest');
    }
    expect(service.startPage(state)).not.toBeNull();
  });
});

describe('GET /oauth/github-app/start', () => {
  it('renders the form for GitHub with a visible button and a locked-down page', async () => {
    const state = await begin();
    const res = await get(`/oauth/github-app/start?state=${state}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
    const nonce = /<script nonce="([^"]+)">/.exec(res.text)![1]!;
    expect(res.headers['content-security-policy'])
      .toBe(`default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action https://github.com`);
    expect(res.text).toContain(`<form method="post" action="https://github.com/settings/apps/new?state=${state}">`);
    expect(res.text).toContain('<button type="submit">Continue to GitHub</button>');
    const value = /name="manifest" value="([^"]+)"/.exec(res.text)![1]!;
    expect(JSON.parse(value.replaceAll('&quot;', '"'))).toEqual(service.startPage(state)!.manifest);
    expect((await get(`/oauth/github-app/start?state=${state}`)).text).not.toContain(nonce);
  });

  it('answers 400 with the expired page for an unknown state', async () => {
    await begin();
    const res = await get('/oauth/github-app/start?state=wrong');
    expect(res.status).toBe(400);
    expect(res.text).toContain('<title>Setup link expired</title>');
    expect(res.text).not.toContain('<form');
  });

  it('escapes every value it puts in the page', async () => {
    const markup = '"><script>alert(1)</script>';
    const manifest = { ...service.startPage(await begin())!.manifest, name: markup };
    fake({ startPage: () => ({ action: `https://github.com/settings/apps/new?state=${markup}`, manifest }) });
    const { text } = await get('/oauth/github-app/start?state=x');
    expect(text).not.toContain('<script>');
    expect(text).toContain('&quot;&gt;&lt;script&gt;');
  });
});

describe('GET /oauth/github-app/callback', () => {
  it('creates the App once, then answers 400 to the same link', async () => {
    const path = `/oauth/github-app/callback?state=${await begin()}&code=${CODE}`;
    const first = await get(path);
    expect(first.status).toBe(200);
    expect(first.headers['content-security-policy']).toBe("default-src 'none'; style-src 'unsafe-inline'");
    expect(first.text).toContain('<title>GitHub App created</title>');
    expect(first.text).toContain('<a href="https://github.com/apps/overdeck-octo/installations/new">Install it on your repositories</a>');
    const second = await get(path);
    expect(second.status).toBe(400);
    expect(second.text).toContain('<title>Setup link expired</title>');
    expect(second.text).toContain('delete it at https://github.com/settings/apps');
    for (const { text } of [first, second]) for (const secret of [CODE, 'fake-key-text', HOOK_VALUE]) expect(text).not.toContain(secret);
  });

  it('does not speak of an App when GitHub sent no code', async () => {
    const res = await get('/oauth/github-app/callback?state=wrong');
    expect(res.status).toBe(400);
    expect(res.text).not.toContain('delete it at');
  });

  it('shows a failure with the delete link, escaped', async () => {
    fake({ complete: async () => ({ kind: 'failed', message: 'Broken <b>', deleteUrl: 'https://github.com/settings/apps/x"y/advanced' }) });
    const { status, text } = await get(`/oauth/github-app/callback?state=s&code=${CODE}`);
    expect(status).toBe(200);
    expect(text).toContain('Broken &lt;b&gt;');
    expect(text).toContain('<a href="https://github.com/settings/apps/x&quot;y/advanced">Delete the App on GitHub</a>');
    expect(text).not.toContain(CODE);
  });
});
