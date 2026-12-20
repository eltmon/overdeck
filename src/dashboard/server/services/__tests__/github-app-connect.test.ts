/**
 * PAN-6896 WI-9. HOME is a temp folder before the service is imported, so APP_DIR can never be the
 * real one. GitHub, the relay and the activation are fakes.
 */
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GitHubAppSetupState } from '@overdeck/contracts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewGitHubApp } from '../../../../lib/github-app-credential-store.js';
import type { ExchangeResult } from '../../../../lib/github-app-exchange.js';
import type { GitHubAppConnectDeps } from '../github-app-connect.js';

vi.mock('../github-app-activation.js', () => ({ activateGitHubApp: vi.fn() }));

const CODE = 'one-time-code-123';
const KEY = ['-----BEGIN', 'RSA PRIVATE KEY-----\nfake-key-text\n'].join(' ');
const HOOK_VALUE = 'fake-hook-value';
const OCTO = { kind: 'user', login: 'octo' } as const;
const ACME = { kind: 'organization', login: 'acme' } as const;
const EXCHANGED: ExchangeResult = {
  ok: true,
  app: {
    appId: '4242', slug: 'overdeck-octo', privateKey: KEY, webhookSecret: HOOK_VALUE,
    htmlUrl: 'https://github.com/apps/overdeck-octo', owner: { login: 'octo', type: 'User' },
  },
};

const previous = { HOME: process.env.HOME, OVERDECK_HOME: process.env.OVERDECK_HOME };
let home: string;
let connect: typeof import('../github-app-connect.js');
let store: typeof import('../../../../lib/github-app-credential-store.js');
let appDir: string;
const logs: string[] = [];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'github-app-connect-'));
  process.env.HOME = home;
  delete process.env.OVERDECK_HOME;
  connect = await import('../github-app-connect.js');
  store = await import('../../../../lib/github-app-credential-store.js');
  appDir = (await import('../../../../lib/github-app-auth.js')).APP_DIR;
  expect(appDir.startsWith(home)).toBe(true);
}, 30_000);
afterAll(async () => {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});
beforeEach(() => {
  logs.length = 0;
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logs.push(args.map(String).join(' ')); });
  }
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function harness(over: Partial<GitHubAppConnectDeps> = {}) {
  let now = 1_000_000;
  const memory: { state: GitHubAppSetupState; app: NewGitHubApp | null; installation: string | null } = { state: 'none', app: null, installation: null };
  let channels = 0;
  const deps = {
    env: { API_PORT: '3999' } as NodeJS.ProcessEnv,
    now: () => now,
    home: () => dirname(appDir),
    isPeer: () => false,
    store: {
      readSetupState: async () => memory.state,
      readMissingAppFile: async () => 'private-key.pem' as const,
      readUnexpectedEntries: async () => [] as string[],
      commitNewApp: async (app: NewGitHubApp) => { memory.app = app; memory.state = 'created'; },
      writeInstallationId: async (id: string) => { memory.installation = id; memory.state = 'connected'; },
    },
    exchange: vi.fn(async (): Promise<ExchangeResult> => EXCHANGED),
    createRelayChannel: vi.fn(async () => `https://smee.io/channel-${channels += 1}`),
    activate: vi.fn(async () => undefined),
    findInstallation: vi.fn(async (): Promise<string | null> => null),
    runCheck: vi.fn(async () => undefined),
    ...over,
  };
  const service = new connect.GitHubAppConnectService(deps);
  return { service, deps, memory, advance: (ms: number) => { now += ms; } };
}
type Harness = ReturnType<typeof harness>;

const begin = async (h: Harness, owner: Parameters<Harness['service']['begin']>[0] = OCTO, optional?: readonly string[]) => {
  const result = await h.service.begin(owner, optional);
  if (!result.ok) throw new Error(result.error);
  return { startUrl: result.startUrl, state: new URL(result.startUrl).searchParams.get('state')! };
};
const callback = (state: string, code = CODE) => new URLSearchParams({ state, code });

