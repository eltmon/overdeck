/**
 * The Linear integration intake on real workerd (PRD PAN-6140 WI-11).
 *
 * Bundles the Worker with wrangler's `--dry-run` deploy, as miniflare.test.ts does, and runs it in
 * Miniflare with both Durable Object classes (AccountDirectory, IntegrationInstall), the four Linear
 * secrets and an outbound stub for api.linear.app. The scenarios run in order and share one install:
 * (a) install flow, (d) token refresh, (b) live event, (c) held event, (e) storage scan.
 */
import { createHmac } from 'node:crypto';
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
const WEBHOOK_SECRET = 'linear-webhook-secret-test';
const CLIENT_ID = 'linear-client-id-test';
const TOKEN_KEYS = `k1:${Buffer.alloc(32, 3).toString('base64')}`;
/** Free-plan devices of one account, 'u-linear'. */
const machineToken = (n: number) => 'odd_' + n.toString(16).padStart(64, '2');
const envId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const TARGET = 1;
const OBSERVER = 2;

/** The tokens the Linear stub hands out; none may ever reach storage in the clear. */
const STUB_TOKENS = ['user-access-token-x1', 'user-refresh-token-x1', 'app-access-token-a1', 'app-refresh-token-a1', 'app-access-token-a2', 'app-refresh-token-a2'];

const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    if (/^odd_2+[0-9a-f]$/.test(token)) {
      return { ok: true, userId: 'u-linear', githubId: 21, deviceId: 'd-l' + token.slice(-1), entitlement: { plan: 'free', maxDevices: 3 } };
    }
    return { ok: false, error: 'invalid_token' };
  }
  async deviceStatus() {
    return { active: true };
  }
  // PAN-6957: any odci_ code is this account's owner check.
  async redeemConnectCode(input) {
    return /^odci_[0-9a-f]{64}$/.test(input.code) ? { ok: true, userId: 'u-linear', githubLogin: 'ada' } : { ok: false, error: 'invalid_grant' };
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
const KEYS = { [TARGET]: keyPair(0x31), [OBSERVER]: keyPair(0x32) } as const;

/** What the Linear stub saw. */
const linear = {
  refreshes: 0,
  activities: [] as Array<{ type: string; body: string; ephemeral?: boolean }>,
  revoked: [] as string[],
  wake: [] as Array<() => void>,
};
const unexpectedOutbound: string[] = [];
const logs: string[] = [];

function notifyLinear(): void {
  const waiting = linear.wake;
  linear.wake = [];
  for (const resolve of waiting) resolve();
}

/** Waits, on stub events only, until an activity body contains `text`. */
async function activityContaining(text: string): Promise<{ type: string; body: string; ephemeral?: boolean }> {
  for (;;) {
    const found = linear.activities.find((a) => a.body.includes(text));
    if (found) return found;
    await new Promise<void>((resolve) => linear.wake.push(resolve));
  }
}

/** api.linear.app: OAuth token and revoke endpoints and GraphQL. */
async function linearApi(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const text = await request.text();
  if (url.pathname === '/oauth/token') {
    const form = new URLSearchParams(text);
    const code = form.get('code');
    const grant = form.get('grant_type');
    if (grant === 'authorization_code' && code === 'user-code') {
      return Response.json({ access_token: 'user-access-token-x1', refresh_token: 'user-refresh-token-x1', expires_in: 86399 });
    }
    if (grant === 'authorization_code' && code === 'app-code') {
      // Expires at once: the first token request must refresh it (scenario d).
      return Response.json({ access_token: 'app-access-token-a1', refresh_token: 'app-refresh-token-a1', expires_in: 1 });
    }
    if (grant === 'refresh_token' && form.get('refresh_token') === 'app-refresh-token-a1') {
      linear.refreshes += 1;
      return Response.json({ access_token: 'app-access-token-a2', refresh_token: 'app-refresh-token-a2', expires_in: 86399 });
    }
    return Response.json({ error: 'invalid_grant' }, { status: 400 });
  }
  if (url.pathname === '/oauth/revoke') {
    linear.revoked.push(new URLSearchParams(text).get('token') ?? '');
    return new Response(null, { status: 200 });
  }
  if (url.pathname === '/graphql') {
    const auth = request.headers.get('authorization') ?? '';
    const { query, variables } = JSON.parse(text) as { query: string; variables: { input?: { content?: { type: string; body: string }; ephemeral?: boolean } } };
    if (query.includes('agentActivityCreate')) {
      if (auth !== 'Bearer app-access-token-a2') return Response.json({ errors: [{ message: 'unauthorized' }] }, { status: 401 });
      const { content, ephemeral } = variables.input ?? {};
      if (content) linear.activities.push({ ...content, ...(ephemeral === undefined ? {} : { ephemeral }) });
      notifyLinear();
      return Response.json({ data: { agentActivityCreate: { success: true } } });
    }
    if (auth === 'Bearer user-access-token-x1') {
      return Response.json({ data: { viewer: { id: 'user-1', name: 'Ada', organization: { id: 'org-1', name: 'Acme' } } } });
    }
    if (auth.startsWith('Bearer app-access-token-')) {
      return Response.json({ data: { viewer: { id: 'app-user-1', organization: { id: 'org-1', name: 'Acme' } } } });
    }
    return Response.json({ errors: [{ message: 'unauthorized' }] }, { status: 401 });
  }
  unexpectedOutbound.push(`${request.method} ${request.url}`);
  return new Response('unexpected', { status: 599 });
}

let tmp = '';
let mf: Miniflare;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'overdeck-connect-linear-mf-'));
  const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
  await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', tmp], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(tmp, 'index.js'), 'utf8');
  mf = new Miniflare({
    // On disk, so scenario (e) can scan every byte both Durable Objects stored.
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
            PUBLIC_BASE_URL: { type: 'text', value: BASE },
            ACCOUNT_BASE_URL: { type: 'text', value: 'https://account.test' },
            // Worker secrets in production (PAN-6140 D-6140-17).
            LINEAR_CLIENT_ID: { type: 'text', value: CLIENT_ID },
            LINEAR_CLIENT_SECRET: { type: 'text', value: 'linear-client-secret-test' },
            LINEAR_WEBHOOK_SECRET: { type: 'text', value: WEBHOOK_SECRET },
            INTEGRATION_TOKEN_KEYS: { type: 'text', value: TOKEN_KEYS },
          },
          exports: {
            AccountDirectory: { type: 'durable-object', storage: 'sqlite' },
            IntegrationInstall: { type: 'durable-object', storage: 'sqlite' },
          },
        },
        dev: {
          outboundService: {
            type: 'fetcher',
            handler: async (request: Request) => {
              if (new URL(request.url).host === 'api.linear.app') return linearApi(request);
              unexpectedOutbound.push(`${request.method} ${request.url}`);
              return new Response('unexpected outbound request', { status: 599 });
            },
          },
        },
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

