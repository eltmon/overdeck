/**
 * PAN-8196 WI-1: an app in Feishu and one in Lark with named bots behind them. The events and answers are the bodies of the open platform,
 * in its frames, read by the real client, on a real database, with the real approval gate. Both services and the agents are fakes; no
 * request leaves the machine.
 */
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ReactionPort } from '../../chat-reactions.js';
import type { LarkRegion } from '../localchat-lark-api.js';
import type { LarkFrame } from '../localchat-lark-socket.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8196-lark-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8196-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { listLiveManagedBotGrants } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { managedBotRouteDatabase } = await import('../../../../../lib/overdeck/managed-bot-route-records.js');
const { inManagedBotChatTransaction } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotMessenger, listManagedBotMessengerPlaces } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { messengerToken } = await import('../../../../../lib/overdeck/managed-bot-messenger-secrets.js');
const { makeManagedBotMessengersRouteLayer, makeManagedBotRoutesRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { setupManagedBotRoutes } = await import('../routes-setup.js');
const { messengerConnections } = await import('../routes-setup-deps.js');
const { threadManagedBotRoutes } = await import('../routes-thread.js');
const { routeRoomOf } = await import('../routes-rooms.js');
const { setupManagedBotMessengers } = await import('../messengers-setup.js');
const { MESSENGER_TEXT } = await import('../messengers-adapter.js');
const { larkManagedBotLocalchat } = await import('../localchat-lark.js');
const { createLarkApi } = await import('../localchat-lark-api.js');
const { larkConnection, readLarkFrame, writeLarkFrame } = await import('../localchat-lark-socket.js');
const { larkMarkdown, safeLarkText } = await import('../localchat-lark-text.js');
const { forgetMessengerAccount, MessengerThreadStore } = await import('../messengers-door.js');
const { makeApprovalGate } = await import('../../approval-gate.js');
const { ChatFiles } = await import('../../chat-files.js');
const { ChatStatusLines } = await import('../../chat-status-line.js');
const { redactSensitiveText } = await import('../../../../../lib/secret-redaction.js');

const [HERE, THERE] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const [OPS, DOCS] = ['a', 'b'].map((letter) => `mb_${letter.repeat(32)}`) as [string, string];
const OWNER: DashboardCredential = { kind: 'root-session' };
const REGIONS: readonly LarkRegion[] = ['feishu', 'lark'];
const HOSTS = { 'open.feishu.cn': 'feishu', 'open.larksuite.com': 'lark' } as const;
const APP = { feishu: `cli_${'f'.repeat(16)}`, lark: `cli_${'a'.repeat(16)}` } as const;
/** Made here, because a scanner of repositories takes one in a file for a real one. */
const TOKEN = { feishu: `${APP.feishu}:${'s'.repeat(32)}`, lark: `${APP.lark}:${'t'.repeat(32)}` } as const;
const TENANT = { feishu: 'tenant_feishu', lark: 'tenant_lark' } as const;
/** The same in both services, which know nothing of each other. */
const [BOT, GROUP, DM] = ['ou_the_bot_itself', 'oc_group_0001', 'oc_direct_0001'];
const PEOPLE: Record<string, string> = { ou_ada_000001: 'Ada', ou_bob_000001: 'Bob', ou_eve_000001: 'Eve' };
const [ADA, BOB, EVE] = Object.keys(PEOPLE) as [string, string, string];
const idOf = (region: LarkRegion): string => `${region}:${APP[region]}`;

// ---- Feishu and Lark ----

interface Call { region: LarkRegion; method: string; path: string; body: Record<string, any> }
let calls: Call[];
/** The next answers of a path, before the ordinary one. */
let answers: { path: RegExp; answer: () => Response }[];
/** What each service says about the app now. */
let world: Record<LarkRegion, { tenant: string; bot: string; sockets: FakeSocket[]; unanswered: Map<string, object> }>;
/** Messages that somebody can reply to, by id. */
let said: Map<string, { text: string; writer: string }>;
let counter: number;
let now: number;

class FakeSocket extends EventEmitter {
  readonly codes: [string, number][] = [];
  pings = 0;
  isClosed = false;
  constructor(readonly region: LarkRegion, readonly url: string) {
    super();
    queueMicrotask(() => {
      this.emit('open');
      // What was not answered comes again.
      for (const [id, payload] of world[region].unanswered) this.bring(id, payload);
    });
  }
  frame(frame: LarkFrame): void { if (!this.isClosed) this.emit('message', writeLarkFrame(frame)); }
  bring(id: string, payload: object, parts = 1): void {
    const bytes = Buffer.from(JSON.stringify(payload));
    const size = Math.ceil(bytes.length / parts);
    for (let seq = 0; seq < parts; seq++) {
      this.frame({ seqId: 7n, logId: 2n ** 63n + 1n, service: 33, method: 1, headers: [['type', 'event'], ['message_id', id], ['sum', String(parts)], ['seq', String(seq)], ['trace_id', 'trace']], payload: bytes.subarray(seq * size, (seq + 1) * size) });
    }
  }
  send(bytes: Uint8Array): void {
    const frame = readLarkFrame(bytes);
    const headers = new Map(frame.headers);
    if (frame.method === 0) {
      this.pings += 1;
      return void queueMicrotask(() => this.frame({ ...frame, headers: [['type', 'pong']], payload: Buffer.from(JSON.stringify({ PingInterval: 120 })) }));
    }
    expect([frame.logId, frame.service, headers.has('biz_rt')]).toEqual([2n ** 63n + 1n, 33, true]);
    const { code } = JSON.parse(Buffer.from(frame.payload!).toString('utf8')) as { code: number };
    this.codes.push([headers.get('message_id')!, code]);
    if (code === 200) world[this.region].unanswered.delete(headers.get('message_id')!);
  }
  close(): void { this.isClosed = true; }
  drop(): void { if (!this.isClosed) { this.isClosed = true; this.emit('close'); } }
}
const socket = (region: LarkRegion): FakeSocket => world[region].sockets.at(-1)!;

const service: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const region = HOSTS[url.host as keyof typeof HOSTS];
  expect(region).toBeDefined();
  const path = url.pathname.replace('/open-apis', '');
  const form = init?.body instanceof FormData ? Object.fromEntries(init.body) : null;
  const body = form ?? (typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, any> : {});
  calls.push({ region, method: init?.method ?? 'GET', path: path + url.search, body });
  const special = answers.findIndex((entry) => entry.path.test(path));
  if (special >= 0) return answers.splice(special, 1)[0]!.answer();
  const [app, secret] = TOKEN[region].split(':');
  if (path === '/auth/v3/tenant_access_token/internal') return body['app_id'] === app && body['app_secret'] === secret ? Response.json({ code: 0, tenant_access_token: `t-${region}`, expire: 7200 }) : Response.json({ code: 10014, msg: 'app secret invalid' });
  if (path === '/callback/ws/endpoint') {
    expect(body).toEqual({ AppID: app, AppSecret: secret });
    return Response.json({ code: 0, data: { URL: `wss://${url.host}/ws?device_id=1&service_id=33&ticket=secret-ticket`, ClientConfig: { PingInterval: 120 } } });
  }
  if ((init?.headers as Record<string, string>)['Authorization'] !== `Bearer t-${region}`) return Response.json({ code: 99991663, msg: 'token invalid' }, { status: 400 });
  const ok = (data: object): Response => Response.json({ code: 0, msg: 'ok', data });
  if (path === '/bot/v3/info') return Response.json({ code: 0, bot: { open_id: world[region].bot, app_name: 'Helper', activate_status: 2 } });
  if (path === '/tenant/v2/tenant/query') return ok({ tenant: { name: `Lab ${region}`, tenant_key: world[region].tenant } });
  if (path === '/application/v6/scopes') return ok({ scopes: ['im:message', 'im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly', 'im:resource', 'im:chat:readonly'].map((scope_name) => ({ scope_name, grant_status: 1 })) });
  if (path === '/im/v1/chats') return ok({ items: [{ chat_id: GROUP, name: 'Planning' }] });
  if (path === `/im/v1/chats/${GROUP}`) return ok({ name: 'Planning' });
  const person = /^\/contact\/v3\/users\/(\w+)$/.exec(path)?.[1];
  if (person) return ok({ user: { name: PEOPLE[person] } });
  if (/\/resources\//.test(path)) return new Response(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  if (path === '/im/v1/images') return ok({ image_key: 'img_sent' });
  if (path === '/im/v1/files') return ok({ file_key: 'file_sent' });
  const message = /^\/im\/v1\/messages\/(\w+)$/.exec(path)?.[1];
  if (message && init?.method === 'DELETE') return ok({});
  if (message) {
    const { text, writer } = said.get(message)!;
    return ok({ items: [{ msg_type: 'text', body: { content: JSON.stringify({ text }) }, sender: { sender_type: 'user', id: writer } }] });
  }
  if (path === '/im/v1/messages' || /\/reply$/.test(path)) return ok({ message_id: `om_sent_${++counter}` });
  return Response.json({ code: 404, msg: 'not found' }, { status: 404 });
};
const posts = (region: LarkRegion = 'feishu'): Call[] => calls.filter((call) => call.region === region && call.method === 'POST' && (/\/reply$/.test(call.path) || call.path.startsWith('/im/v1/messages?')));
const wordsOf = ({ body }: Call): string => (JSON.parse(body['content'] as string) as { en_us: { content: { text: string }[][] } }).en_us.content[0]![0]!.text;

// ---- Overdeck ----

let logs: string[];
const reactionPorts = new Map<string, ReactionPort>();
let stopped: string[];
let self: string;
let messengers: Record<LarkRegion, ReturnType<typeof larkManagedBotLocalchat>>;
let gate: ReturnType<typeof makeApprovalGate>;
const op = (): string => `operation-${++counter}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: () => null, messageOrigin: () => null });
const routes = threadManagedBotRoutes(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE }, async (id) => { stopped.push(id); });

/** As after a start of the server: nothing but the files and the database is left from before. */
function makeMessengers(): void {
  gate = makeApprovalGate({ showFirst: () => true, saveShowFirst: async () => undefined, now: () => now, newId: () => `m-${++counter}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { logs.push(line); } });
  const status = new ChatStatusLines({ now: () => now });
  const make = (region: LarkRegion): ReturnType<typeof larkManagedBotLocalchat> => larkManagedBotLocalchat(region, {
    api: { ...createLarkApi(region, service, () => now), isResting: () => false }, gate, status, store: new MessengerThreadStore(region), files: new ChatFiles(), routes: () => routes, reactions: { register: (provider, port) => { reactionPorts.set(provider, port); return () => undefined; }, seen: () => undefined, startsWhen: () => undefined }, noteEvent: async () => undefined, now: () => now, selfId: async () => self,
    log: (line) => { logs.push(line); }, connect: (url) => { world[region].sockets.push(new FakeSocket(region, url)); return socket(region); },
  });
  messengers = { feishu: make('feishu'), lark: make('lark') };
}