describe('begin', () => {
  it('returns a localhost start link and shows it only to a viewer that may connect', async () => {
    const h = harness();
    const { startUrl, state } = await begin(h);
    expect(startUrl).toBe(`http://localhost:3999/oauth/github-app/start?state=${state}`);
    expect(state).toMatch(/^[0-9a-f]{64}$/);
    expect(h.service.view(true)).toEqual({ state: 'pending', startUrl, message: null, deleteUrl: null });
    expect(h.service.view(false)).toEqual({ state: 'pending', startUrl: null, message: null, deleteUrl: null });
    expect(h.service.startPage(state)).toMatchObject({
      action: `https://github.com/settings/apps/new?state=${state}`,
      manifest: {
        name: 'overdeck-octo',
        hook_attributes: { url: 'https://smee.io/channel-1' },
        redirect_url: 'http://localhost:3999/oauth/github-app/callback',
      },
    });
    expect(h.service.startPage(state)).not.toBeNull();
    expect(h.service.startPage('wrong')).toBeNull();
  });

  it.each([
    ['a peer dashboard', { isPeer: () => true }, 'second dashboard'],
    ['another home', { home: () => '/somewhere/else' }, 'another Overdeck home'],
    ['a bind that is not localhost', { env: { HOST: '192.0.2.4' } }, 'does not listen on localhost'],
  ])('refuses with 409 in %s', async (_name, over, text) => {
    const h = harness(over as Partial<GitHubAppConnectDeps>);
    const result = await h.service.begin(OCTO);
    expect(result).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(text) });
    expect(await h.service.blockedReason()).toContain(text);
    expect(h.deps.createRelayChannel).not.toHaveBeenCalled();
  });

  it.each([
    ['incomplete', 'private-key.pem is missing'],
    ['created', 'already set up'],
    ['connected', 'already set up'],
  ] as const)('refuses with 409 in state %s', async (state, text) => {
    const h = harness();
    h.memory.state = state;
    expect(await h.service.begin(OCTO)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(text) });
  });

  it.each([
    [['webhook-secret']],
    [['app-slug']],
    [['installation-id', 'smee-url', 'webhook-secret']],
  ])('refuses with 409 before GitHub when the real folder holds only %j', async (files) => {
    await mkdir(appDir, { recursive: true });
    try {
      for (const name of files) await writeFile(join(appDir, name), 'mine');
      const h = harness({ store: connect.defaultGitHubAppConnectDeps().store });
      const named = files.filter((name) => name !== 'smee-url').join(', ');
      expect(await h.service.begin(OCTO)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining(`: ${named}. Move them away`) });
      expect(h.deps.createRelayChannel).not.toHaveBeenCalled();
      expect((await readdir(appDir)).sort()).toEqual(files);
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });

  it('starts when the folder holds only what an old script left', async () => {
    await mkdir(appDir, { recursive: true });
    try {
      for (const name of ['smee-url', 'smee.pid']) await writeFile(join(appDir, name), 'old');
      expect(await harness({ store: connect.defaultGitHubAppConnectDeps().store }).service.begin(OCTO)).toMatchObject({ ok: true });
    } finally {
      await rm(appDir, { recursive: true, force: true });
    }
  });

  it('refuses a login that GitHub would not accept', async () => {
    const h = harness();
    expect(await h.service.begin({ kind: 'organization', login: 'a"><script>' })).toMatchObject({ ok: false, status: 400 });
  });

  it('gives the same owner the same link, also for two clicks at once, and another owner a new one', async () => {
    const h = harness();
    const [first, second] = await Promise.all([begin(h), begin(h)]);
    expect(second.startUrl).toBe(first.startUrl);
    expect((await begin(h, { kind: 'user', login: 'OCTO' })).startUrl).toBe(first.startUrl);
    expect(h.deps.createRelayChannel).toHaveBeenCalledTimes(1);
    const other = await begin(h, ACME);
    expect(other.startUrl).not.toBe(first.startUrl);
    expect(h.service.startPage(first.state)).toBeNull();
    expect(h.service.startPage(other.state)?.action).toContain('/organizations/acme/');
  });

  it('answers 502 and keeps no slot when the relay fails, sends another address or hangs', async () => {
    const h = harness({ createRelayChannel: vi.fn(async () => { throw new Error('no network'); }) });
    expect(await h.service.begin(OCTO)).toEqual({ ok: false, status: 502, error: 'Could not reach smee.io. Try again.' });
    expect(h.service.view(true).state).toBe('idle');
    expect(await harness({ createRelayChannel: async () => 'https://evil.example/x' }).service.begin(OCTO)).toMatchObject({ status: 502 });

    vi.useFakeTimers();
    const hanging = harness({ createRelayChannel: () => new Promise<string>(() => undefined) }).service.begin(OCTO);
    await vi.advanceTimersByTimeAsync(connect.RELAY_TIMEOUT_MS);
    expect(await hanging).toMatchObject({ status: 502 });
  });
});