function req(path: string, init: RequestInit = {}): Promise<Response> {
  return mf.dispatchFetch(`${BASE}${path}`, { redirect: 'manual', ...init } as never) as unknown as Promise<Response>;
}

type Frame = Record<string, unknown>;

/** One socket: records every frame and the close, and resolves waits on events only. */
class Peer {
  readonly frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  private wake: Array<() => void> = [];

  constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (event) => {
      this.frames.push(JSON.parse(String(event.data)) as Frame);
      this.notify();
    });
    ws.addEventListener('close', (event) => {
      this.closed = { code: event.code, reason: event.reason };
      this.notify();
    });
    ws.accept();
  }

  private notify(): void {
    const waiting = this.wake;
    this.wake = [];
    for (const resolve of waiting) resolve();
  }

  send(frame: Frame): void {
    this.ws.send(JSON.stringify(frame));
  }

  close(): void {
    this.ws.close(1000, 'done');
  }

  /** Waits for the first frame from index `from` matching `match`, and returns it. */
  async waitFor(match: (frame: Frame) => boolean, from = 0): Promise<Frame> {
    for (;;) {
      const found = this.frames.slice(from).find(match);
      if (found) return found;
      if (this.closed) throw new Error(`socket closed (${JSON.stringify(this.closed)}) before a matching frame; got ${JSON.stringify(this.frames)}`);
      await new Promise<void>((resolve) => this.wake.push(resolve));
    }
  }
}

