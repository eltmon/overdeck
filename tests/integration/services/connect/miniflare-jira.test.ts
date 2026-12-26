/**
 * The hosted Jira sign-in on real workerd (PRD PAN-6924 WI-7 step 2).
 *
 * Bundles the Worker with wrangler's `--dry-run` deploy, as miniflare-slack.test.ts does, and runs it in
 * Miniflare with both Durable Object classes, the Linear, Slack and Jira secrets, and an outbound stub
 * for all three providers. The scenarios run in order and share one state: (a) sign-in, (b) sealed
 * token, (c) rotation, (d) wrong machine and account, (e) Slack and Linear beside Jira, (f) machine
 * removal, (g) disconnect, (h) leaks. Every wait is on a socket frame, never on the clock.
 */
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MachineKeyPair } from '../../../../src/lib/anywhere/machine-key.ts';
import { openSealed } from '../../../../src/lib/anywhere/sealed-box.ts';

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, '../../../..');
const SERVICE_DIR = join(ROOT, 'services/connect');

// miniflare and wrangler are devDependencies of the services/connect workspace, not of the root.
const serviceRequire = createRequire(join(SERVICE_DIR, 'package.json'));
type MiniflareModule = typeof import('../../../../services/connect/node_modules/miniflare');
const { Miniflare } = serviceRequire('miniflare') as MiniflareModule;
type Miniflare = InstanceType<MiniflareModule['Miniflare']>;

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;

const BASE = 'https://connect.test';
const SLOW = 60_000;
/** Built at run time: nothing that looks like a secret is in this file, and no other text can match. */
const sentinel = (name: string) => `${name}-${randomBytes(12).toString('hex')}`;
const SECRET = { jira: sentinel('jira-client'), slack: sentinel('slack-client'), linear: sentinel('linear-client'), bot: sentinel('slack-bot'), app: sentinel('linear-app') };
const SITE = 'https://acme.atlassian.net';
const CLOUD_ID = '1324a887-45db-1bf4-1e99-ef0ff456d421';

/** Machines 1 to 3 belong to 'u-jira', machine 9 to another account. */
const machineToken = (n: number) => 'odd_' + n.toString(16).padStart(64, '4');
const envId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    const match = /^odd_4+([0-9a-f])$/.exec(token);
    if (!match) return { ok: false, error: 'invalid_token' };
    const other = match[1] === '9';
    return { ok: true, userId: other ? 'u-other' : 'u-jira', githubId: other ? 42 : 41, deviceId: 'd-j' + match[1], entitlement: { plan: 'free', maxDevices: 3 } };
  }
  async deviceStatus() {
    return { active: true };
  }
  // PAN-6957: any odci_ code is the Jira account's owner check.
  async redeemConnectCode(input) {
    return /^odci_[0-9a-f]{64}$/.test(input.code) ? { ok: true, userId: 'u-jira', githubLogin: 'ada' } : { ok: false, error: 'invalid_grant' };
  }
}
export default { fetch() { return new Response('account stub'); } };
`;

function keyPair(fill: number): MachineKeyPair {
  const publicKey = Buffer.alloc(32);
  const secretKey = Buffer.alloc(32);
  sodium.crypto_box_seed_keypair(publicKey, secretKey, Buffer.alloc(32, fill));
  return { publicKey, secretKey };
}
const keysOf = (n: number): MachineKeyPair => keyPair(0x50 + n);

/** The Atlassian stub: each grant is one chain of refresh tokens, and a spent one is refused. */
const atlassian = {
  issued: [] as string[],
  codes: [] as string[],
  live: new Map<string, string>(),
  refreshes: 0,
};
const unexpectedOutbound: string[] = [];
const logs: string[] = [];
const bodies: string[] = [];

function issuePair(person: string, expiresIn: number): Response {
  const [access, refresh] = [sentinel('access'), sentinel('refresh')];
  atlassian.issued.push(access, refresh);
  atlassian.live.set(refresh, person);
  atlassian.live.set(access, person);
  return Response.json({ access_token: access, refresh_token: refresh, expires_in: expiresIn, token_type: 'Bearer' });
}

async function atlassianApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.href === 'https://auth.atlassian.com/oauth/token') {
    const body = (await request.json()) as Record<string, string>;
    if (body['client_secret'] !== SECRET.jira) return Response.json({ error: 'invalid_client' }, { status: 401 });
    if (body['grant_type'] === 'authorization_code') return issuePair(String(body['code']).split('-')[0] ?? '', 3600);
    const person = atlassian.live.get(String(body['refresh_token']));
    if (person === undefined) return Response.json({ error: 'invalid_grant' }, { status: 403 });
    atlassian.live.delete(String(body['refresh_token']));
    atlassian.refreshes += 1;
    return issuePair(person, 3600);
  }
  const person = atlassian.live.get((request.headers.get('authorization') ?? '').replace(/^Bearer /, ''));
  if (person === undefined) return Response.json({ message: 'Unauthorized' }, { status: 401 });
  if (url.href === 'https://api.atlassian.com/oauth/token/accessible-resources') {
    return Response.json([{ id: CLOUD_ID, name: 'Acme', url: SITE, scopes: ['read:jira-work', 'write:jira-work', 'read:jira-user'] }]);
  }
  if (url.href === `https://api.atlassian.com/ex/jira/${CLOUD_ID}/rest/api/3/myself`) return Response.json({ accountId: `557058:${person}`, displayName: person });
  unexpectedOutbound.push(`${request.method} ${request.url}`);
  return new Response('unexpected', { status: 599 });
}