describe('optional picks', () => {
  it('connect-optional.ac1: a picked row reaches the manifest the start page posts', async () => {
    const h = harness();
    const { state } = await begin(h, OCTO, ['issues:write']);
    expect(h.service.startPage(state)?.manifest.default_permissions.issues).toBe('write');
  });

  it('connect-optional.ac4: no picks gives only the required rows', async () => {
    const h = harness();
    const { state } = await begin(h);
    expect(h.service.startPage(state)?.manifest.default_permissions).toEqual({
      metadata: 'read', pull_requests: 'write', contents: 'write', checks: 'read', statuses: 'write', issues: 'read',
    });
  });

  it('connect-optional.ac2: a required or unknown pick is refused before the relay channel opens', async () => {
    const h = harness();
    expect(await h.service.begin(OCTO, ['issues:read'])).toMatchObject({ ok: false, status: 400, error: connect.UNKNOWN_OPTIONAL_MESSAGE });
    expect(await h.service.begin(OCTO, ['nonsense'])).toMatchObject({ ok: false, status: 400, error: connect.UNKNOWN_OPTIONAL_MESSAGE });
    expect(h.deps.createRelayChannel).not.toHaveBeenCalled();
  });

  it('connect-optional.ac3: the same owner and picks, in another order, reuse the slot; other picks open a new one', async () => {
    const h = harness();
    const first = await begin(h, OCTO, ['issues:write', 'actions:read']);
    const same = await begin(h, OCTO, ['actions:read', 'issues:write']);
    expect(same.startUrl).toBe(first.startUrl);
    expect(h.deps.createRelayChannel).toHaveBeenCalledTimes(1);
    const other = await begin(h, OCTO, ['issue_comment']);
    expect(other.startUrl).not.toBe(first.startUrl);
    expect(h.service.startPage(first.state)).toBeNull();
  });

  it('review-fix: a slower open for older picks never overwrites the newer slot that already won', async () => {
    vi.useFakeTimers();
    const resolvers: Array<(url: string) => void> = [];
    const h = harness({ createRelayChannel: vi.fn(() => new Promise<string>((resolve) => { resolvers.push(resolve); })) });
    const older = h.service.begin(OCTO, ['issues:write']);
    await vi.advanceTimersByTimeAsync(0);
    const newer = h.service.begin(OCTO, ['actions:read']);
    await vi.advanceTimersByTimeAsync(0);
    expect(resolvers).toHaveLength(2);
    // The newer call's relay answers first; the older one answers after.
    resolvers[1]!('https://smee.io/newer');
    const newerResult = await newer;
    if (!newerResult.ok) throw new Error(newerResult.error);
    resolvers[0]!('https://smee.io/older');
    expect(await older).toMatchObject({ ok: false, status: 409 });
    const newerState = new URL(newerResult.startUrl).searchParams.get('state')!;
    expect(h.service.startPage(newerState)?.manifest.default_permissions.actions).toBe('read');
  });
});

