/**
 * The Slack integration intake on real workerd (PRD PAN-6141 WI-11).
 *
 * Bundles the Worker with wrangler's `--dry-run` deploy, as miniflare-linear.test.ts does, and runs it
 * in Miniflare with both Durable Object classes, the Linear and the Slack secrets, and an outbound stub
 * for slack.com. The scenarios run in order and share one install: (a) install flow, (f) token,
 * (b) live mention, (c) held mention, (d) button click, (e) refusal, (g) storage scan, (h) removal.
 * Every wait is on a stub event or a socket frame, never on the clock.
 */
import { createHmac } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeDelegation } from '../../../../packages/contracts/src/factory-bridge.ts';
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
const SIGNING_SECRET = 'slack-signing-secret-test';
const CLIENT_ID = 'slack-client-id-test';
const TOKEN_KEYS = `k1:${Buffer.alloc(32, 4).toString('base64')}`;
// Built at run time: GitHub push protection blocks a literal bot-token fixture.
const BOT_TOKEN = ['xoxb', 'stub', 'slack', '1'].join('-');
/** Free-plan devices of one account, 'u-slack'. */
const machineToken = (n: number) => 'odd_' + n.toString(16).padStart(64, '3');
const envId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const TARGET = 1;
const OBSERVER = 2;