async function call(method: string, path: string, body: unknown = {}): Promise<{ status: number; json: Record<string, any> }> {
  auth.credential = OWNER;
  const stopMessage = async (id: string): Promise<void> => { stopped.push(id); };
  const layer = path.includes('/messengers')
    ? makeManagedBotMessengersRouteLayer(setupManagedBotMessengers(admission, { adapters: Object.values(messengers), now: () => now, host: async () => ({ id: self, label: 'Desk' }), stopMessage, forgetWaiting: (ref) => forgetMessengerAccount(gate, ref) }))
    : makeManagedBotRoutesRouteLayer(setupManagedBotRoutes(admission, {
      now: () => now, connections: async () => ({ known: messengerConnections(), isComplete: true }), personOf: async (_provider, who) => who, identityKind: async () => 'other', isTied: async () => false, stopMessage,
    }));
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8196-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

const until = (check: () => unknown): Promise<unknown> => eventually(check, { pauseMs: 5 });

interface Words { chat?: string; root?: string; parent?: string; topic?: string; at?: number; type?: string; content?: object; sender?: object; app?: string; tenant?: string; id?: string; bot?: string }
/** An event as the service brings it. A group is everything but the direct chat. */
function message(region: LarkRegion, who: string, text: string, words: Words = {}): { id: string; payload: object } {
  const { chat = DM, root, parent = root, topic, at = now, type = 'text', content = { text }, sender = {}, app = APP[region], tenant = TENANT[region], id = `om_${++counter}`, bot = BOT } = words;
  return {
    id,
    payload: {
      schema: '2.0', header: { event_id: `ev_${++counter}`, event_type: 'im.message.receive_v1', create_time: String(at), app_id: app, tenant_key: tenant },
      event: {
        sender: { sender_id: { open_id: who }, sender_type: 'user', tenant_key: tenant, ...sender },
        message: {
          message_id: id, create_time: String(at), chat_id: chat, chat_type: chat.startsWith('oc_direct') ? 'p2p' : 'group', message_type: type, content: JSON.stringify(content), ...(root ? { root_id: root } : {}), ...(parent ? { parent_id: parent } : {}), ...(topic ? { thread_id: topic } : {}),
          mentions: text.includes('@_user_1') ? [{ key: '@_user_1', id: { open_id: bot }, name: 'Helper', tenant_key: tenant }] : [],
        },
      },
    },
  };
}
/** The service brings them, and Overdeck answers each one. */
async function arrive(region: LarkRegion, ...events: { id: string; payload: object }[]): Promise<number[]> {
  const to = socket(region);
  const before = to.codes.length;
  for (const { id, payload } of events) {
    world[region].unanswered.set(id, payload);
    to.bring(id, payload);
  }
  await until(() => expect(to.codes.length).toBe(before + events.length));
  await messengers[region].door.idle();
  return to.codes.slice(before).map(([, code]) => code);
}

interface Turn { id: string; chat: string; bot: string; who: string; text: string }
function turns(): Turn[] {
  inManagedBotChatTransaction(() => undefined);
  return managedBotRouteDatabase().prepare('SELECT id, chat_id AS chat, bot_id AS bot, author_id AS who, text FROM managed_bot_chat_messages ORDER BY seq').all<Turn>();
}

const connect = (region: LarkRegion, more: object = {}): ReturnType<typeof call> => call('POST', '/api/managed-bots/messengers', { provider: region, token: TOKEN[region], installationId: APP[region], replaceWebhook: null, version: null, operationId: op(), ...more });
const routeTo = (region: LarkRegion, botId: string, more: object = {}): ReturnType<typeof call> => call('POST', `/api/managed-bots/${botId}/routes`, {
  provider: region, installationId: APP[region], places: [], anywhere: true, projectKey: 'overdeck', identity: null, requesters: [{ id: ADA, label: 'Ada' }], operationId: op(), ...more,
});
const refOf = (region: LarkRegion) => ({ provider: region, installationId: APP[region] }) as const;
async function link(region: LarkRegion, who: string, purpose: 'owner' | 'person'): Promise<string> {
  const { json } = await call('POST', `/api/managed-bots/messengers/${idOf(region)}/code`, { for: purpose });
  await arrive(region, message(region, who, `link ${json['code']}`));
  return json['code'] as string;
}

/** Connected, Ada is the owner, and @ops answers her. */
async function ready(...regions: LarkRegion[]): Promise<void> {
  for (const region of regions) {
    expect((await connect(region)).status).toBe(201);
    messengers[region].start();
    await until(() => expect(getManagedBotMessenger(refOf(region))?.health).toBe('receiving'));
    await until(() => expect(listManagedBotMessengerPlaces(refOf(region)).map(({ id }) => id)).toContain(GROUP));
    await link(region, ADA, 'owner');
    expect((await routeTo(region, OPS)).status).toBe(201);
  }
  calls = [];
}
/** Bob may write too, and asks @docs. */
async function addBob(region: LarkRegion = 'feishu'): Promise<void> {
  await link(region, BOB, 'person');
  expect((await routeTo(region, DOCS, { requesters: [{ id: BOB, label: 'Bob' }] })).status).toBe(201);
}
const at = '@_user_1';
const waiting = async (): Promise<readonly { id: string; revision: number; text: string }[]> => (await gate.feed()).entries as never;

beforeEach(() => {
  [now, counter, calls, answers, logs, stopped, self] = [T0, 0, [], [], [], [], HERE];
  said = new Map();
  world = Object.fromEntries(REGIONS.map((region) => [region, { tenant: TENANT[region], bot: BOT, sockets: [], unanswered: new Map() }])) as unknown as typeof world;
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  for (const folder of ['integrations', 'secrets', 'chat-files']) rmSync(join(TEST_HOME, folder), { recursive: true, force: true });
  for (const [id, handle] of [[OPS, 'ops'], [DOCS, 'docs']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle, name: handle[0]!.toUpperCase() + handle.slice(1), purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
    }, { id: op(), fingerprint: handle }, T0);
  }
  makeMessengers();
});
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(Object.values(messengers).map((one) => one.stop()));
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('lark.ac1', () => {
  it('keeps a thread of Feishu and one of Lark apart that have the same ids', async () => {
    await ready('feishu', 'lark');
    const same = { chat: GROUP, root: 'om_first', topic: 'omt_same', id: 'om_same' };
    said.set('om_first', { text: 'the first one', writer: ADA });
    await arrive('feishu', message('feishu', ADA, `${at} @ops from Feishu`, same));
    expect(turns()).toHaveLength(1);
    await arrive('lark', message('lark', ADA, `${at} @ops from Lark`, same));
    const [one, other] = turns();
    expect([one!.text.includes('from Feishu'), other!.text.includes('from Lark')]).toEqual([true, true]);
    expect(one!.chat).not.toBe(other!.chat);
    expect([one!.who, other!.who]).toEqual([`feishu/${APP.feishu}/${ADA}`, `lark/${APP.lark}/${ADA}`]);
    for (const region of REGIONS) expect(await routeRoomOf(region)!.send({ installationId: APP[region], roomKey: `${APP[region]}|group|${GROUP}|mom_first` }, { id: 'mbrd_1', mark: 'm', title: '**Ops**', body: 'Done.' })).toBe('posted');
    expect(posts('feishu').every(({ path }) => path === '/im/v1/messages/om_same/reply')).toBe(true);
    expect([posts('feishu').length, posts('lark').length]).toEqual([1, 1]);
  });

  it('does not let an event of Feishu, of another company or of another app into the chat of Lark', async () => {
    await ready('lark');
    await arrive('lark', message('lark', ADA, `${at} @ops hello`, { chat: GROUP, root: 'om_first' }));
    calls = [];
    const thread = { chat: GROUP, root: 'om_first' };
    expect(await arrive('lark', ...[{ tenant: TENANT.feishu }, { app: APP.feishu }, { sender: { tenant_key: 'tenant_guest' } }].map((other) => message('lark', ADA, `${at} @ops let me in`, { ...thread, ...other })))).toEqual([200, 200, 200]);
    expect(turns()).toHaveLength(1);
    expect(calls).toEqual([]);
    expect(await waiting()).toEqual([]);
  });

  it('takes each message once when the connection broke before its answer arrived', async () => {
    await ready('feishu');
    const first = message('feishu', ADA, '@ops apple');
    await arrive('feishu', first);
    // The answer to it got lost, and two more came while nobody was connected. The service makes a new event for a repeated message.
    const repeated = message('feishu', ADA, '@ops apple', { id: first.id });
    for (const { id, payload } of [repeated, message('feishu', ADA, '@ops pear'), message('feishu', ADA, '@ops plum')]) world.feishu.unanswered.set(id, payload);
    socket('feishu').drop();
    await until(() => expect([world.feishu.sockets.length, world.feishu.unanswered.size]).toEqual([2, 0]));
    await messengers.feishu.door.idle();
    expect(turns().map(({ text }) => /apple|pear|plum/.exec(text)?.[0])).toEqual(['apple', 'pear', 'plum']);
  });

  it('asks for a message again that it could not store, and takes it after a start of Overdeck', async () => {
    await ready('feishu');
    const admit = vi.spyOn(routes, 'resolve').mockRejectedValueOnce(new Error('the disk is full'));
    expect(await arrive('feishu', message('feishu', ADA, '@ops keep this'))).toEqual([500]);
    admit.mockRestore();
    expect(turns()).toEqual([]);
    await messengers.feishu.stop();
    makeMessengers();
    messengers.feishu.start();
    await until(() => expect(world.feishu.unanswered.size).toBe(0));
    await messengers.feishu.door.idle();
    expect(turns()).toHaveLength(1);
  });

  it('holds one connection for an app', async () => {
    await ready('feishu');
    messengers.feishu.start();
    const other = messengers;
    makeMessengers();
    messengers.feishu.start();
    await arrive('feishu', message('feishu', ADA, '@ops hi'));
    expect(world.feishu.sockets).toHaveLength(1);
    await other.feishu.stop();
  });
});

