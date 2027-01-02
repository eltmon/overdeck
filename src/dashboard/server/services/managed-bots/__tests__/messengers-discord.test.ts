/**
 * PAN-8195 WI-2: a Discord bot with named bots behind it. The events and answers are the bodies of the gateway and of the API, read by
 * the real client, on a real database, with the real approval gate. Discord and the agents are fakes; no request leaves the machine.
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

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8195-discord-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8195-test-token');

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
const { getManagedBotMessenger, isManagedBotMessengerEventSeen } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { makeManagedBotMessengersRouteLayer, makeManagedBotRoutesRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { setupManagedBotRoutes } = await import('../routes-setup.js');
const { messengerConnections } = await import('../routes-setup-deps.js');
const { threadManagedBotRoutes } = await import('../routes-thread.js');
const { routeRoomOf } = await import('../routes-rooms.js');
const { setupManagedBotMessengers } = await import('../messengers-setup.js');
const { MESSENGER_TEXT } = await import('../messengers-adapter.js');
const { discordManagedBotMessengers } = await import('../messengers-discord.js');
const { createDiscordApi } = await import('../messengers-discord-api.js');
const { safeDiscordText, splitDiscordText } = await import('../messengers-discord-text.js');
const { forgetMessengerAccount, MessengerThreadStore } = await import('../messengers-door.js');
const { makeApprovalGate } = await import('../../approval-gate.js');
const { ChatFiles } = await import('../../chat-files.js');
const { ChatStatusLines } = await import('../../chat-status-line.js');
const { redactSensitiveText } = await import('../../../../../lib/secret-redaction.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const [OPS, DOCS] = ['a', 'b'].map((letter) => `mb_${letter.repeat(32)}`) as [string, string];
const OWNER: DashboardCredential = { kind: 'root-session' };
/** Made here, because a scanner of repositories takes one in a file for a real one. */
const TOKEN = [`M${'x'.repeat(25)}`, 'abcdef', 'y'.repeat(38)].join('.');
const snowflake = (n: number): string => `9000000000000${String(n).padStart(5, '0')}`;
const [BOT, APP, SERVER, GENERAL, RANDOM, THREAD, TEAM, OTHER_ROLE, DM_ADA] = [1, 2, 3, 4, 5, 6, 7, 8, 9].map(snowflake) as [string, string, string, string, string, string, string, string, string];
const person = (n: number, name: string): { id: string; username: string; global_name: string } => ({ id: snowflake(n), username: name.toLowerCase(), global_name: name });
const [ADA, BOB, EVE] = [person(101, 'Ada'), person(102, 'Bob'), person(103, 'Eve')];
const ID = `discord:${BOT}`;
const ROLE = { id: `role:${SERVER}:${TEAM}`, label: '@Team (Lab)' };

// ---- Discord ----

interface Call { method: string; path: string; body: Record<string, any> }
let calls: Call[];
/** The roles of everybody in the server. */
let members: Map<string, string[]>;
/** The next answers of a path, before the ordinary one. */
let answers: { path: RegExp; answer: () => Response }[];
let sockets: FakeSocket[];
/** What the gateway sent since the session began, as Discord keeps it for a resume. */
let history: { s: number; t: string; d: object }[];
let session: string | null;
let counter: number;
let now: number;

const GUILD = {
  id: SERVER, name: 'Lab', channels: [{ id: GENERAL, name: 'general', type: 0 }, { id: RANDOM, name: 'random', type: 0 }, { id: snowflake(99), name: 'Voice', type: 2 }],
  roles: [{ id: SERVER, name: '@everyone' }, { id: TEAM, name: 'Team' }, { id: OTHER_ROLE, name: 'Helper', managed: true }],
};