const isType = (type: string) => (f: Frame) => f['type'] === type;

/** Registers machine `n` on a fresh socket and waits for its welcome. */
async function register(n: 1 | 2): Promise<Peer> {
  const res = (await req('/v1/directory', { headers: { Upgrade: 'websocket', Authorization: `Bearer ${machineToken(n)}` } })) as Response & {
    webSocket: WebSocket | null;
  };
  expect(res.status).toBe(101);
  const peer = new Peer(res.webSocket as WebSocket);
  peer.send({
    type: 'hello', protocol: 1, environmentId: envId(n), label: n === TARGET ? 'Studio' : 'Observer',
    publicKeyHex: KEYS[n].publicKey.toString('hex'), serverVersion: '0.93.0', linkProtocol: 1, endpoints: [],
  });
  await peer.waitFor(isType('welcome'));
  return peer;
}

function createdEvent(sessionId: string, title: string): string {
  return JSON.stringify({
    type: 'AgentSessionEvent',
    action: 'created',
    organizationId: 'org-1',
    oauthClientId: CLIENT_ID,
    appUserId: 'app-user-1',
    webhookTimestamp: Date.now(),
    agentSession: { id: sessionId, creatorId: 'user-1', issue: { id: `issue-${sessionId}`, title } },
  });
}

function postWebhook(body: string): Promise<Response> {
  return req('/i/linear/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Linear-Signature': createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex') },
    body,
  });
}

/** Opens an integration-event frame with the machine key. */
function envelopeOf(frame: Frame, keys: MachineKeyPair): Record<string, unknown> {
  const opened = openSealed(Buffer.from(String(frame['sealed']), 'base64'), keys);
  if (opened === null) throw new Error('the integration-event did not open with the machine key');
  return JSON.parse(opened.toString('utf8')) as Record<string, unknown>;
}

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await filesUnder(path)));
    else out.push(path);
  }
  return out;
}

const postedBodies: string[] = [];
let target: Peer;
let observer: Peer;