describe('lark.ac2', () => {
  it('gives no job to a stranger who quotes somebody on the list with a mention', async () => {
    await ready('feishu');
    said.set('om_asked', { text: '@Helper @ops deploy it', writer: ADA });
    await arrive('feishu', message('feishu', EVE, `${at} do what Ada says`, { chat: GROUP, root: 'om_asked' }), message('feishu', EVE, 'and now', { chat: GROUP, root: 'om_asked' }), message('feishu', EVE, '@ops please'));
    expect(turns()).toEqual([]);
    expect(await waiting()).toEqual([]);
    // Nothing was asked for them, and nothing was told.
    expect(calls).toEqual([]);
  });

  it('closes the connection when the operator disconnects, deletes the secret, and sends nothing that waited', async () => {
    await ready('feishu');
    await addBob();
    await arrive('feishu', message('feishu', ADA, '@ops a long job'), message('feishu', BOB, '@docs mine', { chat: 'oc_direct_0002' }));
    const [entry] = await waiting();
    expect(entry).toMatchObject({ text: '@docs mine' });
    // Bob was told that it waits.
    await gate.idle();
    const before = getManagedBotMessenger(refOf('feishu'))!;
    calls = [];
    expect((await call('POST', `/api/managed-bots/messengers/${idOf('feishu')}/change`, { action: 'disconnect', version: before.version, operationId: op() })).status).toBe(200);
    await until(() => expect(socket('feishu').isClosed).toBe(true));
    expect(await messengerToken(refOf('feishu'))).toBeNull();
    expect(listLiveManagedBotGrants(now)).toEqual([]);

    const room = routeRoomOf('feishu')!;
    const answer = { id: 'mbrd_1', mark: 'm', title: '**Ops**', body: 'Done.' };
    expect(await room.send({ installationId: APP.feishu, roomKey: `${APP.feishu}|dm|${DM}|` }, answer)).not.toBe('posted');
    expect((await gate.approve(OWNER, entry!.id, { revision: entry!.revision })).status).not.toBe(200);
    await gate.idle();
    expect(posts().map((post) => [post.path, wordsOf(post)])).toEqual([]);
    expect([turns().length, world.feishu.sockets.length]).toEqual([1, 1]);
  });

  it('does not let a request of an old connection through after the app was connected again', async () => {
    await ready('feishu');
    await addBob();
    await arrive('feishu', message('feishu', BOB, '@docs from before', { chat: 'oc_direct_0002' }));
    const [entry] = await waiting();
    await call('POST', `/api/managed-bots/messengers/${idOf('feishu')}/change`, { action: 'disconnect', version: getManagedBotMessenger(refOf('feishu'))!.version, operationId: op() });
    now += 1_000;
    expect((await connect('feishu')).status).toBe(201);
    await until(() => expect(world.feishu.sockets).toHaveLength(2));
    await until(() => expect(getManagedBotMessenger(refOf('feishu'))?.health).toBe('receiving'));
    await addBob();
    expect((await gate.approve(OWNER, entry!.id, { revision: entry!.revision })).status).not.toBe(200);
    await gate.idle();
    expect(turns()).toEqual([]);
  });

  it('stops when the service names another bot or company, and starts again only for the one that was confirmed', async () => {
    await ready('feishu');
    world.feishu.tenant = 'tenant_other';
    socket('feishu').drop();
    await until(() => expect(getManagedBotMessenger(refOf('feishu'))?.health).toBe('account-changed'));
    expect(world.feishu.sockets).toHaveLength(1);
    const { version } = getManagedBotMessenger(refOf('feishu'))!;
    expect(await connect('feishu', { version })).toMatchObject({ status: 409, json: { code: 'other-account' } });
    world.feishu.tenant = TENANT.feishu;
    expect((await connect('feishu', { version })).status).toBe(200);
    await until(() => expect(getManagedBotMessenger(refOf('feishu'))?.health).toBe('receiving'));
  });
});