class FakeSocket extends EventEmitter {
  readonly sent: Record<string, any>[] = [];
  isClosed = false;
  constructor(readonly url: string) {
    super();
    queueMicrotask(() => this.frame({ op: 10, d: { heartbeat_interval: 41_250 } }));
  }
  frame(frame: object): void { if (!this.isClosed) this.emit('message', Buffer.from(JSON.stringify(frame))); }
  send(text: string): void {
    const { op, d } = JSON.parse(text) as { op: number; d: Record<string, any> };
    this.sent.push({ op, d });
    queueMicrotask(() => {
      if (op === 1) this.frame({ op: 11 });
      if (op === 2) {
        [session, history] = [`session-${sockets.length}`, []];
        dispatch('READY', { session_id: session, resume_gateway_url: 'wss://resume.discord.gg' });
        dispatch('GUILD_CREATE', GUILD);
      }
      if (op !== 6) return;
      if (d['session_id'] !== session) return this.frame({ op: 9, d: false });
      for (const event of history.filter(({ s }) => s > d['seq'])) this.frame({ op: 0, ...event });
      dispatch('RESUMED', {});
    });
  }
  close(): void { this.isClosed = true; }
  drop(code = 1006): void { if (!this.isClosed) { this.isClosed = true; this.emit('close', code); } }
}
const socket = (): FakeSocket => sockets.at(-1)!;
function dispatch(t: string, d: object): void {
  const event = { s: history.length + 1, t, d };
  history.push(event);
  socket().frame({ op: 0, ...event });
}

const discord: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.host === 'cdn.discordapp.com') return new Response('the secret plan');
  expect(url.host).toBe('discord.com');
  const path = url.pathname.replace('/api/v10', '');
  const form = init?.body instanceof FormData ? init.body : null;
  calls.push({ method: init?.method ?? 'GET', path, body: form ? JSON.parse(String(form.get('payload_json'))) as Record<string, any> : typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, any> : {} });
  const special = answers.findIndex((entry) => entry.path.test(path));
  if (special >= 0) return answers.splice(special, 1)[0]!.answer();
  if ((init?.headers as Record<string, string>)['Authorization'] !== `Bot ${TOKEN}`) return Response.json({ message: '401: Unauthorized', code: 0 }, { status: 401 });
  if (path === '/users/@me') return Response.json({ id: BOT, username: 'helper', bot: true });
  if (path === '/applications/@me') return Response.json({ id: APP, name: 'Helper', bot_public: false });
  if (path === '/gateway/bot') return Response.json({ url: 'wss://gateway.discord.gg', session_start_limit: { remaining: 900 } });
  if (path === '/users/@me/channels') return Response.json({ id: DM_ADA });
  const member = new RegExp(`^/guilds/${SERVER}/members/(\\d+)$`).exec(path);
  if (member) return members.has(member[1]!) ? Response.json({ roles: members.get(member[1]!) }) : Response.json({ message: 'Unknown Member', code: 10007 }, { status: 404 });
  const channel = /^\/channels\/(\d+)$/.exec(path)?.[1];
  if (channel === THREAD) return Response.json({ id: THREAD, type: 11, name: 'a thread', parent_id: GENERAL });
  if (channel !== undefined) return Response.json({ id: channel, type: 0, name: channel === GENERAL ? 'general' : 'random' });
  if (init?.method === 'DELETE') return new Response(null, { status: 204 });
  if (/\/messages$/.test(path)) return Response.json({ id: snowflake(50_000 + ++counter) });
  return Response.json({ message: 'Not Found' }, { status: 404 });
};
const posts = (): Call[] => calls.filter(({ path, method }) => method === 'POST' && path.endsWith('/messages'));

// ---- Overdeck ----