describe('complete', () => {
  it('writes the App with its relay address and starts using it', async () => {
    const h = harness();
    const { state } = await begin(h);
    expect(await h.service.complete(callback(state))).toEqual({
      kind: 'succeeded', slug: 'overdeck-octo', installUrl: 'https://github.com/apps/overdeck-octo/installations/new',
    });
    h.service.stop();
    expect(h.deps.exchange).toHaveBeenCalledWith(CODE);
    expect(h.memory.app).toEqual({ appId: '4242', slug: 'overdeck-octo', privateKey: KEY, webhookSecret: HOOK_VALUE, smeeUrl: 'https://smee.io/channel-1' });
    expect(h.deps.activate).toHaveBeenCalledTimes(1);
    expect(h.service.view(true)).toMatchObject({ state: 'succeeded', startUrl: null });
  });

  it('refuses a wrong state and keeps the slot', async () => {
    const h = harness();
    const { state } = await begin(h);
    expect(await h.service.complete(callback('wrong'))).toEqual({ kind: 'expired' });
    expect(await h.service.complete(new URLSearchParams())).toEqual({ kind: 'expired' });
    expect(h.deps.exchange).not.toHaveBeenCalled();
    expect(await h.service.complete(callback(state))).toMatchObject({ kind: 'succeeded' });
    h.service.stop();
  });

  it('uses a state once, also while the first use still runs', async () => {
    const h = harness();
    const { state } = await begin(h);
    const first = h.service.complete(callback(state));
    expect(await h.service.complete(callback(state))).toEqual({ kind: 'expired' });
    expect(await first).toMatchObject({ kind: 'succeeded' });
    expect(await h.service.complete(callback(state))).toEqual({ kind: 'expired' });
    expect(h.deps.exchange).toHaveBeenCalledTimes(1);
    h.service.stop();
  });

  it('starts no second App while the first is being finished', async () => {
    let answer: (result: ExchangeResult) => void = () => undefined;
    let asked: () => void = () => undefined;
    const exchangeRuns = new Promise<void>((done) => { asked = done; });
    const h = harness({ exchange: () => new Promise<ExchangeResult>((done) => { answer = done; asked(); }) });
    const { state } = await begin(h);
    const first = h.service.complete(callback(state));
    await exchangeRuns;
    expect(h.service.view(true)).toMatchObject({ state: 'pending', startUrl: null });
    expect(await h.service.begin(ACME)).toMatchObject({ ok: false, status: 409 });
    answer(EXCHANGED);
    expect(await first).toMatchObject({ kind: 'succeeded' });
    h.service.stop();
  });

  it('refuses a state that is 60 minutes old', async () => {
    const h = harness();
    const { state } = await begin(h);
    h.advance(connect.PENDING_CONNECT_TTL_MS - 1);
    expect(h.service.startPage(state)).not.toBeNull();
    h.advance(1);
    expect(h.service.startPage(state)).toBeNull();
    expect(await h.service.complete(callback(state))).toEqual({ kind: 'expired' });
    expect(h.deps.exchange).not.toHaveBeenCalled();
    expect(h.service.view(true)).toMatchObject({ state: 'failed', message: connect.CONNECT_EXPIRED_MESSAGE });
  });

  it.each([
    [OCTO, null, 'https://github.com/settings/apps'],
    [OCTO, 'overdeck-octo', 'https://github.com/settings/apps/overdeck-octo/advanced'],
    [ACME, null, 'https://github.com/organizations/acme/settings/apps'],
    [ACME, 'overdeck-acme', 'https://github.com/organizations/acme/settings/apps/overdeck-acme/advanced'],
  ])('after a failed exchange for %j with slug %s links to where the App is deleted', async (owner, slug, deleteUrl) => {
    const h = harness({ exchange: async () => ({ ok: false, reason: 'bad-answer', status: 201, slug }) });
    const { state } = await begin(h, owner);
    expect(await h.service.complete(callback(state))).toMatchObject({ kind: 'failed', deleteUrl });
    expect(h.memory.state).toBe('none');
    expect(h.service.view(false)).toMatchObject({ state: 'failed', deleteUrl });
    expect(h.deps.activate).not.toHaveBeenCalled();
  });

  it('does not exchange the code when an App appeared meanwhile', async () => {
    const h = harness();
    const { state } = await begin(h);
    h.memory.state = 'connected';
    expect(await h.service.complete(callback(state))).toMatchObject({ kind: 'failed', deleteUrl: 'https://github.com/settings/apps' });
    expect(h.deps.exchange).not.toHaveBeenCalled();
  });

  it('leaves the real App folder absent when a write fails, and says where to delete the App', async () => {
    let writes = 0;
    const failing = (async (...args: Parameters<typeof writeFile>) => {
      writes += 1;
      if (writes === 3) throw Object.assign(new Error(`cannot write ${HOOK_VALUE}`), { code: 'ENOSPC' });
      return writeFile(...args);
    }) as typeof writeFile;
    const h = harness({
      store: {
        readSetupState: () => store.readSetupState(),
        readMissingAppFile: () => store.readMissingAppFile(),
        readUnexpectedEntries: () => store.readUnexpectedEntries(),
        commitNewApp: (app) => store.commitNewApp(app, { writeFile: failing }),
        writeInstallationId: (id) => store.writeInstallationId(id),
      },
    });
    const { state } = await begin(h);
    expect(await h.service.complete(callback(state))).toEqual({
      kind: 'failed',
      message: 'Overdeck could not save the App\'s files (ENOSPC).',
      deleteUrl: 'https://github.com/settings/apps/overdeck-octo/advanced',
    });
    expect(await store.readSetupState()).toBe('none');
    expect(await readdir(dirname(appDir))).toEqual(['credentials']);
    expect(await readdir(join(dirname(appDir), 'credentials'))).toEqual([]);
  });
});