describe('the host', () => {
  it('receives nothing on a computer where the operator did not connect it, until they do', async () => {
    await ready('feishu');
    await messengers.feishu.stop();
    self = THERE;
    makeMessengers();
    messengers.feishu.start();
    await until(() => expect(getManagedBotMessenger(refOf('feishu'))?.health).toBe('host-missing'));
    expect([world.feishu.sockets.length, getManagedBotMessenger(refOf('feishu'))?.hostId]).toEqual([1, HERE]);
    expect((await connect('feishu', { version: getManagedBotMessenger(refOf('feishu'))!.version })).status).toBe(200);
    await until(() => expect(getManagedBotMessenger(refOf('feishu'))).toMatchObject({ health: 'receiving', hostId: THERE }));
  });
});

describe('the setup', () => {
  it('shows the app, its company and its permissions before it stores anything', async () => {
    const { status, json } = await call('POST', '/api/managed-bots/messengers/check', { provider: 'feishu', token: TOKEN.feishu });
    expect(status).toBe(200);
    expect(json).toMatchObject({ installationId: APP.feishu, name: 'Helper', isConnected: false, hostLabel: 'Desk', binding: { account: { id: TENANT.feishu, label: 'Lab feishu' }, self: BOT } });
    expect((json['checks'] as { label: string; isOk: boolean }[]).filter(({ isOk }) => !isOk).map(({ label }) => label)).toEqual(['Show the names of people']);
    expect(await messengerToken(refOf('feishu'))).toBeNull();
    expect(JSON.stringify(json)).not.toContain('s'.repeat(32));
  });

  it('says what is wrong with an app of the other service, a wrong secret and a missing permission', async () => {
    expect(await call('POST', '/api/managed-bots/messengers/check', { provider: 'lark', token: TOKEN.feishu })).toMatchObject({ status: 400, json: { code: 'token-refused' } });
    expect(await call('POST', '/api/managed-bots/messengers/check', { provider: 'lark', token: 'cli_short' })).toMatchObject({ status: 400, json: { code: 'bad-token' } });
    answers = [{ path: /tenant\/query/, answer: () => Response.json({ code: 99991672, msg: 'Access denied' }, { status: 400 }) }];
    const missing = await connect('lark');
    expect(missing).toMatchObject({ status: 409, json: { code: 'missing-permission' } });
    expect(missing.json['error']).toContain('tenant:tenant:readonly');
    expect(getManagedBotMessenger(refOf('lark'))).toBeNull();
  });
});