let logs: string[];
let reactionPort: ReactionPort;
let stopped: string[];
let messengers: ReturnType<typeof discordManagedBotMessengers>;
let gate: ReturnType<typeof makeApprovalGate>;
const op = (): string => `operation-${++counter}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: () => null, messageOrigin: () => null });
const routes = threadManagedBotRoutes(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE }, async (id) => { stopped.push(id); });

/** As after a start of the server: nothing but the files and the database is left from before. */
function makeMessengers(): void {
  gate = makeApprovalGate({ showFirst: () => true, saveShowFirst: async () => undefined, now: () => now, newId: () => `m-${++counter}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { logs.push(line); } });
  messengers = discordManagedBotMessengers({
    api: { ...createDiscordApi(discord), isResting: () => false }, gate, status: new ChatStatusLines({ now: () => now }), store: new MessengerThreadStore('discord'), files: new ChatFiles(), routes: () => routes, reactions: { register: (_provider, port) => { reactionPort = port; return () => undefined; }, seen: () => undefined, startsWhen: () => undefined }, noteEvent: async () => undefined, now: () => now, log: (line) => { logs.push(line); },
    connect: (url) => { sockets.push(new FakeSocket(url)); return socket(); },
  });
}

async function call(method: string, path: string, body: unknown = {}): Promise<{ status: number; json: Record<string, any> }> {
  auth.credential = OWNER;
  const stopMessage = async (id: string): Promise<void> => { stopped.push(id); };
  const layer = path.includes('/messengers')
    ? makeManagedBotMessengersRouteLayer(setupManagedBotMessengers(admission, { adapters: [messengers], now: () => now, host: async () => ({ id: HERE, label: 'Desk' }), stopMessage, forgetWaiting: (ref) => forgetMessengerAccount(gate, ref) }))
    : makeManagedBotRoutesRouteLayer(setupManagedBotRoutes(admission, {
      now: () => now, connections: async () => ({ known: messengerConnections(), isComplete: true }), personOf: async (_provider, who) => who, identityKind: async () => 'other', isTied: async () => false, stopMessage,
    }));
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8195-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

const until = (check: () => unknown): Promise<unknown> => eventually(check, { pauseMs: 5 });
const REF = { provider: 'discord', installationId: BOT } as const;

interface Words { channel?: string; replyTo?: Record<string, any>; at?: number; more?: object }
/** A message with the time in its id, as Discord makes them. */
function message(author: typeof ADA, content: string, { channel = DM_ADA, replyTo, at = now, more = {} }: Words = {}): Record<string, any> {
  const id = String(((BigInt(at) - 1_420_070_400_000n) << 22n) + BigInt(++counter));
  return {
    id, type: replyTo ? 19 : 0, channel_id: channel, ...(channel === DM_ADA ? {} : { guild_id: SERVER }), author, content, attachments: [],
    mentions: content.includes(`<@${BOT}>`) ? [{ id: BOT, username: 'helper' }] : [], ...(replyTo ? { message_reference: { message_id: replyTo['id'] }, referenced_message: replyTo } : {}), ...more,
  };
}
/** Discord sends it, and Overdeck is done with it. */
async function arrive(...events: Record<string, any>[]): Promise<void> {
  for (const event of events) dispatch('MESSAGE_CREATE', event);
  await until(() => expect(events.map(({ id }) => isManagedBotMessengerEventSeen(REF, `msg:${id}`))).not.toContain(false));
  await messengers.door.idle();
}

interface Turn { id: string; chat: string; bot: string; who: string; text: string }
function turns(): Turn[] {
  inManagedBotChatTransaction(() => undefined);
  return managedBotRouteDatabase().prepare('SELECT id, chat_id AS chat, bot_id AS bot, author_id AS who, text FROM managed_bot_chat_messages ORDER BY seq').all<Turn>();
}

const routeTo = (botId: string, more: object = {}): ReturnType<typeof call> => call('POST', `/api/managed-bots/${botId}/routes`, {
  provider: 'discord', installationId: BOT, places: [], anywhere: true, projectKey: 'overdeck', identity: null, requesters: [{ id: ADA.id, label: 'Ada' }], operationId: op(), ...more,
});
async function link(who: typeof ADA, purpose: 'owner' | 'person'): Promise<string> {
  const { json } = await call('POST', `/api/managed-bots/messengers/${ID}/code`, { for: purpose });
  await arrive(message(who, `link ${json['code']}`));
  return json['code'] as string;
}

/** Connected, Ada is the owner, and @ops answers her and the role. */
async function ready(): Promise<void> {
  expect((await call('POST', '/api/managed-bots/messengers', { provider: 'discord', token: TOKEN, installationId: BOT, replaceWebhook: null, version: null, operationId: op() })).status).toBe(201);
  messengers.start();
  await until(() => expect(getManagedBotMessenger(REF)?.health).toBe('receiving'));
  await link(ADA, 'owner');
  expect((await routeTo(OPS, { requesters: [{ id: ADA.id, label: 'Ada' }, ROLE] })).status).toBe(201);
  calls = [];
}
const at = `<@${BOT}>`;

/** The operator lets everything through that waits. */
async function approveAll(): Promise<number[]> {
  const statuses: number[] = [];
  for (const { id, revision } of (await gate.feed()).entries) statuses.push((await gate.approve(OWNER, id, { revision })).status);
  await gate.idle();
  await messengers.door.idle();
  return statuses;
}

beforeEach(() => {
  [now, counter, calls, answers, sockets, history, session, logs, stopped] = [T0, 0, [], [], [], [], null, [], []];
  members = new Map([[ADA.id, []], [BOB.id, [TEAM]], [EVE.id, [OTHER_ROLE]]]);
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
  await messengers.stop();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('discord.ac1', () => {
  it('gives a role the right to ask and nothing more, and every request still waits for the operator', async () => {
    await ready();
    await arrive(message(BOB, `${at} @ops check the deploy`, { channel: GENERAL }));
    expect(turns()).toEqual([]);
    expect((await gate.feed()).entries).toMatchObject([{ service: 'discord', writerName: 'Bob', text: '@ops check the deploy', placeLabel: '#general (Lab)' }]);
    expect(await approveAll()).toEqual([200]);
    expect(turns()).toMatchObject([{ bot: OPS, who: `discord/${BOT}/${BOB.id}` }]);
    const grants = listLiveManagedBotGrants(now);
    expect(grants.map(({ principal }) => principal.label).sort()).toEqual(['@Team (Lab)', 'Ada', 'Bob']);
    for (const { rights } of grants) expect([...rights].sort()).toEqual(['reply', 'request', 'view']);
    // Somebody with another role is not heard.
    await arrive(message(EVE, `${at} @ops and me`, { channel: GENERAL }));
    expect((await gate.feed()).entries).toEqual([]);
  });

  it('refuses the next request of somebody who lost the role, in the same thread too', async () => {
    await ready();
    await arrive(message(BOB, `${at} @ops look at the logs`, { channel: THREAD }));
    await approveAll();
    expect(turns()).toHaveLength(1);
    members.set(BOB.id, []);
    await arrive(message(BOB, `${at} and now the other one`, { channel: THREAD }));
    expect((await gate.feed()).entries).toEqual([]);
    expect(turns()).toHaveLength(1);
    expect(listLiveManagedBotGrants(now).map(({ principal }) => principal.label)).not.toContain('Bob');
  });

  it('asks Discord once more when the operator approves, because the role can be gone by then', async () => {
    await ready();
    await arrive(message(BOB, `${at} @ops look at the logs`, { channel: GENERAL }));
    members.delete(BOB.id);
    expect(await approveAll()).not.toContain(200);
    expect(turns()).toEqual([]);
  });

  it('takes the access away with the role itself, and when the operator takes the role off the bot', async () => {
    await ready();
    await arrive(message(BOB, `${at} @ops hello`, { channel: GENERAL }));
    const { json } = await call('GET', '/api/managed-bots/routes');
    const [route] = json['routes'];
    // Who came in through the role is not one of the people whom the operator named.
    expect(route['requesters'].map(({ label }: { label: string }) => label)).toEqual(['@Team (Lab)', 'Ada']);
    const { places, anywhere, projectKey, identity } = route;
    expect((await call('POST', `/api/managed-bots/routes/${route['id']}/change`, { version: route['version'], operationId: op(), action: 'edit', fields: { places, anywhere, projectKey, identity }, requesters: [{ id: ADA.id, label: 'Ada' }] })).status).toBe(200);
    expect(listLiveManagedBotGrants(now).map(({ principal }) => principal.label)).toEqual(['Ada']);
  });

  it('starts nothing while Discord does not say which roles somebody has, and reads the message again after that', async () => {
    await ready();
    answers = [{ path: /\/members\//, answer: () => Response.json({ message: 'You are being rate limited.', retry_after: 0.05 }, { status: 429 }) }];
    await arrive(message(BOB, `${at} @ops look at the logs`, { channel: GENERAL }));
    expect(sockets.length).toBeGreaterThan(1);
    expect(socket().url).toBe('wss://resume.discord.gg/?v=10&encoding=json');
    expect((await gate.feed()).entries).toHaveLength(1);
  });
});

describe('discord.ac2', () => {
  it('answers once when Discord brings an event again after a resume', async () => {
    await ready();
    const asked = message(ADA, `${at} @ops what changed`, { channel: GENERAL });
    await arrive(asked);
    // The connection broke before the session was saved with that event.
    managedBotRouteDatabase().prepare("UPDATE managed_bot_messengers SET cursor = json_set(cursor, '$.seq', 2)").run();
    socket().drop();
    await until(() => expect(sockets).toHaveLength(2));
    await until(() => expect(socket().sent.find((frame) => frame['op'] === 6)).toBeDefined());
    await arrive(message(ADA, `${at} @ops and since then`, { channel: GENERAL }));
    dispatch('MESSAGE_CREATE', asked);
    await arrive(message(ADA, `${at} @ops thanks`, { channel: GENERAL }));
    expect(turns().map(({ text }) => /what changed|since then|thanks/.exec(text)?.[0])).toEqual(['what changed', 'since then', 'thanks']);
  });

  it('goes on with the session after Overdeck was started again, and begins a new one when Discord forgot it', async () => {
    await ready();
    await messengers.stop();
    history.push({ s: history.length + 1, t: 'MESSAGE_CREATE', d: message(ADA, '@ops while you were away') });
    makeMessengers();
    messengers.start();
    await until(() => expect(turns()).toHaveLength(1));
    session = null;
    socket().drop();
    await until(() => expect(socket().sent.some((frame) => frame['op'] === 2)).toBe(true));
    await arrive(message(ADA, '@ops in the new session'));
    expect(turns()).toHaveLength(2);
  });

  it('keeps a direct chat and a thread of a server apart, with their files and what waits for the operator', async () => {
    await ready();
    members.set(BOB.id, [TEAM]);
    const file = { id: snowflake(70), filename: 'plan.txt', content_type: 'text/plain', size: 15, url: 'https://cdn.discordapp.com/attachments/1/2/plan.txt?ex=1' };
    await arrive(message(ADA, '@ops read this privately', { more: { attachments: [file] } }));
    await arrive(message(ADA, `${at} @ops hello everybody`, { channel: THREAD }), message(ADA, `${at} @ops in the channel`, { channel: GENERAL }));
    const all = turns();
    expect(new Set(all.map(({ chat }) => chat)).size).toBe(3);
    expect(all.map(({ text }) => text.includes('plan.txt'))).toEqual([true, false, false]);
    expect(all.slice(1).some(({ text }) => text.includes('privately'))).toBe(false);
    const files = managedBotRouteDatabase().prepare('SELECT chat_id AS chat FROM managed_bot_chat_files').all<{ chat: string }>();
    expect(files).toEqual([{ chat: all[0]!.chat }]);
    // A place that waits in To approve is not the other one.
    const dm = message(BOB, '@ops one', { channel: snowflake(77), more: { guild_id: undefined } });
    await arrive(dm, message(BOB, `${at} @ops two`, { channel: THREAD }));
    const waiting = (await gate.feed()).entries.map(({ placeLabel, text }) => [text, placeLabel]);
    expect(waiting.sort()).toEqual([['@ops one', 'Direct message'], ['@ops two', '#general (Lab)']]);
  });

  it('sends each answer only where the question was asked, and calls nobody', async () => {
    await ready();
    await arrive(message(ADA, '@ops privately'), message(ADA, `${at} @ops in public`, { channel: THREAD }));
    // Nobody is told that the bot began.
    expect(posts()).toEqual([]);
    const room = routeRoomOf('discord')!;
    expect(await room.send({ installationId: BOT, roomKey: `${BOT}|dm|${DM_ADA}|` }, { id: 'mbrd_1', mark: 'm', title: '**Ops**', body: 'Done, @everyone.' })).toBe('posted');
    expect(await room.send({ installationId: BOT, roomKey: `${BOT}|group|${SERVER}/${GENERAL}|t${THREAD}` }, { id: 'mbrd_2', mark: 'm', title: '**Ops**', body: 'Done here.' })).toBe('posted');
    expect(posts()).toMatchObject([{ path: `/channels/${DM_ADA}/messages`, body: { allowed_mentions: { parse: [], replied_user: false } } }, { path: `/channels/${THREAD}/messages` }]);
  });
});

describe('servers', () => {
  it('has a bot for a whole server and another one for one channel', async () => {
    await ready();
    const { json } = await call('GET', '/api/managed-bots/messengers');
    expect(json['messengers'][0]).toMatchObject({ places: [{ id: `${SERVER}/${GENERAL}`, label: '#general (Lab)' }, { id: `${SERVER}/${RANDOM}`, label: '#random (Lab)' }, { id: SERVER, label: 'Lab' }], roles: [ROLE] });
    const [route] = (await call('GET', '/api/managed-bots/routes')).json['routes'];
    expect((await call('POST', `/api/managed-bots/routes/${route['id']}/change`, {
      version: route['version'], operationId: op(), action: 'edit', fields: { places: [{ id: SERVER, label: 'Lab' }], anywhere: false, projectKey: 'overdeck', identity: null }, requesters: [{ id: ADA.id, label: 'Ada' }],
    })).status).toBe(200);
    expect((await routeTo(DOCS, { places: [{ id: `${SERVER}/${RANDOM}`, label: '#random (Lab)' }], anywhere: false })).status).toBe(201);
    await arrive(message(ADA, `${at} without a name`, { channel: GENERAL }), message(ADA, `${at} nor here`, { channel: RANDOM }), message(ADA, `${at} in a thread`, { channel: THREAD }));
    expect(turns().map(({ bot }) => bot)).toEqual([OPS, DOCS, OPS]);
  });

  it('follows the roles and channels of a server while it runs', async () => {
    await ready();
    dispatch('GUILD_ROLE_CREATE', { guild_id: SERVER, role: { id: snowflake(80), name: 'New' } });
    dispatch('CHANNEL_DELETE', { guild_id: SERVER, id: RANDOM, type: 0 });
    await arrive(message(ADA, '/help'));
    const view = async (): Promise<Record<string, any>> => (await call('GET', '/api/managed-bots/messengers')).json['messengers'][0];
    expect((await view())['roles'].map(({ label }: { label: string }) => label)).toEqual(['@New (Lab)', '@Team (Lab)']);
    expect((await view())['places'].map(({ label }: { label: string }) => label)).toEqual(['#general (Lab)', 'Lab']);
    dispatch('GUILD_DELETE', { id: SERVER });
    await arrive(message(ADA, '/help'));
    expect(await view()).toMatchObject({ roles: [], places: [] });
  });

  it('hears only what is for the bot, and never a bot, a webhook or a stranger', async () => {
    await ready();
    const before = calls.length;
    for (const event of [
      message(ADA, 'nothing for you', { channel: GENERAL }), message({ ...ADA, bot: true } as typeof ADA, `${at} @ops loop`, { channel: GENERAL }), message(ADA, `${at} @ops hook`, { channel: GENERAL, more: { webhook_id: snowflake(81) } }),
      message(ADA, `<@${BOB.id}> hi`, { channel: GENERAL }),
    ]) dispatch('MESSAGE_CREATE', event);
    await arrive(message(EVE, `${at} @ops let me in`, { channel: GENERAL }), message(EVE, 'link aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', { channel: snowflake(78), more: { guild_id: undefined } }));
    expect(turns()).toEqual([]);
    // One look at the roles of Eve, and no second one right after it.
    expect(calls.slice(before).map(({ path }) => path)).toEqual([`/guilds/${SERVER}/members/${EVE.id}`]);
  });

  it('links a person once, and gives them no bot with that', async () => {
    await ready();
    const code = await link(EVE, 'person');
    await arrive(message(BOB, `link ${code}`, { channel: snowflake(79), more: { guild_id: undefined } }));
    const { json } = await call('GET', '/api/managed-bots/messengers');
    expect(json['messengers'][0]).toMatchObject({ owner: { label: 'Ada' }, people: [{ id: EVE.id, label: 'Eve' }] });
    expect(listLiveManagedBotGrants(now).map(({ principal }) => principal.label)).not.toContain('Eve');
    expect(posts().filter(({ body }) => body['content'] === MESSENGER_TEXT.linkedPerson)).toHaveLength(1);
  });
});

describe('posts', () => {
  const place = { installationId: BOT, roomKey: `${BOT}|dm|${DM_ADA}|` };
  const post = { id: 'mbrd_0001', mark: 'm1', title: '**Ops**', body: 'Done.' };

  it('goes on after the part that arrived when Discord asked to slow down', async () => {
    await ready();
    await arrive(message(ADA, '@ops a job'));
    calls = [];
    const long = { ...post, body: 'word '.repeat(600) };
    let count = 0;
    const limited = (): Response => Response.json({ message: 'You are being rate limited.', retry_after: 2.5 }, { status: 429 });
    answers = [{ path: /\/messages$/, answer: () => Response.json({ id: snowflake(60_000 + ++count) }) }, { path: /\/messages$/, answer: limited }];
    const room = routeRoomOf('discord')!;
    expect(await room.send(place, long)).toBe('later');
    expect(await room.send(place, long)).toBe('later');
    expect(posts()).toHaveLength(2);
    now += 3_000;
    expect(await room.send(place, long)).toBe('posted');
    const sent = posts().map(({ body }) => body['content'] as string);
    expect([sent.length, sent[1] === sent[2], sent.every((text) => text.length <= 2_000)]).toEqual([3, true, true]);
  });

  it('says that a file was refused, and sends it nowhere else', async () => {
    await ready();
    await arrive(message(ADA, '@ops a job'));
    calls = [];
    answers = [{ path: /\/messages$/, answer: () => Response.json({ message: 'Request entity too large', code: 40005 }, { status: 413 }) }];
    expect(await routeRoomOf('discord')!.sendFile(place, { ...post, title: 'A file', name: 'big.txt', bytes: Buffer.from('x') })).toBe('too-large');
    expect(posts()).toHaveLength(1);
  });

  it('shows no token and calls nobody in the words of an answer', () => {
    expect(safeDiscordText(`@everyone ${TOKEN}`)).toBe('@\u200beveryone [REDACTED_TOKEN]');
    expect(redactSensitiveText(TOKEN)).toBe('[REDACTED_TOKEN]');
    expect(splitDiscordText('a '.repeat(3_000)).every((part) => part.length <= 2_000)).toBe(true);
  });
});

describe('the reactions on a message (PAN-8485)', () => {
  const target = { provider: 'discord', installationId: BOT, eventId: `msg:${snowflake(700)}`, place: GENERAL };
  const noContent = () => ({ path: /\/reactions\//, answer: () => new Response(null, { status: 204 }) });

  it('are a PUT with the encoded emoji, and an answer without a body is a yes', async () => {
    await ready();
    answers.push(noContent(), noContent());
    await reactionPort.react(target, 'seen');
    await reactionPort.react(target, 'started');
    const pathOf = (emoji: string): string => `/channels/${GENERAL}/messages/${snowflake(700)}/reactions/${emoji}/@me`;
    expect(calls.filter(({ method }) => method === 'PUT').map(({ path }) => path)).toEqual([pathOf('%F0%9F%91%80'), pathOf('%F0%9F%91%8D')]);
  });

  it('need a right that the link of the bot asks for, and without it post nothing', async () => {
    await ready();
    const { link } = await createDiscordApi(discord).me(TOKEN);
    expect(BigInt(new URL(link).searchParams.get('permissions')!) & (1n << 6n)).toBe(1n << 6n);
    answers.push({ path: /\/reactions\//, answer: () => Response.json({ code: 50_013 }, { status: 403 }) });
    await expect(reactionPort.react(target, 'seen')).rejects.toMatchObject({ code: 'refused' });
    expect(posts()).toEqual([]);
  });
});

describe('the normal course (PAN-8484)', () => {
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
  const toThread = { installationId: BOT, roomKey: `${BOT}|group|${SERVER}/${GENERAL}|t${THREAD}` };
  const LINE = snowflake(4_242);
  const words = (): string[] => posts().map(({ body }) => body['content'] as string);
  const deletes = (): string[] => calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path);
  const ask = (text: string): Promise<void> => arrive(message(BOB, `${at} @ops ${text}`, { channel: THREAD }));

  /** Seconds go by at the gate. One jump would count as sleep. */
  async function pass(seconds: number): Promise<void> {
    for (let second = 0; second < seconds; second += 1) {
      now += 1_000;
      await gate.tick();
    }
    await gate.idle();
    await messengers.door.idle();
  }

  /** Bob asked, and the line that it waits has the id `LINE`. */
  async function bobAsked(): Promise<void> {
    await ready();
    answers = [{ path: /\/messages$/, answer: () => Response.json({ id: LINE }) }];
    await ask('check the deploy');
    await gate.idle();
    expect(words()).toEqual([WAITS]);
  }

  it('deletes the line of a message that is approved, and says nothing but the answer', async () => {
    await bobAsked();
    await approve();
    await messengers.door.idle();
    expect(turns()).toHaveLength(1);
    expect(deletes()).toEqual([`/channels/${THREAD}/messages/${LINE}`]);
    expect(await routeRoomOf('discord')!.send(toThread, answer)).toBe('posted');
    expect(words()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });

  it('a message with a countdown gets nothing but the answer', async () => {
    await bobAsked();
    await switchOn();
    await pass(30);
    expect([turns().length, deletes().length]).toEqual([1, 1]);
    calls = [];
    await ask('and the rest');
    await pass(30);
    expect(turns()).toHaveLength(2);
    expect(await routeRoomOf('discord')!.send(toThread, answer)).toBe('posted');
    expect([words(), deletes()]).toEqual([[expect.stringContaining('Done.')], []]);
  });

  it('leaves the line that Discord does not delete', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await bobAsked();
    answers = [{ path: new RegExp(`/messages/${LINE}$`), answer: () => Response.json({ message: 'Unknown Message', code: 10008 }, { status: 404 }) }];
    await approve();
    await messengers.door.idle();
    expect([turns().length, deletes().length]).toEqual([1, 1]);
    expect(await routeRoomOf('discord')!.send(toThread, answer)).toBe('posted');
    expect(words()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });
});
