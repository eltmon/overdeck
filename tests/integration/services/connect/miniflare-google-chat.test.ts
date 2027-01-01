/**
 * The Google Chat intake on real workerd (PAN-7672 WI-6), and the posts of a machine (PAN-7717 WI-4).
 *
 * Bundles the Worker with wrangler's `--dry-run` deploy, as miniflare-slack.test.ts does, and runs it in
 * Miniflare with both Durable Object classes, the Google Chat values and an outbound stub for Google. The
 * scenarios run in order and share one connection. Every wait is on a socket frame, never on the clock.
 *
 * The event bodies follow Google's documentation of the Workspace add-on event object. Real,
 * recorded requests are in tests/fixtures/google-chat (PAN-7721).
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decodeDelegation } from '../../../../packages/contracts/src/factory-bridge.ts';
import { googleChatForwardBody } from '../../../../packages/contracts/src/google-chat.ts';
import { base64UrlBytes, signingInput } from '../../../../services/connect/src/push/jwt.ts';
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
const EVENTS = `${BASE}/i/google-chat/events`;
const SLOW = 60_000;
const SENDER_EMAIL = 'service-123@gcp-sa-gsuiteaddons.iam.gserviceaccount.com';
const CLIENT_SECRET = 'google-client-secret-test';
// Built at run time, so that no token-shaped text is in the repository.
const CODE = ['google', 'code', 'stub'].join('-');
const ACCESS_TOKEN = ['google', 'access', 'stub'].join('-');
/** The tokens Google can put into an event body (D-6). */
const EVENT_TOKEN = ['google', 'event', 'stub'].join('-');
/** What the Worker posts with (PAN-7717); the key is made at run time too. */
const CHAT_TOKEN = ['google', 'chat', 'stub'].join('-');
const POSTED = 'the login page is fixed';
let chatKey = '';
const FILES = 'https://files.test';
/** The cards that stand in the space: each is a file with its link (PAN-8329). */
const cards: unknown[] = [];
/** The keys of these links, which must stand nowhere else. */
const fileKeys: string[] = [];
const ADA = '1001';
const STRANGER = '1009';
/** Free-plan devices of one account, 'u-google'. */
const machineToken = (n: number) => 'odd_' + n.toString(16).padStart(64, '4');
const envId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const TARGET = 1;
const OBSERVER = 2;