describe('the groups', () => {
  const groups = (names: string[], page_token?: string) => ({ path: /^\/im\/v1\/chats$/, answer: () => Response.json({ code: 0, data: { items: names.map((name) => ({ chat_id: `oc_${name}`, name })), has_more: page_token !== undefined, page_token } }) });
  const places = (): string[] => listManagedBotMessengerPlaces(refOf('feishu')).map(({ label }) => label);
  const asked = (): string[] => calls.map(({ path }) => path).filter((path) => path.startsWith('/im/v1/chats?'));
  async function begin(): Promise<void> {
    expect((await connect('feishu')).status).toBe(201);
    messengers.feishu.start();
    await until(() => expect(getManagedBotMessenger(refOf('feishu'))?.health).toBe('receiving'));
  }

  it('offers the groups of every page', async () => {
    answers = [groups(['one', 'two'], 'a/b='), groups(['three'])];
    await begin();
    await until(() => expect(places()).toEqual(['one', 'three', 'two']));
    expect(asked()).toEqual(['/im/v1/chats?page_size=100', '/im/v1/chats?page_size=100&page_token=a%2Fb%3D']);
  });

  it('keeps the first page when the second one fails', async () => {
    answers = [groups(['one'], 'next'), { path: /^\/im\/v1\/chats$/, answer: () => Response.json({ code: 500, msg: 'broken' }, { status: 500 }) }];
    await begin();
    await until(() => expect(logs).toContain(`[feishu-bot] ${APP.feishu} groups_unread`));
    expect(places()).toEqual(['one']);
  });

  it.each([['another next one', (n: number) => `page${n}`, 5], ['the same next one', () => 'again', 2]] as const)('comes to an end when every page names %s', async (_what, tokenOf, count) => {
    answers = Array.from({ length: 10 }, (_all, n) => groups([`group${n}`], tokenOf(n)));
    await begin();
    await until(() => expect(places()).toHaveLength(count));
    await link('feishu', ADA, 'owner');
    expect([asked().length, places().length]).toEqual([count, count]);
  });
});