const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    if (/^odd_3+[0-9a-f]$/.test(token)) {
      return { ok: true, userId: 'u-slack', githubId: 31, deviceId: 'd-s' + token.slice(-1), entitlement: { plan: 'free', maxDevices: 3 } };
    }
    return { ok: false, error: 'invalid_token' };
  }
  async deviceStatus() {
    return { active: true };
  }
  // PAN-6957: any odci_ code is this account's owner check.
  async redeemConnectCode(input) {
    return /^odci_[0-9a-f]{64}$/.test(input.code) ? { ok: true, userId: 'u-slack', githubLogin: 'ada' } : { ok: false, error: 'invalid_grant' };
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
const KEYS = { [TARGET]: keyPair(0x41), [OBSERVER]: keyPair(0x42) } as const;

interface SlackPost {
  method: string;
  body: Record<string, unknown>;
}

/** What the Slack stub saw. */
const slack = {
  posts: [] as SlackPost[],
  methods: [] as string[],
  wake: [] as Array<() => void>,
};
const unexpectedOutbound: string[] = [];
const logs: string[] = [];

function notifySlack(): void {
  const waiting = slack.wake;
  slack.wake = [];
  for (const resolve of waiting) resolve();
}

/** Waits, on stub events only, until the `n`-th post matching `match` exists. */
async function slackPost(match: (post: SlackPost) => boolean, n = 1): Promise<SlackPost> {
  for (;;) {
    const found = slack.posts.filter(match);
    if (found.length >= n) return found[n - 1]!;
    await new Promise<void>((resolve) => slack.wake.push(resolve));
  }
}

/** slack.com/api: OAuth, users.info, chat.*, auth.test and apps.uninstall. */
async function slackApi(request: Request): Promise<Response> {
  const method = new URL(request.url).pathname.replace(/^\/api\//, '');
  const text = await request.text();
  slack.methods.push(method);
  const auth = request.headers.get('authorization');
  if (method === 'oauth.v2.access') {
    const form = new URLSearchParams(text);
    if (form.get('code') !== 'slack-code' || form.get('client_id') !== CLIENT_ID) return Response.json({ ok: false, error: 'invalid_code' });
    return Response.json({
      ok: true, access_token: BOT_TOKEN, token_type: 'bot', bot_user_id: 'UBOT',
      team: { id: 'T1', name: 'Acme' }, is_enterprise_install: false, authed_user: { id: 'U1' },
    });
  }
  if (auth !== `Bearer ${BOT_TOKEN}`) return Response.json({ ok: false, error: 'invalid_auth' });
  if (method === 'users.info') return Response.json({ ok: true, user: { name: 'ada', profile: { display_name: 'Ada' } } });
  if (method === 'chat.postMessage' || method === 'chat.postEphemeral') {
    slack.posts.push({ method, body: JSON.parse(text) as Record<string, unknown> });
    notifySlack();
    return Response.json({ ok: true });
  }
  if (method === 'auth.test' || method === 'apps.uninstall') return Response.json({ ok: true });
  unexpectedOutbound.push(`${request.method} ${request.url}`);
  return new Response('unexpected', { status: 599 });
}

let tmp = '';
let mf: Miniflare;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'overdeck-connect-slack-mf-'));
  const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
  await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', tmp], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(tmp, 'index.js'), 'utf8');
  mf = new Miniflare({
    // On disk, so scenario (g) can scan every byte both Durable Objects stored.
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
            // Worker secrets in production: both providers, so Linear keeps working beside Slack.
            LINEAR_CLIENT_ID: { type: 'text', value: 'linear-client-id-test' },
            LINEAR_CLIENT_SECRET: { type: 'text', value: 'linear-client-secret-test' },
            LINEAR_WEBHOOK_SECRET: { type: 'text', value: 'linear-webhook-secret-test' },
            SLACK_CLIENT_ID: { type: 'text', value: CLIENT_ID },
            SLACK_CLIENT_SECRET: { type: 'text', value: 'slack-client-secret-test' },
            SLACK_SIGNING_SECRET: { type: 'text', value: SIGNING_SECRET },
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
              if (new URL(request.url).host === 'slack.com') return slackApi(request);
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

/** POSTs `body` with Slack's v0 signature at the current time. */
function signedPost(path: string, body: string, contentType = 'application/json'): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v0=${createHmac('sha256', SIGNING_SECRET).update(`v0:${timestamp}:${body}`).digest('hex')}`;
  return req(path, {
    method: 'POST',
    headers: { 'Content-Type': contentType, 'X-Slack-Request-Timestamp': timestamp, 'X-Slack-Signature': signature },
    body,
  });
}

let eventSeq = 0;
function message(event: Record<string, unknown>): string {
  eventSeq += 1;
  return JSON.stringify({
    type: 'event_callback',
    team_id: 'T1',
    api_app_id: 'A1',
    event_id: `Ev${eventSeq}`,
    event_time: Math.floor(Date.now() / 1000),
    event: { channel: 'C1', user: 'U1', ...event },
  });
}

/** Opens an integration-event frame with the machine key. */
function envelopeOf(frame: Frame, keys: MachineKeyPair): Record<string, unknown> {
  const opened = openSealed(Buffer.from(String(frame['sealed']), 'base64'), keys);
  if (opened === null) throw new Error('the integration-event did not open with the machine key');
  return JSON.parse(opened.toString('utf8')) as Record<string, unknown>;
}

function decoded(frame: Frame): ReturnType<typeof decodeDelegation> {
  return decodeDelegation(envelopeOf(frame, KEYS[TARGET]), { provider: 'slack', installationId: 'T1' });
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

const MENTION_TS = '1765800000.000100';
const MENTION_TEXT = '<@UBOT> fix PAN-123';
const HELD_TEXT = '<@UBOT> rotate the signing keys';
const REPLY_TEXT = 'use the second approach';
const REFUSED_TEXT = '<@UBOT> delete everything';
const postedBodies: string[] = [];
let target: Peer;
let observer: Peer;

describe('Slack integration intake on real workerd (PAN-6141 WI-11)', () => {
  it('(a) installs through the two redirects, tells the machine integration-changed and lists provider slack', async () => {
    target = await register(TARGET);
    observer = await register(OBSERVER);
    target.send({ type: 'integration-install-start', requestId: 'install-1', provider: 'slack' });
    const answer = await target.waitFor(isType('integration-install-url'));
    const installUrl = new URL(String(answer['url']));
    expect(`${installUrl.origin}${installUrl.pathname}`).toBe(`${BASE}/i/slack/install`);
    const state = installUrl.searchParams.get('state') ?? '';

    // PAN-6957: /install sends the browser to the account owner check; /owner brings it back to Slack.
    const check = await req(`/i/slack/install?state=${state}`);
    expect(check.status).toBe(302);
    expect(new URL(check.headers.get('Location') ?? '').origin).toBe('https://account.test');
    const cookie = (check.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';
    const first = await req(`/i/slack/owner?code=odci_${'7c'.repeat(32)}&state=${state}`, { headers: { Cookie: cookie } });
    expect(first.status).toBe(302);
    const authorize = new URL(first.headers.get('Location') ?? '');
    expect(`${authorize.origin}${authorize.pathname}`).toBe('https://slack.com/oauth/v2/authorize');
    expect(authorize.searchParams.get('redirect_uri')).toBe(`${BASE}/i/slack/callback`);

    const from = target.frames.length;
    const second = await req(`/i/slack/callback?code=slack-code&state=${state}`, { headers: { Cookie: cookie } });
    expect(second.status).toBe(200);
    expect(await second.text()).toContain('Overdeck is installed in Acme.');
    await target.waitFor(isType('integration-changed'), from);

    target.send({ type: 'integration-list', requestId: 'list-1' });
    const list = await target.waitFor((f) => f['type'] === 'integration-installs' && f['requestId'] === 'list-1');
    expect(list['installs']).toEqual([
      expect.objectContaining({ provider: 'slack', workspaceId: 'T1', workspaceName: 'Acme', environmentId: envId(TARGET), status: 'active', installer: { id: 'U1', name: 'Ada' } }),
    ]);
  }, SLOW);

  it('(f) hands the target machine the bot token sealed, with a one-hour lease, and refuses another machine', async () => {
    const before = Date.now();
    target.send({ type: 'integration-token', requestId: 'token-1', provider: 'slack', workspaceId: 'T1', forceRefresh: true });
    const result = await target.waitFor((f) => f['requestId'] === 'token-1');
    expect(result['type']).toBe('integration-token-result');
    const opened = JSON.parse(openSealed(Buffer.from(String(result['sealed']), 'base64'), KEYS[TARGET])?.toString('utf8') ?? 'null') as Record<string, unknown>;
    expect(opened).toMatchObject({ accessToken: BOT_TOKEN, appUserId: 'UBOT' });
    expect(Number(opened['expiresAt'])).toBeGreaterThanOrEqual(before + 3_600_000 - 5_000);
    expect(slack.methods).toContain('auth.test');

    observer.send({ type: 'integration-token', requestId: 'token-2', provider: 'slack', workspaceId: 'T1', forceRefresh: false });
    expect(await observer.waitFor((f) => f['requestId'] === 'token-2')).toMatchObject({ type: 'error', code: 'not_target_machine' });
  }, SLOW);

  it('(b) delivers a signed mention that decodes as a start, posts "Starting on Studio." and drops its message.channels twin', async () => {
    const body = message({ type: 'app_mention', ts: MENTION_TS, text: MENTION_TEXT });
    postedBodies.push(body);
    const from = target.frames.length;
    expect((await signedPost('/i/slack/events', body)).status).toBe(200);
    const frame = await target.waitFor(isType('integration-event'), from);
    expect(frame).toMatchObject({ provider: 'slack', workspaceId: 'T1' });
    expect(envelopeOf(frame, KEYS[TARGET])).toMatchObject({ v: 2, provider: 'slack', installationId: 'T1', actorId: 'U1', body });
    const start = decoded(frame);
    expect(start.ok && start.command).toMatchObject({
      action: 'start',
      text: MENTION_TEXT,
      sessionId: 'C1-1765800000_000100',
      replyTo: { kind: 'slack-thread', channel: 'C1', threadTs: MENTION_TS },
    });
    const starting = await slackPost((p) => p.body['text'] === 'Starting on Studio.');
    expect(starting).toEqual({
      method: 'chat.postMessage',
      body: { channel: 'C1', thread_ts: MENTION_TS, text: 'Starting on Studio.', unfurl_links: false, unfurl_media: false },
    });
    target.send({ type: 'integration-ack', eventId: frame['eventId'] });

    // The message.channels twin of the same message, with another event_id, forwards nothing.
    const twin = message({ type: 'message', channel_type: 'channel', ts: MENTION_TS, text: MENTION_TEXT });
    postedBodies.push(twin);
    expect((await signedPost('/i/slack/events', twin)).status).toBe(200);
    // A later reply in the now-bound thread is the marker: it is the only frame after the mention.
    const reply = message({ type: 'message', channel_type: 'channel', ts: '1765800001.000200', thread_ts: MENTION_TS, text: REPLY_TEXT });
    postedBodies.push(reply);
    expect((await signedPost('/i/slack/events', reply)).status).toBe(200);
    const marker = await target.waitFor((f) => f['type'] === 'integration-event' && f['eventId'] !== frame['eventId'], from);
    const steer = decoded(marker);
    expect(steer.ok && steer.command).toMatchObject({ action: 'steer', text: REPLY_TEXT, sessionId: 'C1-1765800000_000100' });
    expect(target.frames.slice(from).filter(isType('integration-event'))).toHaveLength(2);
    target.send({ type: 'integration-ack', eventId: marker['eventId'] });
  }, SLOW);

  it('(c) holds a mention for the offline machine, says "Queued:", and delivers it after the reconnect', async () => {
    const seenOffline = observer.frames.length;
    target.close();
    await observer.waitFor(
      (f) => f['type'] === 'directory' && (f['machines'] as Array<Record<string, unknown>>).some((m) => m['environmentId'] === envId(TARGET) && m['online'] === false),
      seenOffline,
    );
    const body = message({ type: 'app_mention', ts: '1765800100.000100', text: HELD_TEXT });
    postedBodies.push(body);
    expect((await signedPost('/i/slack/events', body)).status).toBe(200);
    const queued = await slackPost((p) => String(p.body['text']).startsWith('Queued:'));
    expect(queued.body).toMatchObject({ channel: 'C1', thread_ts: '1765800100.000100', text: 'Queued: Studio is offline. Work starts when it reconnects, within 24 hours.' });

    target = await register(TARGET);
    const frame = await target.waitFor(isType('integration-event'));
    expect(envelopeOf(frame, KEYS[TARGET])['body']).toBe(body);
    // The events from (b) were acked, so only the held one arrives.
    expect(target.frames.filter(isType('integration-event'))).toHaveLength(1);
    target.send({ type: 'integration-ack', eventId: frame['eventId'] });
  }, SLOW);

  it('(d) delivers a button click as an answer command', async () => {
    const payload = JSON.stringify({
      type: 'block_actions',
      team: { id: 'T1', domain: 'acme' },
      user: { id: 'U1' },
      channel: { id: 'C1' },
      container: { type: 'message', message_ts: '1765800002.000100' },
      message: { ts: '1765800002.000100', thread_ts: MENTION_TS },
      actions: [{ type: 'button', action_id: 'allow', value: 'tok_allow_1', action_ts: '1765800003.000400' }],
    });
    const from = target.frames.length;
    const res = await signedPost('/i/slack/interactivity', new URLSearchParams({ payload }).toString(), 'application/x-www-form-urlencoded');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    const frame = await target.waitFor(isType('integration-event'), from);
    const answer = decoded(frame);
    expect(answer.ok && answer.command).toMatchObject({ action: 'answer', text: 'tok_allow_1', sessionId: 'C1-1765800000_000100' });
    target.send({ type: 'integration-ack', eventId: frame['eventId'] });
  }, SLOW);

  it('(e) refuses an unlisted person with one ephemeral post and forwards nothing', async () => {
    const from = target.frames.length;
    const refused = message({ type: 'app_mention', user: 'U9', ts: '1765800200.000100', text: REFUSED_TEXT });
    postedBodies.push(refused);
    expect((await signedPost('/i/slack/events', refused)).status).toBe(200);
    const ephemeral = await slackPost((p) => p.method === 'chat.postEphemeral');
    expect(ephemeral.body).toMatchObject({ channel: 'C1', user: 'U9', text: expect.stringContaining('<@U1>') });
    expect(ephemeral.body).not.toHaveProperty('thread_ts');

    // An allowed mention after it is the marker: the only frame the machine gets.
    const allowed = message({ type: 'app_mention', ts: '1765800201.000100', text: MENTION_TEXT });
    postedBodies.push(allowed);
    expect((await signedPost('/i/slack/events', allowed)).status).toBe(200);
    const marker = await target.waitFor(isType('integration-event'), from);
    expect(envelopeOf(marker, KEYS[TARGET])['body']).toBe(allowed);
    expect(target.frames.slice(from).filter(isType('integration-event'))).toHaveLength(1);
    expect(slack.posts.filter((p) => p.method === 'chat.postEphemeral')).toHaveLength(1);
    target.send({ type: 'integration-ack', eventId: marker['eventId'] });
    await slackPost((p) => p.body['text'] === 'Starting on Studio.', 2);
  }, SLOW);

  it('(g) stores no bot token and no message text in the clear, and made no unexpected request', async () => {
    const files = await filesUnder(join(tmp, 'state'));
    expect(files.length).toBeGreaterThan(0);
    const needles = [BOT_TOKEN, ...postedBodies, MENTION_TEXT, HELD_TEXT, REPLY_TEXT, REFUSED_TEXT, 'tok_allow_1'];
    for (const file of files) {
      const bytes = await readFile(file);
      for (const needle of needles) expect(bytes.includes(Buffer.from(needle)), `${needle} in ${file}`).toBe(false);
    }
    for (const line of logs) {
      for (const needle of [...needles, SIGNING_SECRET]) expect(line).not.toContain(needle);
    }
    expect(unexpectedOutbound).toEqual([]);
  }, SLOW);

  it('(h) app_uninstalled deletes the install, tells the machine integration-changed and empties the list', async () => {
    const from = target.frames.length;
    const body = JSON.stringify({ type: 'event_callback', team_id: 'T1', event_time: Math.ceil(Date.now() / 1000), event: { type: 'app_uninstalled' } });
    expect((await signedPost('/i/slack/events', body)).status).toBe(200);
    await target.waitFor(isType('integration-changed'), from);
    target.send({ type: 'integration-list', requestId: 'list-2' });
    const list = await target.waitFor((f) => f['type'] === 'integration-installs' && f['requestId'] === 'list-2');
    expect(list['installs']).toEqual([]);
  }, SLOW);
});