describe('the installation watch', () => {
  it('stores the id that appears on the third poll and then stops', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.deps.findInstallation.mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('GitHub could not answer (500).')).mockResolvedValueOnce('77');
    const { state } = await begin(h);
    await h.service.complete(callback(state));
    h.service.watchInstallation();
    await vi.advanceTimersByTimeAsync(2 * connect.INSTALL_POLL_MS);
    expect(h.deps.findInstallation).toHaveBeenCalledTimes(2);
    expect(h.memory.state).toBe('created');
    await vi.advanceTimersByTimeAsync(connect.INSTALL_POLL_MS);
    expect(h.memory).toMatchObject({ state: 'connected', installation: '77' });
    expect(h.deps.activate).toHaveBeenCalledTimes(2);
    expect(h.deps.runCheck).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10 * connect.INSTALL_POLL_MS);
    expect(h.deps.findInstallation).toHaveBeenCalledTimes(3);
  });

  it('gives up after 30 minutes, and never runs where it may not write', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.memory.state = 'created';
    h.service.watchInstallation();
    await vi.advanceTimersByTimeAsync(connect.INSTALL_POLL_MS);
    h.advance(connect.INSTALL_WATCH_MS);
    await vi.advanceTimersByTimeAsync(connect.INSTALL_WATCH_MS);
    expect(h.deps.findInstallation).toHaveBeenCalledTimes(2);

    // An open dashboard starts it again, at one look a minute.
    h.service.watchInstallation();
    await vi.advanceTimersByTimeAsync(connect.INSTALL_SLOW_POLL_MS - 1);
    expect(h.deps.findInstallation).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.deps.findInstallation).toHaveBeenCalledTimes(3);
    h.service.stop();

    const peer = harness({ isPeer: () => true });
    peer.memory.state = 'created';
    peer.service.watchInstallation();
    await vi.advanceTimersByTimeAsync(10 * connect.INSTALL_POLL_MS);
    expect(peer.deps.findInstallation).not.toHaveBeenCalled();
  });
});

it('never logs or returns the code, the key or the webhook secret', async () => {
  const outputs: unknown[] = [];
  for (const exchange of [
    async () => EXCHANGED,
    async (): Promise<ExchangeResult> => ({ ok: false, reason: 'refused', status: 404, slug: null }),
  ]) {
    const h = harness({ exchange });
    const { state } = await begin(h);
    outputs.push(await h.service.complete(callback(state)), h.service.view(true), h.service.view(false));
    h.service.stop();
  }
  const text = JSON.stringify(outputs) + logs.join('\n');
  for (const secret of [CODE, 'fake-key-text', HOOK_VALUE]) expect(text).not.toContain(secret);
});