async function slackApi(request: Request): Promise<Response> {
  const method = new URL(request.url).pathname;
  if (method === '/api/oauth.v2.access') {
    return Response.json({ ok: true, access_token: SECRET.bot, token_type: 'bot', bot_user_id: 'UBOT', team: { id: 'T1', name: 'Acme' }, is_enterprise_install: false, authed_user: { id: 'U1' } });
  }
  return Response.json({ ok: true, user: { name: 'ada' } });
}

async function linearApi(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);
  const text = await request.text();
  if (pathname === '/oauth/token') {
    const app = new URLSearchParams(text).get('code') === 'app-code';
    return Response.json({ access_token: app ? SECRET.app : 'user-token', refresh_token: app ? `${SECRET.app}-r` : 'user-refresh', expires_in: 86_399 });
  }
  if (pathname !== '/graphql') return new Response(null, { status: 200 });
  const app = request.headers.get('authorization') === `Bearer ${SECRET.app}`;
  return Response.json({ data: { viewer: { id: app ? 'app-user-1' : 'user-1', name: 'Ada', organization: { id: 'org-1', name: 'Acme' } } } });
}

async function outbound(request: Request): Promise<Response> {
  const { host } = new URL(request.url);
  if (host === 'auth.atlassian.com' || host === 'api.atlassian.com') return atlassianApi(request);
  if (host === 'slack.com') return slackApi(request);
  if (host === 'api.linear.app') return linearApi(request);
  unexpectedOutbound.push(`${request.method} ${request.url}`);
  return new Response('unexpected outbound request', { status: 599 });
}

let tmp = '';
let mf: Miniflare;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'overdeck-connect-jira-mf-'));
  await execFileAsync(join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js'), ['deploy', '--dry-run', '--outdir', tmp], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(tmp, 'index.js'), 'utf8');
  const text = (value: string) => ({ type: 'text' as const, value });
  mf = new Miniflare({
    // On disk, so scenario (h) can scan every byte both Durable Objects stored.
    resourcePersistencePath: join(tmp, 'state'),
    handleStructuredLogs: (log) => logs.push(log.message),
    workers: [
      {
        config: {
          name: 'overdeck-connect',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'index.js', modules: { 'index.js': { type: 'esm', contents: bundle } } },
          env: {
            DIRECTORY: { type: 'durable-object', worker: 'overdeck-connect', exportName: 'AccountDirectory' },
            INSTALLS: { type: 'durable-object', worker: 'overdeck-connect', exportName: 'IntegrationInstall' },
            ACCOUNT: { type: 'worker', worker: 'account-stub', exportName: 'AccountRpc' },
            PUBLIC_BASE_URL: text(BASE),
            ACCOUNT_BASE_URL: text('https://account.test'),
            LINEAR_CLIENT_ID: text('linear-id'), LINEAR_CLIENT_SECRET: text(SECRET.linear), LINEAR_WEBHOOK_SECRET: text('linear-hook'),
            SLACK_CLIENT_ID: text('slack-id'), SLACK_CLIENT_SECRET: text(SECRET.slack), SLACK_SIGNING_SECRET: text('slack-sign'),
            JIRA_CLIENT_ID: text('jira-id'), JIRA_CLIENT_SECRET: text(SECRET.jira),
            INTEGRATION_TOKEN_KEYS: text(`k1:${Buffer.alloc(32, 5).toString('base64')}`),
          },
          exports: {
            AccountDirectory: { type: 'durable-object', storage: 'sqlite' },
            IntegrationInstall: { type: 'durable-object', storage: 'sqlite' },
          },
        },
        dev: { outboundService: { type: 'fetcher', handler: outbound } },
      },
      {
        config: {
          name: 'account-stub',
          compatibilityDate: '2026-09-01',
          manifest: { mainModule: 'stub.js', modules: { 'stub.js': { type: 'esm', contents: ACCOUNT_STUB } } },
        },
      },
    ],
  });
  await mf.ready;
}, 180_000);