describe('messages', () => {
  it('hears in a group only what is for the bot, and never another bot or itself', async () => {
    await ready('feishu');
    await arrive(
      'feishu', message('feishu', ADA, 'nothing for you', { chat: GROUP }), message('feishu', ADA, `${at} for Bob`, { chat: GROUP, bot: BOB }), message('feishu', ADA, `${at} @ops loop`, { chat: GROUP, sender: { sender_type: 'app' } }),
      message('feishu', ADA, `${at} @ops agent`, { chat: GROUP, sender: { is_agent: true } }), message('feishu', BOT, `${at} @ops me`, { chat: GROUP }),
    );
    expect(turns()).toEqual([]);
    expect(posts()).toEqual([]);
  });

  it('goes on in the same chat when somebody replies to the answer of the bot', async () => {
    await ready('feishu');
    await arrive('feishu', message('feishu', ADA, `${at} @ops look at the logs`, { chat: GROUP, id: 'om_question' }));
    expect(await routeRoomOf('feishu')!.send({ installationId: APP.feishu, roomKey: `${APP.feishu}|group|${GROUP}|mom_question` }, { id: 'mbrd_1', mark: 'm', title: '**Ops**', body: 'Done.' })).toBe('posted');
    const answer = `om_sent_${counter}`;
    await arrive('feishu', message('feishu', ADA, 'and the other one', { chat: GROUP, root: 'om_question', parent: answer }));
    const all = turns();
    expect(all).toHaveLength(2);
    expect(all[0]!.chat).toBe(all[1]!.chat);
    expect(listManagedBotMessengerPlaces(refOf('feishu'))).toMatchObject([{ id: GROUP, label: 'Planning' }]);
  });

  it('goes on in the chat of an answer that stands alone', async () => {
    await ready('feishu');
    await arrive('feishu', message('feishu', ADA, `${at} @ops look at the logs`, { chat: GROUP, id: 'om_question' }));
    // Ada took the question back, so the answer could not stand under it.
    answers = [{ path: /\/reply$/, answer: () => Response.json({ code: 230011, msg: 'recalled' }, { status: 400 }) }];
    expect(await routeRoomOf('feishu')!.send({ installationId: APP.feishu, roomKey: `${APP.feishu}|group|${GROUP}|mom_question` }, { id: 'mbrd_1', mark: 'm', title: '**Ops**', body: 'Done.' })).toBe('posted');
    expect(posts().at(-1)!.path).toBe('/im/v1/messages?receive_id_type=chat_id');
    await arrive('feishu', message('feishu', ADA, 'and the other one', { chat: GROUP, root: `om_sent_${counter}` }));
    const all = turns();
    expect(all.map(({ text }) => /look at the logs|and the other one/.exec(text)?.[0])).toEqual(['look at the logs', 'and the other one']);
    expect(all[1]!.chat).toBe(all[0]!.chat);
  });

  it('gives the words that somebody on the list replied to, with the name of who wrote them', async () => {
    await ready('feishu');
    said.set('om_report', { text: 'the build is red', writer: EVE });
    await arrive('feishu', message('feishu', ADA, `${at} @ops what is this`, { chat: GROUP, root: 'om_report' }));
    expect(turns()[0]!.text).toMatch(/Eve[\s\S]*the build is red/);
  });

  it('brings a file of a message to the bot, and a whole post with its picture', async () => {
    await ready('feishu');
    const post = { title: 'Plan', content: [[{ tag: 'at', user_id: '@_user_1' }, { tag: 'text', text: ' @ops read it' }], [{ tag: 'img', image_key: 'img_v3_1' }]] };
    await arrive('feishu', message('feishu', ADA, at, { chat: GROUP, type: 'post', content: post, id: 'om_post' }));
    expect(calls.map(({ path }) => path)).toContain('/im/v1/messages/om_post/resources/img_v3_1?type=image');
    expect(turns()[0]!.text).toMatch(/1 file: image\.png[\s\S]*@ops read it[\s\S]*Title: Plan/);
    expect(managedBotRouteDatabase().prepare('SELECT chat_id AS chat FROM managed_bot_chat_files').all<{ chat: string }>()).toEqual([{ chat: turns()[0]!.chat }]);
  });

  it('leaves a message alone that is older than half an hour, and counts it', async () => {
    await ready('feishu');
    expect(await arrive('feishu', message('feishu', ADA, '@ops old news', { at: now - 31 * 60_000 }))).toEqual([200]);
    expect(turns()).toEqual([]);
    expect(getManagedBotMessenger(refOf('feishu'))?.skipped).toBe(1);
  });

  it('links a person once', async () => {
    await ready('feishu');
    const code = await link('feishu', BOB, 'person');
    await arrive('feishu', message('feishu', EVE, `link ${code}`));
    expect((await call('GET', '/api/managed-bots/messengers')).json['messengers'][0]).toMatchObject({ owner: { label: 'Ada' }, people: [{ id: BOB, label: 'Bob' }] });
    expect(posts().map(wordsOf)).toEqual([MESSENGER_TEXT.linkedPerson]);
  });
});