describe('Linear integration intake on real workerd (PAN-6140 WI-11)', () => {
  it('(a) installs through the three redirects and tells the machine integration-changed', async () => {
    target = await register(TARGET);
    observer = await register(OBSERVER);
    target.send({ type: 'integration-install-start', requestId: 'install-1', provider: 'linear' });
    const answer = await target.waitFor(isType('integration-install-url'));
    const installUrl = new URL(String(answer['url']));
    expect(`${installUrl.origin}${installUrl.pathname}`).toBe(`${BASE}/i/linear/install`);
    const state = installUrl.searchParams.get('state') ?? '';

    // PAN-6957: /install sends the browser to the account owner check; /owner brings it back to Linear.
    const check = await req(`/i/linear/install?state=${state}`);
    expect(check.status).toBe(302);
    expect(new URL(check.headers.get('Location') ?? '').origin).toBe('https://account.test');
    const cookie = (check.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';
    const withCookie = { headers: { Cookie: cookie } };
    const first = await req(`/i/linear/owner?code=odci_${'7c'.repeat(32)}&state=${state}`, withCookie);
    expect(first.status).toBe(302);
    expect(new URL(first.headers.get('Location') ?? '').searchParams.get('scope')).toBe('read');
    const second = await req(`/i/linear/identify?code=user-code&state=${state}`, withCookie);
    expect(second.status).toBe(302);
    expect(new URL(second.headers.get('Location') ?? '').searchParams.get('actor')).toBe('app');
    expect(linear.revoked).toEqual(expect.arrayContaining(['user-access-token-x1']));

    const from = target.frames.length;
    const third = await req(`/i/linear/callback?code=app-code&state=${state}`, withCookie);
    expect(third.status).toBe(200);
    expect(await third.text()).toContain('Overdeck is installed in Acme.');
    await target.waitFor(isType('integration-changed'), from);

    target.send({ type: 'integration-list', requestId: 'list-1' });
    const list = await target.waitFor((f) => f['type'] === 'integration-installs' && f['requestId'] === 'list-1');
    expect(list['installs']).toEqual([expect.objectContaining({ workspaceId: 'org-1', workspaceName: 'Acme', environmentId: envId(TARGET), status: 'active' })]);
  }, SLOW);

  it('(d) refreshes an expired token once and hands the target machine the new one, sealed', async () => {
    target.send({ type: 'integration-token', requestId: 'token-1', provider: 'linear', workspaceId: 'org-1', forceRefresh: false });
    const result = await target.waitFor((f) => f['requestId'] === 'token-1');
    expect(result['type']).toBe('integration-token-result');
    const opened = openSealed(Buffer.from(String(result['sealed']), 'base64'), KEYS[TARGET]);
    expect(JSON.parse(opened?.toString('utf8') ?? 'null')).toMatchObject({ accessToken: 'app-access-token-a2', appUserId: 'app-user-1' });
    expect(linear.refreshes).toBe(1);

    target.send({ type: 'integration-token', requestId: 'token-2', provider: 'linear', workspaceId: 'org-1', forceRefresh: false });
    await target.waitFor((f) => f['requestId'] === 'token-2');
    expect(linear.refreshes).toBe(1);

    observer.send({ type: 'integration-token', requestId: 'token-3', provider: 'linear', workspaceId: 'org-1', forceRefresh: false });
    expect(await observer.waitFor((f) => f['requestId'] === 'token-3')).toMatchObject({ type: 'error', code: 'not_target_machine' });
  }, SLOW);

  it('(b) delivers a signed created event to the online machine and posts that it arrived', async () => {
    const body = createdEvent('session-live', 'Fix the flaky export job');
    postedBodies.push(body);
    const from = target.frames.length;
    const res = await postWebhook(body);
    expect(res.status).toBe(200);
    const frame = await target.waitFor(isType('integration-event'), from);
    expect(frame).toMatchObject({ provider: 'linear', workspaceId: 'org-1' });
    const envelope = envelopeOf(frame, KEYS[TARGET]);
    expect(envelope).toMatchObject({ v: 1, eventId: frame['eventId'], kind: 'created', sessionId: 'session-live', actorId: 'user-1' });
    expect(envelope['body']).toBe(body);
    expect(await activityContaining('got your message')).toEqual({ type: 'thought', body: 'Overdeck got your message. The answer comes here.', ephemeral: true });
    target.send({ type: 'integration-ack', eventId: frame['eventId'] });

    // A redelivery is answered 200 and forwards nothing.
    expect((await postWebhook(body)).status).toBe(200);
  }, SLOW);

  it('(c) holds an event for the offline machine, says "Queued:", and delivers it after the machine reconnects', async () => {
    const seenOffline = observer.frames.length;
    target.close();
    await observer.waitFor(
      (f) => f['type'] === 'directory' && (f['machines'] as Array<Record<string, unknown>>).some((m) => m['environmentId'] === envId(TARGET) && m['online'] === false),
      seenOffline,
    );

    const body = createdEvent('session-held', 'Rotate the signing keys');
    postedBodies.push(body);
    expect((await postWebhook(body)).status).toBe(200);
    expect((await activityContaining('Queued:')).body).toBe('Queued: Studio is offline. Work starts when it reconnects (within 24 hours).');

    target = await register(TARGET);
    const frame = await target.waitFor(isType('integration-event'));
    expect(envelopeOf(frame, KEYS[TARGET])['body']).toBe(body);
    // The event from (b) was acked, so only the held one arrives.
    expect(target.frames.filter(isType('integration-event'))).toHaveLength(1);
    target.send({ type: 'integration-ack', eventId: frame['eventId'] });
  }, SLOW);

  it('(e) stores no stub token and no webhook body in the clear, and made no unexpected request', async () => {
    const files = await filesUnder(join(tmp, 'state'));
    expect(files.length).toBeGreaterThan(0);
    const needles = [...STUB_TOKENS, ...postedBodies, 'Fix the flaky export job', 'Rotate the signing keys'];
    for (const file of files) {
      const bytes = await readFile(file);
      for (const needle of needles) expect(bytes.includes(Buffer.from(needle)), `${needle} in ${file}`).toBe(false);
    }
    for (const line of logs) {
      for (const needle of needles) expect(line).not.toContain(needle);
    }
    expect(unexpectedOutbound).toEqual([]);
  }, SLOW);
});