afterAll(async () => {
  await mf?.dispose();
  if (tmp) await rm(tmp, { recursive: true, force: true });
}, 60_000);

type Frame = Record<string, unknown>;

/** One machine's socket: records every frame and resolves waits on frames only. */
class Peer {
  readonly frames: Frame[] = [];
  private wake: Array<() => void> = [];
  private seq = 0;

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String(event.data)) as Frame);
      for (const wake of this.wake.splice(0)) wake();
    });
    ws.accept();
  }

  send(frame: Frame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitFor(match: (frame: Frame) => boolean, from = 0): Promise<Frame> {
    for (;;) {
      const found = this.frames.slice(from).find(match);
      if (found) return found;
      await new Promise<void>((wake) => this.wake.push(wake));
    }
  }

  /** Sends one request frame and returns its answer, an `error` frame included. */
  async ask(frame: Frame): Promise<Frame> {
    const requestId = `q-${++this.seq}`;
    this.send({ ...frame, requestId });
    return this.waitFor((f) => f['requestId'] === requestId);
  }

  async installs(): Promise<Frame[]> {
    return (await this.ask({ type: 'integration-list' }))['installs'] as Frame[];
  }
}

async function get(path: string, cookie?: string): Promise<{ status: number; text: string; location: URL | null; cookie: string }> {
  const init = { redirect: 'manual', headers: cookie === undefined ? {} : { Cookie: cookie } };
  const res = (await mf.dispatchFetch(`${BASE}${path}`, init as never)) as unknown as Response;
  const text = await res.text();
  bodies.push(text);
  const location = res.headers.get('Location');
  return { status: res.status, text, location: location === null ? null : new URL(location), cookie: (res.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '' };
}

const ODCI = `odci_${'7c'.repeat(32)}`;

/** PAN-6957: /install sends the browser to the account owner check; /owner brings it back to the provider. */
async function ownerCheck(provider: string, state: string): Promise<{ cookie: string; consent: Awaited<ReturnType<typeof get>> }> {
  const install = await get(`/i/${provider}/install?state=${state}`);
  expect(install.status).toBe(302);
  expect(install.location?.origin).toBe('https://account.test');
  expect(install.location?.searchParams.get('state')).toBe(state);
  const consent = await get(`/i/${provider}/owner?code=${ODCI}&state=${state}`, install.cookie);
  expect(consent.status).toBe(302);
  return { cookie: install.cookie, consent };
}

/** A machine's install link, opened and past the owner check in one browser. */
async function signIn(peer: Peer, provider: string): Promise<{ state: string; cookie: string }> {
  const state = await startState(peer, provider);
  return { state, cookie: (await ownerCheck(provider, state)).cookie };
}

async function register(n: number): Promise<Peer> {
  const res = (await mf.dispatchFetch(`${BASE}/v1/directory`, { headers: { Upgrade: 'websocket', Authorization: `Bearer ${machineToken(n)}` } } as never)) as unknown as Response & { webSocket: WebSocket };
  expect(res.status).toBe(101);
  const peer = new Peer(res.webSocket);
  peer.send({
    type: 'hello', protocol: 1, environmentId: envId(n), label: `Machine ${n}`, publicKeyHex: keysOf(n).publicKey.toString('hex'),
    serverVersion: '0.97.0', linkProtocol: 1, endpoints: [],
  });
  await peer.waitFor((f) => f['type'] === 'welcome');
  return peer;
}

async function startState(peer: Peer, provider: string): Promise<string> {
  const answer = await peer.ask({ type: 'integration-install-start', provider });
  return new URL(String(answer['url'])).searchParams.get('state') ?? '';
}

/** `person` approves on Atlassian's page and comes back. */
async function approve(link: { state: string; cookie: string }, person: string): Promise<{ status: number; text: string }> {
  const code = sentinel(person);
  atlassian.codes.push(code);
  return get(`/i/jira/callback?code=${code}&state=${link.state}`, link.cookie);
}

const jiraOf = (installs: Frame[]) => installs.filter((install) => install['provider'] === 'jira');

async function tokenOf(peer: Peer, n: number, workspaceId: string, forceRefresh: boolean): Promise<Record<string, unknown>> {
  const result = await peer.ask({ type: 'integration-token', provider: 'jira', workspaceId, forceRefresh });
  expect(result['type']).toBe('integration-token-result');
  return JSON.parse(openSealed(Buffer.from(String(result['sealed']), 'base64'), keysOf(n))?.toString('utf8') ?? 'null') as Record<string, unknown>;
}

async function filesUnder(dir: string): Promise<string[]> {
  return (await readdir(dir, { withFileTypes: true, recursive: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

let target: Peer;
let observer: Peer;
let ada = '';

describe('Jira sign-in on real workerd (PAN-6924 WI-7)', () => {
  it('(a) signs one person in to one site for the machine that started it', async () => {
    target = await register(1);
    observer = await register(2);
    expect(JSON.parse((await get('/healthz')).text)).toMatchObject({ linear: true, slack: true, jira: true });

    const state = await startState(target, 'jira');
    const { cookie, consent } = await ownerCheck('jira', state);
    expect(consent.location?.host).toBe('auth.atlassian.com');
    expect(consent.location?.searchParams.get('redirect_uri')).toBe(`${BASE}/i/jira/callback`);

    // PAN-6957: a callback in another browser is refused and asks Atlassian nothing.
    const stranger = await startState(target, 'jira');
    await ownerCheck('jira', stranger);
    const issuedBefore = atlassian.issued.length;
    expect((await approve({ state: stranger, cookie: '' }, 'eve')).status).toBe(403);
    expect(atlassian.issued).toHaveLength(issuedBefore);

    const from = target.frames.length;
    const done = await approve({ state, cookie }, 'ada');
    expect(done.status).toBe(200);
    expect(done.text).toContain(`${SITE} is connected as ada.`);
    await target.waitFor((f) => f['type'] === 'integration-changed', from);
    const [install, ...rest] = await target.installs();
    expect(rest).toEqual([]);
    ada = String(install?.['workspaceId']);
    expect(ada).toMatch(/^[0-9a-f]{64}$/);
    expect(install).toMatchObject({ provider: 'jira', workspaceName: SITE, environmentId: envId(1), status: 'active', allowlist: [], jira: { site: SITE, cloudId: CLOUD_ID }, installer: { id: ada, name: 'Jira user' } });

    // The spent link exchanges nothing more.
    const issued = atlassian.issued.length;
    expect((await approve({ state, cookie }, 'ada')).status).toBe(400);
    expect(atlassian.issued).toHaveLength(issued);
  }, SLOW);

  it('(b) seals the access token to the target machine', async () => {
    expect(await tokenOf(target, 1, ada, false)).toMatchObject({ accessToken: atlassian.issued[0], appUserId: '' });
    expect(atlassian.refreshes).toBe(0);
  }, SLOW);

  it('(c) rotates once for callers at the same time, and hands out the new token after that', async () => {
    const both = await Promise.all([tokenOf(target, 1, ada, true), tokenOf(target, 1, ada, true)]);
    const rotated = atlassian.issued.at(-2);
    expect(rotated).not.toBe(atlassian.issued[0]);
    expect((await tokenOf(target, 1, ada, false))['accessToken']).toBe(rotated);
    expect(both.map((token) => token['accessToken'])).toContain(rotated);
    // The stub refuses a spent refresh token, so a second rotation proves the new one was stored.
    const before = atlassian.refreshes;
    expect((await tokenOf(target, 1, ada, true))['accessToken']).toBe(atlassian.issued.at(-2));
    expect(atlassian.refreshes).toBe(before + 1);
  }, SLOW);

  it('(d) another machine or account gets an error frame and changes nothing', async () => {
    const stranger = await register(9);
    const ask = { provider: 'jira', workspaceId: ada };
    expect(await observer.ask({ ...ask, type: 'integration-token', forceRefresh: true })).toMatchObject({ type: 'error', code: 'not_target_machine' });
    expect(await observer.ask({ ...ask, type: 'integration-uninstall' })).toMatchObject({ type: 'error', code: 'not_target_machine' });
    expect(await stranger.ask({ ...ask, type: 'integration-token', forceRefresh: true })).toMatchObject({ type: 'error', code: 'unknown_install' });
    expect(await stranger.ask({ ...ask, type: 'integration-uninstall' })).toMatchObject({ type: 'error', code: 'unknown_install' });
    expect(await stranger.installs()).toEqual([]);
    expect(await target.ask({ ...ask, type: 'integration-allowlist', add: [{ id: 'bo', name: 'Bo' }], remove: [] })).toMatchObject({ type: 'error', code: 'bad_frame' });
    for (const frame of [...observer.frames, ...stranger.frames]) expect(frame['type']).not.toBe('integration-token-result');
    expect(jiraOf(await target.installs())).toHaveLength(1);
  }, SLOW);

  it('(e) a coworker at the same site, Slack and Linear sit beside it', async () => {
    expect((await approve(await signIn(target, 'jira'), 'bo')).status).toBe(200);
    const slack = await signIn(target, 'slack');
    expect((await get(`/i/slack/callback?code=c&state=${slack.state}`, slack.cookie)).status).toBe(200);
    const linear = await signIn(target, 'linear');
    expect((await get(`/i/linear/identify?code=user-code&state=${linear.state}`, linear.cookie)).status).toBe(302);
    expect((await get(`/i/linear/callback?code=app-code&state=${linear.state}`, linear.cookie)).status).toBe(200);

    const installs = await target.installs();
    expect(installs.map((install) => install['provider']).sort()).toEqual(['jira', 'jira', 'linear', 'slack']);
    const [first, second] = jiraOf(installs);
    expect(first?.['jira']).toEqual(second?.['jira']);
    expect(first?.['workspaceId']).not.toBe(second?.['workspaceId']);
  }, SLOW);

  it('(f) removing a machine deletes its grant, and its open sign-in cannot finish', async () => {
    const leaving = await register(3);
    expect((await approve(await signIn(leaving, 'jira'), 'ada')).status).toBe(200);
    expect(jiraOf(await target.installs())).toHaveLength(3);
    const open = await signIn(leaving, 'jira');
    const from = target.frames.length;
    leaving.send({ type: 'forget', environmentId: envId(3) });
    await target.waitFor((f) => f['type'] === 'integration-changed', from);
    expect(jiraOf(await target.installs()).map((install) => install['environmentId'])).toEqual([envId(1), envId(1)]);
    expect((await approve(open, 'ada')).status).toBe(502);
    expect(jiraOf(await target.installs())).toHaveLength(2);
  }, SLOW);

  it('(g) disconnecting removes only that grant', async () => {
    const answer = await target.ask({ type: 'integration-uninstall', provider: 'jira', workspaceId: ada });
    const left = answer['installs'] as Frame[];
    expect(left.map((install) => install['provider']).sort()).toEqual(['jira', 'linear', 'slack']);
    expect(left.map((install) => install['workspaceId'])).not.toContain(ada);
    expect(await target.ask({ type: 'integration-token', provider: 'jira', workspaceId: ada, forceRefresh: false })).toMatchObject({ type: 'error', code: 'unknown_install' });
  }, SLOW);

  it('(h) no secret is in storage, a log line, a page or a frame in the clear', async () => {
    const needles = [...Object.values(SECRET), ...atlassian.issued, ...atlassian.codes, ODCI];
    const files = await filesUnder(join(tmp, 'state'));
    expect(files.length).toBeGreaterThan(0);
    expect(logs.length).toBeGreaterThan(0);
    for (const file of files) {
      const bytes = await readFile(file);
      for (const needle of needles) expect(bytes.includes(Buffer.from(needle)), `${needle} in ${file}`).toBe(false);
    }
    const seen = [...logs, ...bodies, JSON.stringify(target.frames), JSON.stringify(observer.frames)].join('\n');
    for (const needle of needles) expect(seen.includes(needle), needle).toBe(false);
    expect(unexpectedOutbound).toEqual([]);
  }, SLOW);
});