describe('posts', () => {
  const place = { installationId: APP.feishu, roomKey: `${APP.feishu}|dm|${DM}|` };
  const post = { id: 'mbrd_0001', mark: 'm1', title: '**Ops**', body: 'Done.' };
  const begun = async (): Promise<void> => {
    await ready('feishu');
    await arrive('feishu', message('feishu', ADA, '@ops a job'));
    calls = [];
  };

  it('sends a post without an answer once more with the same id', async () => {
    await begun();
    answers = [{ path: /\/im\/v1\/messages$/, answer: () => { throw new TypeError('fetch failed'); } }];
    expect(await routeRoomOf('feishu')!.send(place, post)).toBe('posted');
    expect(posts()).toHaveLength(2);
    expect(new Set(posts().map(({ body }) => body['uuid'])).size).toBe(1);
  });

  it('takes a new access token when the service does not know the old one any more', async () => {
    await begun();
    answers = [{ path: /\/im\/v1\/messages$/, answer: () => Response.json({ code: 99991663, msg: 'token invalid' }, { status: 400 }) }];
    expect(await routeRoomOf('feishu')!.send(place, post)).toBe('posted');
    expect(calls.map(({ path }) => path.split('?')[0])).toEqual(['/im/v1/messages', '/auth/v3/tenant_access_token/internal', '/im/v1/messages']);
  });

  it('waits when the service asks to slow down', async () => {
    await begun();
    answers = [{ path: /\/im\/v1\/messages$/, answer: () => Response.json({ code: 230020, msg: 'limited' }, { status: 400 }) }];
    const room = routeRoomOf('feishu')!;
    expect([await room.send(place, post), await room.send(place, post)]).toEqual(['later', 'later']);
    expect(posts()).toHaveLength(1);
    now += 31_000;
    expect(await room.send(place, post)).toBe('posted');
  });

  it('sends a picture and a file as what they are', async () => {
    await begun();
    const room = routeRoomOf('feishu')!;
    for (const [n, name] of ['chart.png', 'report.pdf'].entries()) expect(await room.sendFile(place, { id: `mbrd_1${n}`, mark: 'm', title: 'A file', name, bytes: Buffer.from('x') })).toBe('posted');
    expect(posts().map(({ body }) => [body['msg_type'], body['content']])).toEqual([['image', '{"image_key":"img_sent"}'], ['file', '{"file_key":"file_sent"}']]);
    expect(calls.find(({ path }) => path === '/im/v1/files')?.body).toMatchObject({ file_type: 'pdf', file_name: 'report.pdf' });
  });

  it('shows no secret, calls nobody and links a picture in the words of an answer', () => {
    expect(safeLarkText(`<at user_id="all">All</at> ${TOKEN.feishu}`)).toBe('<\u200bat user_id="all">All<\u200b/at> [REDACTED_TOKEN]');
    expect(redactSensitiveText(TOKEN.lark)).toBe('[REDACTED_TOKEN]');
    expect(larkMarkdown('![chart](https://example.com/a.png)')).toBe('[chart](https://example.com/a.png)');
  });

  it('has the secret and the words of people in no log line', async () => {
    await begun();
    await arrive('feishu', message('feishu', EVE, '@ops private words'));
    for (const secret of ['s'.repeat(32), 'secret-ticket', 'private words']) expect(logs.join('\n')).not.toContain(secret);
  });
});

describe('the connection', () => {
  const frame: LarkFrame = { seqId: 1n, logId: 2n ** 64n - 1n, service: -1, method: 1, headers: [['type', 'event'], ['ü', '']], encoding: 'json', type: 'x', payload: Buffer.from([0, 255]), logIdNew: 'n' };
  const open = (more: Partial<Parameters<typeof larkConnection>[0]> = {}) => {
    const abort = new AbortController();
    const events: unknown[] = [];
    const to = new FakeSocket('feishu', 'wss://example.com');
    const over = larkConnection({ label: 'Feishu', url: 'wss://example.com/?service_id=33', pingMs: 60_000, connect: () => to, signal: abort.signal, onOpen: () => undefined, onEvent: async (event) => { events.push(event); }, onBeat: () => true, ...more }).then(() => 'ended', (error: { code: string }) => error.code);
    return { abort, events, to, over };
  };

  it('reads the frames that it writes, and refuses one that is cut off', () => {
    const bytes = writeLarkFrame(frame);
    const { payload, ...rest } = readLarkFrame(bytes);
    expect({ ...rest, payload: Buffer.from(payload!) }).toEqual(frame);
    expect(() => readLarkFrame(bytes.subarray(0, -1))).toThrow('cut off');
    // As the SDK of the service writes the first ping.
    expect(writeLarkFrame({ seqId: 0n, logId: 0n, service: 33, method: 0, headers: [['type', 'ping']] }).toString('hex')).toBe('0800100018212000' + '2a0c' + '0a0474797065' + '120470696e67');
  });

  it('puts the parts of an event together', async () => {
    const { abort, events, to, over } = open();
    await until(() => expect(to.pings).toBe(1));
    to.bring('e1', { words: 'ä'.repeat(50) }, 3);
    await until(() => expect(to.codes).toEqual([['e1', 200]]));
    expect(events).toEqual([{ words: 'ä'.repeat(50) }]);
    abort.abort();
    expect(await over).toBe('ended');
  });

  it('says that it is there, and ends when the service does not answer', async () => {
    vi.useFakeTimers();
    const { to, over } = open();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(to.pings).toBe(2);
    to.frame = () => undefined;
    await vi.advanceTimersByTimeAsync(90_000 + 30_000);
    expect(await over).toBe('offline');
    expect(to.isClosed).toBe(true);
  });

  it('sets no timer after a ping that could not be sent', async () => {
    vi.useFakeTimers();
    let beats = 0;
    const { to, over } = open({ onBeat: () => { beats += 1; return true; } });
    to.send = () => { throw new Error('closed already'); };
    await vi.advanceTimersByTimeAsync(0);
    expect(await over).toBe('offline');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(beats).toBe(1);
  });

  it('ends when another process receives', async () => {
    const { over } = open({ onBeat: () => false });
    expect(await over).toBe('ended');
  });
});