const ACCOUNT_STUB = `
import { WorkerEntrypoint } from 'cloudflare:workers';
export class AccountRpc extends WorkerEntrypoint {
  async verifyDevice(token) {
    if (/^odd_4+[0-9a-f]$/.test(token)) {
      return { ok: true, userId: 'u-google', githubId: 41, deviceId: 'd-g' + token.slice(-1), entitlement: { plan: 'free', maxDevices: 3 } };
    }
    return { ok: false, error: 'invalid_token' };
  }
  async deviceStatus() {
    return { active: true };
  }
  // PAN-6957: any odci_ code is this account's owner check.
  async redeemConnectCode(input) {
    return /^odci_[0-9a-f]{64}$/.test(input.code) ? { ok: true, userId: 'u-google', githubLogin: 'ada' } : { ok: false, error: 'invalid_grant' };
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

let signer: CryptoKeyPair;
let certs: { keys: unknown[] };
const googleCalls: string[] = [];
/** The messages Google Chat holds, by `requestId`: a repeated one returns the message that is there. */
const posted = new Map<string, { messageId: string | null; text: string; thread: { name: string } }>();
const unexpectedOutbound: string[] = [];
const logs: string[] = [];

/** Google's key set, token endpoint, People API and the messages of one space. The consent page is only a redirect. */
async function google(request: Request): Promise<Response> {
  const url = request.url.split('?')[0]!;
  googleCalls.push(url);
  if (url === 'https://www.googleapis.com/oauth2/v3/certs') return Response.json(certs, { headers: { 'Cache-Control': 'public, max-age=3600' } });
  if (url === 'https://oauth2.googleapis.com/token') {
    const form = new URLSearchParams(await request.text());
    if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') return Response.json({ access_token: CHAT_TOKEN, token_type: 'Bearer', expires_in: 3599 });
    const good = form.get('code') === CODE && form.get('client_secret') === CLIENT_SECRET && form.get('redirect_uri') === `${BASE}/i/google-chat/callback`;
    return good ? Response.json({ access_token: ACCESS_TOKEN, token_type: 'Bearer', expires_in: 3599 }) : Response.json({ error: 'invalid_grant' }, { status: 400 });
  }
  if (url === 'https://people.googleapis.com/v1/people/me' && request.headers.get('authorization') === `Bearer ${ACCESS_TOKEN}`) {
    return Response.json({ resourceName: `people/${ADA}`, names: [{ displayName: 'Ada' }] });
  }
  if (url === 'https://chat.googleapis.com/v1/spaces/AAAA/messages' && request.method === 'POST' && request.headers.get('authorization') === `Bearer ${CHAT_TOKEN}`) {
    const query = new URL(request.url).searchParams;
    const requestId = query.get('requestId') ?? '';
    const { text, thread, cardsV2 } = (await request.json()) as { text: string; thread: { name: string }; cardsV2?: unknown };
    if (cardsV2 !== undefined) {
      cards.push(cardsV2);
      return Response.json({ name: 'spaces/AAAA/messages/x.y', thread: { name: 'spaces/AAAA/threads/new' } });
    }
    const message = posted.get(requestId) ?? { messageId: query.get('messageId'), text, thread };
    posted.set(requestId, message);
    return Response.json({ name: 'spaces/AAAA/messages/x.y', thread: message.thread });
  }
  unexpectedOutbound.push(`${request.method} ${request.url}`);
  return new Response('unexpected outbound request', { status: 599 });
}

let tmp = '';
let mf: Miniflare;

beforeAll(async () => {
  signer = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  certs = { keys: [{ ...(await crypto.subtle.exportKey('jwk', signer.publicKey)), kid: 'k1', use: 'sig' }] };
  const chat = (await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify'],
  )) as CryptoKeyPair;
  chatKey = Buffer.from((await crypto.subtle.exportKey('pkcs8', chat.privateKey)) as ArrayBuffer).toString('base64');
  tmp = await mkdtemp(join(tmpdir(), 'overdeck-connect-google-chat-mf-'));
  const wrangler = join(SERVICE_DIR, 'node_modules/wrangler/bin/wrangler.js');
  await execFileAsync(wrangler, ['deploy', '--dry-run', '--outdir', tmp], {
    cwd: SERVICE_DIR,
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
    maxBuffer: 16 * 1024 * 1024,
  });
  const bundle = await readFile(join(tmp, 'index.js'), 'utf8');
  mf = new Miniflare({
    // On disk, so the last scenario can scan every byte the Durable Objects stored.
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
            FILES_BASE_URL: { type: 'text', value: FILES },
            // Google Chat keeps no token (D-4); the tickets of a file are sealed with these.
            INTEGRATION_TOKEN_KEYS: { type: 'text', value: `k1:${Buffer.alloc(32, 7).toString('base64')}` },
            GOOGLE_CHAT_PROJECT_NUMBER: { type: 'text', value: '123' },
            GOOGLE_CHAT_CLIENT_ID: { type: 'text', value: 'google-client-id-test' },
            GOOGLE_CHAT_CLIENT_SECRET: { type: 'text', value: CLIENT_SECRET },
            GOOGLE_CHAT_SERVICE_ACCOUNT_JSON: { type: 'text', value: JSON.stringify({ client_email: 'chat@test.iam.gserviceaccount.com', private_key: chatKey }) },
          },
          exports: {
            AccountDirectory: { type: 'durable-object', storage: 'sqlite' },
            IntegrationInstall: { type: 'durable-object', storage: 'sqlite' },
          },
        },
        dev: { outboundService: { type: 'fetcher', handler: google } },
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

/** Every socket of the run, so that the last scenario can scan each frame. */
const peers: Peer[] = [];

/** Registers machine `n` on a fresh socket and waits for its welcome. */
async function register(n: 1 | 2): Promise<Peer> {
  const res = (await req('/v1/directory', { headers: { Upgrade: 'websocket', Authorization: `Bearer ${machineToken(n)}` } })) as Response & {
    webSocket: WebSocket | null;
  };
  expect(res.status).toBe(101);
  const peer = new Peer(res.webSocket as WebSocket);
  peers.push(peer);
  peer.send({
    type: 'hello', protocol: 1, environmentId: envId(n), label: n === TARGET ? 'Studio' : 'Observer',
    publicKeyHex: KEYS[n].publicKey.toString('hex'), serverVersion: '0.93.0', linkProtocol: 1, endpoints: [],
  });
  await peer.waitFor(isType('welcome'));
  return peer;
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

const bearers: string[] = [];
/** POSTs one event as Google does and returns the text it would show; null when it shows nothing. */
async function chat(event: Record<string, unknown>): Promise<string | null> {
  const seconds = Math.floor(Date.now() / 1000);
  const input = signingInput({ alg: 'RS256', typ: 'JWT', kid: 'k1' }, {
    iss: 'https://accounts.google.com', aud: EVENTS, email: SENDER_EMAIL, email_verified: true, iat: seconds, exp: seconds + 3600,
  });
  const token = `${input}.${base64UrlBytes(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signer.privateKey, new TextEncoder().encode(input))))}`;
  bearers.push(token);
  const res = await req('/i/google-chat/events', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(event) });
  expect(res.status).toBe(200);
  const answer = (await res.json()) as { hostAppDataAction?: { chatDataAction: { createMessageAction: { message: { text: string } } } } };
  if (answer.hostAppDataAction === undefined) expect(answer).toEqual({});
  return answer.hostAppDataAction?.chatDataAction.createMessageAction.message.text ?? null;
}

/** A mention in the space AAAA, with the tokens Google can add to an event. */
function mention(person: string, id: string, text: string): Record<string, unknown> {
  const user = { name: `users/${person}`, displayName: 'Somebody', type: 'HUMAN' };
  return {
    commonEventObject: { hostApp: 'CHAT', platform: 'WEB' },
    authorizationEventObject: { userOAuthToken: EVENT_TOKEN, systemIdToken: EVENT_TOKEN, userIdToken: EVENT_TOKEN },
    chat: {
      user,
      eventTime: '2026-12-27T12:00:00Z',
      messagePayload: {
        space: { name: 'spaces/AAAA', displayName: 'Team', spaceType: 'SPACE' },
        message: { name: `spaces/AAAA/messages/${id}`, sender: user, text: `@Overdeck ${text}`, argumentText: text, thread: { name: 'spaces/AAAA/threads/t1' } },
      },
    },
  };
}

const LIVE = mention(ADA, 'm1.m1', 'fix the login page');
const HELD = mention(ADA, 'm2.m2', 'rotate the signing keys');
const REFUSED = mention(STRANGER, 'm3.m3', 'delete everything');
const boxes: string[] = [];
let target: Peer;
let observer: Peer;

/** Opens a frame as the target machine, keeps its text for the scan, and acknowledges it. */
function openBox(frame: Frame): Record<string, unknown> {
  const envelope = envelopeOf(frame, KEYS[TARGET]);
  boxes.push(JSON.stringify(envelope));
  target.send({ type: 'integration-ack', eventId: frame['eventId'] });
  return envelope;
}

async function installs(requestId: string): Promise<unknown> {
  target.send({ type: 'integration-list', requestId });
  return (await target.waitFor((f) => f['type'] === 'integration-installs' && f['requestId'] === requestId))['installs'];
}

describe('Google Chat intake on real workerd (PAN-7672 WI-6)', () => {
  it('(a) signs a person in through the owner check and Google, and lists the connection', async () => {
    target = await register(TARGET);
    observer = await register(OBSERVER);
    target.send({ type: 'integration-install-start', requestId: 'install-1', provider: 'google-chat' });
    const installUrl = new URL(String((await target.waitFor(isType('integration-install-url')))['url']));
    expect(`${installUrl.origin}${installUrl.pathname}`).toBe(`${BASE}/i/google-chat/install`);
    const state = installUrl.searchParams.get('state') ?? '';

    const check = await req(`/i/google-chat/install?state=${state}`);
    expect(new URL(check.headers.get('Location') ?? '').origin).toBe('https://account.test');
    const cookie = (check.headers.get('Set-Cookie') ?? '').split(';')[0] ?? '';
    const owner = await req(`/i/google-chat/owner?code=odci_${'7c'.repeat(32)}&state=${state}`, { headers: { Cookie: cookie } });
    expect(new URL(owner.headers.get('Location') ?? '').origin).toBe('https://accounts.google.com');

    const from = target.frames.length;
    const done = await req(`/i/google-chat/callback?code=${CODE}&state=${state}`, { headers: { Cookie: cookie } });
    expect(done.status).toBe(200);
    expect(await done.text()).toContain('Connected as Ada.');
    await target.waitFor(isType('integration-changed'), from);
    expect(await installs('list-1')).toEqual([
      expect.objectContaining({ provider: 'google-chat', workspaceId: ADA, workspaceName: 'Ada', environmentId: envId(TARGET), status: 'active', installer: { id: ADA, name: 'Ada' } }),
    ]);
    target.send({ type: 'integration-token', requestId: 'token-1', provider: 'google-chat', workspaceId: ADA, forceRefresh: false });
    expect(await target.waitFor((f) => f['requestId'] === 'token-1')).toMatchObject({ type: 'error', code: 'bad_frame' });
  }, SLOW);

  it('(b) delivers a mention as one box that decodes to a start, and drops its repeat', async () => {
    const from = target.frames.length;
    expect(await chat(LIVE)).toBeNull();
    const frame = await target.waitFor(isType('integration-event'), from);
    expect(frame).toMatchObject({ provider: 'google-chat', workspaceId: ADA });
    const envelope = openBox(frame);
    expect(envelope).toMatchObject({ v: 2, provider: 'google-chat', installationId: ADA, actorId: ADA, body: googleChatForwardBody(LIVE) });
    expect(decodeDelegation(envelope, { provider: 'google-chat', installationId: ADA })).toMatchObject({
      ok: true, command: { action: 'start', text: 'fix the login page', replyTo: { kind: 'google-chat-thread' } },
    });

    expect(await chat(LIVE)).toBeNull();
    expect(await installs('list-2')).toHaveLength(1);
    expect(target.frames.slice(from).filter(isType('integration-event'))).toHaveLength(1);
  }, SLOW);

  it('(c) refuses a stranger by name and sends the machine nothing', async () => {
    const from = target.frames.length;
    expect(await chat(REFUSED)).toBe('Only people Ada has allowed can use Overdeck here. They can add you in Overdeck Settings.');
    expect(await installs('list-3')).toHaveLength(1);
    expect(target.frames.slice(from).filter(isType('integration-event'))).toEqual([]);
  }, SLOW);

  it('(d) holds a message for the offline machine and delivers it after the reconnect', async () => {
    const from = observer.frames.length;
    target.close();
    await observer.waitFor(
      (f) => f['type'] === 'directory' && (f['machines'] as Array<Record<string, unknown>>).some((m) => m['environmentId'] === envId(TARGET) && m['online'] === false),
      from,
    );
    expect(await chat(HELD)).toBe('Queued: Studio is offline. Overdeck delivers this when it reconnects, within 24 hours.');
    target = await register(TARGET);
    const envelope = openBox(await target.waitFor(isType('integration-event')));
    expect(decodeDelegation(envelope, { provider: 'google-chat', installationId: ADA })).toMatchObject({ ok: true, command: { action: 'start', text: 'rotate the signing keys' } });
    expect(target.frames.filter(isType('integration-event'))).toHaveLength(1);
  }, SLOW);

  it('(e) posts for the target machine once per postId, and only in a space of the connection (PAN-7717)', async () => {
    const chatCall = async (peer: Peer, requestId: string, space = 'AAAA'): Promise<Frame> => {
      const call = { op: 'post', postId: 'answer-1', space, thread: 't1', viewer: null, message: { kind: 'text', text: POSTED } };
      peer.send({ type: 'integration-chat', requestId, provider: 'google-chat', workspaceId: ADA, call });
      return peer.waitFor((f) => f['requestId'] === requestId);
    };
    const answered = { type: 'integration-chat-result', ok: true, answer: { op: 'post', thread: 't1' } };
    expect(await chatCall(target, 'chat-1')).toEqual({ ...answered, requestId: 'chat-1' });
    expect(await chatCall(target, 'chat-2')).toEqual({ ...answered, requestId: 'chat-2' });
    expect([...posted.entries()]).toEqual([[expect.stringMatching(/^[0-9a-f]{32}$/), { messageId: `client-${[...posted.keys()][0]}`, text: POSTED, thread: { name: 'spaces/AAAA/threads/t1' } }]]);
    expect(await chatCall(observer, 'chat-3')).toMatchObject({ type: 'error', code: 'not_target_machine' });
    expect(await chatCall(target, 'chat-4', 'BBBB')).toEqual({ type: 'integration-chat-result', requestId: 'chat-4', ok: false, error: 'unknown_space', retryAfterSeconds: null });
  }, SLOW);

  const openFile = (path: string): Promise<Response> => mf.dispatchFetch(`${FILES}${path}`) as unknown as Promise<Response>;
  let link = '';

  it('(e2) three upload pieces and a post give a card whose link returns the same bytes (PAN-8329)', async () => {
    const piece = 262_144;
    const bytes = Buffer.from('overdeck-check: made-up bytes. '.repeat(24_000)).subarray(0, piece * 2 + 1_000);
    const ask = (requestId: string, call: Record<string, unknown>): Promise<Frame> => {
      target.send({ type: 'integration-chat', requestId, provider: 'google-chat', workspaceId: ADA, call: { space: 'AAAA', ...call } });
      return target.waitFor((f) => f['requestId'] === requestId);
    };
    let ticket: string | null = null;
    for (let offset = 0; offset < bytes.length; offset += piece) {
      const data = bytes.subarray(offset, offset + piece).toString('base64');
      const uploaded = await ask(`file-${offset}`, { op: 'upload', name: 'overdeck-check.zip', size: bytes.length, offset, ticket, data });
      expect(uploaded).toMatchObject({ ok: true, answer: { op: 'upload', done: offset + piece >= bytes.length } });
      ticket = (uploaded['answer'] as { ticket: string }).ticket;
    }
    expect(cards).toEqual([]);
    expect(await ask('file-post', { op: 'post', postId: 'file-1', thread: null, viewer: null, message: { kind: 'file', ticket } })).toMatchObject({ ok: true, answer: { op: 'post' } });
    expect(cards).toHaveLength(1);
    const url = new URL(/"openLink":\{"url":"([^"]+)"/.exec(JSON.stringify(cards[0]))![1]!);
    expect(url.origin).toBe(FILES);
    link = url.pathname;
    fileKeys.push(link.split('/').at(-1)!);

    const page = await openFile(link);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('overdeck-check.zip');
    const file = await openFile(`${link}/file`);
    expect([file.status, file.headers.get('content-length'), file.headers.get('content-type')]).toEqual([200, String(bytes.length), 'application/octet-stream']);
    expect(file.headers.get('content-disposition')).toContain('attachment; filename="overdeck-check.zip"');
    expect(Buffer.from(await file.arrayBuffer()).equals(bytes)).toBe(true);

    // No other host has it, and Cloudflare itself refuses an id that it did not make.
    expect((await req(link)).status).toBe(404);
    for (const path of [`/f/${'a'.repeat(64)}/${fileKeys[0]}`, link.replace(fileKeys[0]!, 'A'.repeat(43)), '/f/a/b']) {
      const ended = await openFile(path);
      expect([ended.status, (await ended.text()).includes('This link has ended')], path).toEqual([404, true]);
    }
    expect((await openFile('/healthz')).status).toBe(404);
  }, SLOW);

  it('(f) removes the connection and its routes', async () => {
    const from = target.frames.length;
    target.send({ type: 'integration-uninstall', requestId: 'remove-1', provider: 'google-chat', workspaceId: ADA });
    await target.waitFor(isType('integration-changed'), from);
    expect(await installs('list-4')).toEqual([]);
    // The file went with the connection.
    for (const path of [link, `${link}/file`]) expect((await openFile(path)).status).toBe(404);
    expect(await chat(mention(ADA, 'm4.m4', 'still there?'))).toBe('Overdeck is not connected here yet. Connect Google Chat in Overdeck Settings, then try again.');
  }, SLOW);

  it('(g) left no token or key of Google in a frame, in storage or in a log line, and no message text outside a box', async () => {
    const tokens = [CODE, ACCESS_TOKEN, EVENT_TOKEN, CLIENT_SECRET, CHAT_TOKEN, chatKey, ...bearers, ...fileKeys];
    const texts = ['fix the login page', 'rotate the signing keys', 'delete everything', 'overdeck-check', POSTED];
    expect(boxes).toHaveLength(2);
    for (const box of boxes) for (const token of tokens) expect(box).not.toContain(token);
    const frames = JSON.stringify(peers.map((peer) => peer.frames));
    for (const token of tokens) expect(frames).not.toContain(token);
    const stored = await filesUnder(join(tmp, 'state'));
    expect(stored.length).toBeGreaterThan(0);
    for (const file of stored) {
      const bytes = await readFile(file);
      for (const needle of [...tokens, ...texts]) expect(bytes.includes(Buffer.from(needle)), `${needle} in ${file}`).toBe(false);
    }
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) for (const needle of [...tokens, ...texts]) expect(line).not.toContain(needle);
    expect(unexpectedOutbound).toEqual([]);
    // Two calls for the one sign-in, one key set for every event, one token for every post. An upload asks Google nothing.
    expect(googleCalls).toEqual([
      'https://oauth2.googleapis.com/token', 'https://people.googleapis.com/v1/people/me', 'https://www.googleapis.com/oauth2/v3/certs',
      'https://oauth2.googleapis.com/token', 'https://chat.googleapis.com/v1/spaces/AAAA/messages', 'https://chat.googleapis.com/v1/spaces/AAAA/messages',
      'https://chat.googleapis.com/v1/spaces/AAAA/messages',
    ]);
  }, SLOW);
});