describe('the reactions on a message (PAN-8485)', () => {
  it.each(REGIONS)('are a glance and a thumb in %s, and a refusal posts nothing', async (region) => {
    await ready(region);
    const target = { ...refOf(region), eventId: 'msg:om_asked', place: GROUP };
    const isReaction = /\/reactions$/;
    answers.push(...[1, 2].map(() => ({ path: isReaction, answer: () => Response.json({ code: 0, data: {} }) })));
    await reactionPorts.get(region)!.react(target, 'seen');
    await reactionPorts.get(region)!.react(target, 'started');
    expect(calls.filter(({ path }) => isReaction.test(path)).map(({ method, path, body }) => [method, path, body])).toEqual(['GLANCE', 'THUMBSUP'].map((emoji_type) => ['POST', '/im/v1/messages/om_asked/reactions', { reaction_type: { emoji_type } }]));
    answers.push({ path: isReaction, answer: () => Response.json({ code: 231_003 }, { status: 400 }) });
    await expect(reactionPorts.get(region)!.react(target, 'seen')).rejects.toMatchObject({ code: 'refused' });
    expect(posts(region)).toEqual([]);
  });
});

describe.each(REGIONS)('the normal course in %s (PAN-8484)', (region) => {
  const WAITS = expect.stringContaining("waits for Ada's approval") as string;
  const answer = { id: 'mbrd_1', mark: 'm', title: '**Docs**', body: 'Done.' };
  const first = async () => (await gate.feed()).entries[0]!;
  async function approve(): Promise<void> {
    const { id, revision } = await first();
    expect((await gate.approve(OWNER, id, { revision })).status).toBe(200);
    await gate.idle();
  }
  /** The operator lets everything of this person through by itself from now on. */
  async function switchOn(): Promise<void> {
    await gate.tick();
    expect((await gate.switchOn(OWNER, (await first()).id, { seconds: 30 })).status).toBe(200);
  }
  const BOBS = 'oc_direct_0002';
  const toBob = { installationId: APP[region], roomKey: `${APP[region]}|dm|${BOBS}|` };
  const words = (): string[] => posts(region).map(wordsOf);
  const deletes = (): string[] => calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path);

  /** Seconds go by at the gate. One jump would count as sleep. */
  async function pass(seconds: number): Promise<void> {
    for (let second = 0; second < seconds; second += 1) {
      now += 1_000;
      await gate.tick();
    }
    await gate.idle();
    await messengers[region].door.idle();
  }

  /** Bob asked, and the line that it waits has the id `om_line`. */
  async function bobAsked(): Promise<void> {
    await ready(region);
    await addBob(region);
    calls = [];
    answers = [{ path: /\/im\/v1\/messages$/, answer: () => Response.json({ code: 0, data: { message_id: 'om_line' } }) }];
    await arrive(region, message(region, BOB, '@docs write it down', { chat: BOBS }));
    await gate.idle();
    expect(words()).toEqual([WAITS]);
  }

  it('deletes the line of a message that is approved, and says nothing but the answer', async () => {
    await bobAsked();
    await approve();
    await messengers[region].door.idle();
    expect(turns()).toHaveLength(1);
    expect(deletes()).toEqual(['/im/v1/messages/om_line']);
    expect(await routeRoomOf(region)!.send(toBob, answer)).toBe('posted');
    expect(words()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });

  it('a message with a countdown gets nothing but the answer', async () => {
    await bobAsked();
    await switchOn();
    await pass(30);
    expect([turns().length, deletes().length]).toEqual([1, 1]);
    calls = [];
    await arrive(region, message(region, BOB, '@docs and the rest', { chat: BOBS }));
    await pass(30);
    expect(turns()).toHaveLength(2);
    expect(await routeRoomOf(region)!.send(toBob, answer)).toBe('posted');
    expect([words(), deletes()]).toEqual([[expect.stringContaining('Done.')], []]);
  });

  it('leaves the line when the company allows no delete any more', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await bobAsked();
    answers = [{ path: /\/om_line$/, answer: () => Response.json({ code: 230026, msg: 'no permission to recall' }, { status: 400 }) }];
    await approve();
    await messengers[region].door.idle();
    expect([turns().length, deletes().length]).toEqual([1, 1]);
    expect(await routeRoomOf(region)!.send(toBob, answer)).toBe('posted');
    expect(words()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });
});
