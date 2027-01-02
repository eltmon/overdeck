/**
 * PAN-8195 WI-1: a Telegram bot with named bots behind it. The updates and answers are the bodies of the Bot API, read by the real
 * client, on a real database, with the real approval gate. Telegram and the agents are fakes; no request leaves the machine.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ReactionPort } from '../../chat-reactions.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8195-telegram-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8195-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { redactSensitiveText } = await import('../../../../../lib/secret-redaction.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { listLiveManagedBotGrants } = await import('../../../../../lib/overdeck/managed-bot-authority-records.js');
const { managedBotRouteDatabase, managedBotRouteOfRoom } = await import('../../../../../lib/overdeck/managed-bot-route-records.js');
const { inManagedBotChatTransaction } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotMessenger } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { messengerToken } = await import('../../../../../lib/overdeck/managed-bot-messenger-secrets.js');
const { makeManagedBotMessengersRouteLayer, makeManagedBotRoutesRouteLayer } = await import('../../../routes/managed-bots.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { setupManagedBotRoutes } = await import('../routes-setup.js');
const { messengerConnections } = await import('../routes-setup-deps.js');
const { threadManagedBotRoutes } = await import('../routes-thread.js');
const { routeRoomOf } = await import('../routes-rooms.js');
const { setupManagedBotMessengers } = await import('../messengers-setup.js');
const { telegramManagedBotMessengers } = await import('../messengers-telegram.js');
const { MESSENGER_TEXT } = await import('../messengers-adapter.js');
const { forgetMessengerAccount, MessengerThreadStore } = await import('../messengers-door.js');
const { createTelegramApi } = await import('../messengers-telegram-api.js');
const { telegramHtml } = await import('../messengers-telegram-text.js');
const { makeApprovalGate } = await import('../../approval-gate.js');
const { ChatFiles } = await import('../../chat-files.js');
const { ChatStatusLines } = await import('../../chat-status-line.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2026-12-31T12:00:00.000Z');
const [OPS, DOCS] = ['a', 'b'].map((letter) => `mb_${letter.repeat(32)}`) as [string, string];
const OWNER: DashboardCredential = { kind: 'root-session' };
const CLI: DashboardCredential = { kind: 'internal-token' };
/** Made here, because a scanner of repositories takes one in a file for a real one. */
const tokenOf = (id: number, letter: string): string => `${id}:${'AA'}${letter.repeat(33)}`;
const [BOT_ID, TOKEN, NEW_TOKEN] = [777000111, tokenOf(777000111, 'x'), tokenOf(777000111, 'y')];
const ID = `telegram:${BOT_ID}`;
const [ADA, BOB, EVE] = [{ id: 1001, first_name: 'Ada' }, { id: 1002, first_name: 'Bob' }, { id: 1003, first_name: 'Eve' }];
const FORUM = { id: -100500, type: 'supergroup', title: 'Team', is_forum: true };
const GROUP = { id: -42, type: 'group', title: 'Lunch' };

// ---- Telegram ----

interface Call { method: string; body: Record<string, any> }
let calls: Call[];
/** What waits at Telegram. An offset takes away everything before it. */
let queue: Record<string, any>[];
let webhook: string;
let accepted: string[];
/** The next answers of a method, before the ordinary one. */
let answers: Record<string, (() => Response | Promise<Response>)[]>;
let counter: number;
let wakeUp: (() => void) | null;

const json = (result: unknown): Response => Response.json({ ok: true, result });
const refusal = (error_code: number, description: string, parameters?: object): Response => Response.json({ ok: false, error_code, description, parameters }, { status: error_code });

const telegram: typeof fetch = async (input, init) => {
  const url = String(input);
  const [, token, method] = /^https:\/\/api\.telegram\.org\/(?:file\/)?bot([^/]+)\/(.+)$/.exec(url) ?? [];
  if (!token || !method) throw new Error('a request to somewhere else');
  const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, any> : Object.fromEntries(init?.body instanceof FormData ? init.body.entries() : []);
  calls.push({ method, body });
  const special = answers[method]?.shift();
  if (special) return special();
  if (!accepted.includes(token)) return refusal(401, 'Unauthorized');
  switch (method) {
    case 'getMe': return json({ id: Number(token.split(':')[0]), is_bot: true, first_name: 'Helper', username: 'helper_bot', can_join_groups: true, can_read_all_group_messages: false });
    case 'getWebhookInfo': return json({ url: webhook, pending_update_count: 3 });
    case 'deleteWebhook': webhook = ''; return json(true);
    case 'getUpdates': {
      if (webhook !== '') return refusal(409, "Conflict: can't use getUpdates method while webhook is active");
      if (typeof body['offset'] === 'number') queue = queue.filter(({ update_id }) => update_id >= body['offset']);
      if (queue.length === 0) {
        await new Promise<void>((resolve, reject) => {
          wakeUp = resolve;
          init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      return json(queue);
    }
    case 'deleteMessage': return json(true);
    case 'getFile': return json({ file_path: 'documents/notes.txt', file_size: 5 });
    case 'documents/notes.txt': return new Response('notes');
    default: return json({ message_id: 9_000 + ++counter });
  }
};
const callsOf = (method: string): Record<string, any>[] => calls.filter((call) => call.method === method).map(({ body }) => body);
const said = (): string[] => callsOf('sendMessage').map(({ text }) => text as string);

// ---- Overdeck ----

let now: number;
let logs: string[];
let reactionPort: ReactionPort;
let stopped: string[];
let messengers: ReturnType<typeof telegramManagedBotMessengers>;
let gate: ReturnType<typeof makeApprovalGate>;
const op = (): string => `operation-${++counter}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: () => null, messageOrigin: () => null });
const routes = threadManagedBotRoutes(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE }, async (id) => { stopped.push(id); });

/** As after a start of the server: nothing but the files and the database is left from before. */
function makeMessengers(): void {
  const api = createTelegramApi(telegram);
  gate = makeApprovalGate({ showFirst: () => true, saveShowFirst: async () => undefined, now: () => now, newId: () => `m-${++counter}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { logs.push(line); } });
  messengers = telegramManagedBotMessengers({ api: { ...api, isResting: () => false }, gate, status: new ChatStatusLines({ now: () => now }), store: new MessengerThreadStore('telegram'), files: new ChatFiles(), routes: () => routes, reactions: { register: (_provider, port) => { reactionPort = port; return () => undefined; }, seen: () => undefined, startsWhen: () => undefined }, noteEvent: async () => undefined, now: () => now, log: (line) => { logs.push(line); } });
}

async function call(method: string, path: string, body: unknown = {}, credential: DashboardCredential = OWNER): Promise<{ status: number; json: Record<string, any> }> {
  auth.credential = credential;
  const stopMessage = async (id: string): Promise<void> => { stopped.push(id); };
  const layer = path.includes('/messengers')
    ? makeManagedBotMessengersRouteLayer(setupManagedBotMessengers(admission, { adapters: [messengers], now: () => now, host: async () => ({ id: HERE, label: 'Desk' }), stopMessage, forgetWaiting: (ref) => forgetMessengerAccount(gate, ref) }))
    : makeManagedBotRoutesRouteLayer(setupManagedBotRoutes(admission, {
      now: () => now, connections: async () => ({ known: messengerConnections(), isComplete: true }), personOf: async (_provider, person) => person, identityKind: async () => 'other', isTied: async () => false, stopMessage,
    }));
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method, headers: { 'x-overdeck-internal-token': 'pan-8195-test-token', 'Content-Type': 'application/json' }, ...(method === 'GET' ? {} : { body: JSON.stringify(body) }),
  }));
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
  return { status: response.status, json: JSON.parse(new TextDecoder().decode((response.body as unknown as { body: Uint8Array }).body)) as Record<string, any> };
}

const connectBody = (more: object = {}): object => ({ provider: 'telegram', token: TOKEN, installationId: String(BOT_ID), replaceWebhook: null, version: null, operationId: op(), ...more });
const settled = async (check: () => void): Promise<void> => { await eventually(check, { pauseMs: 5 }); await messengers.door.idle(); };

/** Telegram has these updates, and Overdeck took all of them. */
async function arrive(...updates: Record<string, any>[]): Promise<void> {
  queue.push(...updates);
  wakeUp?.();
  const last = updates.at(-1)!['update_id'] as number;
  await settled(() => expect(JSON.parse(getManagedBotMessenger({ provider: 'telegram', installationId: String(BOT_ID) })?.cursor ?? '{}')).toEqual({ offset: last + 1 }));
}

interface Words { chat?: Record<string, unknown>; topic?: number; replyTo?: Record<string, unknown>; at?: number; more?: object }
function update(from: typeof ADA, text: string, { chat = { id: from.id, type: 'private' }, topic, replyTo, at = now, more = {} }: Words = {}): Record<string, any> {
  const id = 500 + ++counter;
  const mention = text.indexOf('@helper_bot');
  return {
    update_id: id,
    message: {
      message_id: id, date: Math.floor(at / 1_000), chat, from: { ...from, is_bot: false }, text,
      ...(text.startsWith('/') ? { entities: [{ type: 'bot_command', offset: 0, length: text.split(' ')[0]!.length }] } : mention < 0 ? {} : { entities: [{ type: 'mention', offset: mention, length: '@helper_bot'.length }] }),
      ...(topic === undefined ? {} : { message_thread_id: topic, is_topic_message: true }), ...(replyTo === undefined ? {} : { reply_to_message: replyTo }), ...more,
    },
  };
}

interface Turn { chat: string; bot: string; who: string; text: string; id: string }
function turns(): Turn[] {
  inManagedBotChatTransaction(() => undefined);
  managedBotRouteDatabase();
  return managedBotRouteDatabase().prepare('SELECT id, chat_id AS chat, bot_id AS bot, author_id AS who, text FROM managed_bot_chat_messages ORDER BY seq').all<Turn>();
}

async function link(person: typeof ADA, purpose: 'owner' | 'person'): Promise<string> {
  const { status, json: made } = await call('POST', `/api/managed-bots/messengers/${ID}/code`, { for: purpose });
  expect(status).toBe(201);
  expect(made['link']).toBe(`https://t.me/helper_bot?start=${made['code']}`);
  await arrive(update(person, `/start ${made['code']}`));
  return made['code'] as string;
}

const routeTo = (botId: string, more: object = {}): ReturnType<typeof call> => call('POST', `/api/managed-bots/${botId}/routes`, {
  provider: 'telegram', installationId: String(BOT_ID), places: [], anywhere: true, projectKey: 'overdeck', identity: null, requesters: [{ id: String(ADA.id), label: 'Ada' }], operationId: op(), ...more,
});

/** Connected, Ada is the owner, and @ops answers her. */
async function ready(): Promise<void> {
  expect((await call('POST', '/api/managed-bots/messengers', connectBody())).status).toBe(201);
  messengers.start();
  await link(ADA, 'owner');
  expect((await routeTo(OPS)).status).toBe(201);
  calls = [];
}

beforeEach(() => {
  [now, counter, calls, queue, webhook, accepted, answers, wakeUp, logs, stopped] = [T0, 0, [], [], '', [TOKEN, NEW_TOKEN], {}, null, [], []];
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
afterEach(async () => { await messengers.stop(); });
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('telegram.ac1', () => {
  it('keeps the chats of two forum topics apart, also after Overdeck was started again', async () => {
    await ready();
    await arrive(
      update(ADA, '@helper_bot @ops why is the build red', { chat: FORUM, topic: 7 }),
      update(ADA, '@helper_bot @ops plan the release', { chat: FORUM, topic: 8 }),
    );
    await messengers.stop();
    makeMessengers();
    messengers.start();
    await arrive(
      update(ADA, '@helper_bot and the other one', { chat: FORUM, topic: 7 }),
      update(ADA, '@helper_bot for Monday', { chat: FORUM, topic: 8 }),
      update(ADA, '@helper_bot @ops in the first topic', { chat: FORUM }),
    );
    const all = turns();
    const chatOf = (words: string): string => all.find(({ text }) => text.includes(words))!.chat;
    expect(all).toHaveLength(5);
    expect(chatOf('and the other one')).toBe(chatOf('why is the build red'));
    expect(chatOf('for Monday')).toBe(chatOf('plan the release'));
    expect(new Set([chatOf('red'), chatOf('release'), chatOf('first topic')]).size).toBe(3);
    // Nothing of one topic is in what the bot reads in the other.
    for (const { text, chat } of all) if (chat === chatOf('red')) expect(text).not.toMatch(/release|Monday/);
    for (const thread of ['t7', 't8', 't1']) {
      expect(await routeRoomOf('telegram')!.send({ installationId: String(BOT_ID), roomKey: `${BOT_ID}|group|${FORUM.id}|${thread}` }, { id: `mbrd_${thread}`, mark: 'm', title: '**Ops**', body: 'Done.' })).toBe('posted');
    }
    // Only the answers, and no word that a bot began.
    expect(callsOf('sendMessage').map((post) => post['message_thread_id'])).toEqual([7, 8, undefined]);
  });

  it('makes one item of an update that Telegram brings twice, also when Overdeck stopped before it was done with', async () => {
    await ready();
    const first = update(ADA, '@ops look at the logs');
    await arrive(first);
    await arrive(first, update(ADA, '@ops thanks'));
    expect(turns().map(({ text }) => /look at the logs|thanks/.exec(text)?.[0])).toEqual(['look at the logs', 'thanks']);
    // The message was stored, and the offset was not.
    await messengers.stop();
    managedBotRouteDatabase().prepare('DELETE FROM managed_bot_messenger_events').run();
    managedBotRouteDatabase().prepare('UPDATE managed_bot_messengers SET cursor = NULL, cursor_at = NULL').run();
    queue = [];
    makeMessengers();
    messengers.start();
    await arrive(first);
    expect(turns()).toHaveLength(2);
  });

  it('tells Telegram to forget an update only after its message was stored', async () => {
    await ready();
    const accept = vi.spyOn(routes, 'accept').mockRejectedValueOnce(new Error('the disk is full'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const lost = update(ADA, '@ops do not lose this');
      queue.push(lost);
      wakeUp?.();
      await eventually(() => expect(accept.mock.calls.length).toBeGreaterThanOrEqual(2), { intervalMs: 1_000 });
      await eventually(() => expect(callsOf('getUpdates').at(-1)!['offset']).toBe(lost['update_id'] + 1), { intervalMs: 100 });
      const offsets = callsOf('getUpdates').map((body) => body['offset']);
      expect(offsets.filter((offset) => offset === lost['update_id'] + 1)).toHaveLength(1);
      expect(turns()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      accept.mockRestore();
    }
  });

  it('keeps reply chains of a group without topics apart, and sends the answer into its own', async () => {
    await ready();
    const [one, two] = [update(ADA, '@helper_bot @ops book a table', { chat: GROUP }), update(ADA, '@helper_bot @ops count the votes', { chat: GROUP })];
    await arrive(one, two);
    for (const [id, asked] of [['mbrd_1', one], ['mbrd_2', two]] as const) {
      const roomKey = `${BOT_ID}|group|${GROUP.id}|m${asked['message'].message_id}`;
      expect(await routeRoomOf('telegram')!.send({ installationId: String(BOT_ID), roomKey }, { id, mark: 'm', title: '**Ops**', body: 'Done.' })).toBe('posted');
    }
    const answer = { message_id: 9_000 + counter, from: { id: BOT_ID, is_bot: true, first_name: 'Helper' }, text: 'Ops Done.' };
    expect(callsOf('sendMessage').map((post) => post['reply_parameters']['message_id'])).toEqual([one['message'].message_id, two['message'].message_id]);
    await arrive(update(ADA, 'for four people', { chat: GROUP, replyTo: one['message'], more: {} }), update(ADA, 'only the valid ones', { chat: GROUP, replyTo: answer }));
    // The first is a reply to Ada herself, which is no message to the bot.
    expect(turns().map(({ text }) => /table|votes|four|valid/.exec(text)?.[0])).toEqual(['table', 'votes', 'valid']);
    expect(turns()[2]!.chat).toBe(turns()[1]!.chat);
  });

  it('starts nothing for a message that waited at Telegram for more than half an hour', async () => {
    await ready();
    await arrive(update(ADA, '@ops restart the server', { at: now - 31 * 60_000 }), update(ADA, '@ops is it up', { at: now - 29 * 60_000 }));
    expect(turns().map(({ text }) => text.includes('is it up'))).toEqual([true]);
    const { json: list } = await call('GET', '/api/managed-bots/messengers');
    expect(list['messengers'][0]).toMatchObject({ skipped: 1, health: 'receiving' });
  });
});

describe('telegram.ac2', () => {
  it('gives somebody in the group who is not on the list no answer and no result', async () => {
    await ready();
    await arrive(update(ADA, '@helper_bot @ops what do we earn', { chat: FORUM, topic: 7 }));
    const before = calls.length;
    await arrive(
      update(EVE, '@helper_bot @ops what do we earn', { chat: FORUM, topic: 7 }), update(EVE, '@ops hello'), update(EVE, '/start'),
      update(EVE, '/start aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), { ...update(ADA, '@helper_bot @ops as the group', { chat: FORUM, more: { sender_chat: FORUM } }) },
    );
    expect(turns()).toHaveLength(1);
    expect(calls.slice(before).filter(({ method }) => method !== 'getUpdates')).toEqual([]);
  });

  it('lets somebody on the list ask nothing before they were given a bot, and then only after the operator approved it', async () => {
    await ready();
    const code = await link(BOB, 'person');
    await arrive(update(EVE, `/start ${code}`));
    expect((await call('GET', '/api/managed-bots/messengers')).json['messengers'][0]).toMatchObject({ owner: { id: '1001', label: 'Ada' }, people: [{ id: '1002', label: 'Bob' }] });
    expect(listLiveManagedBotGrants(now).map(({ principal }) => principal.id)).toEqual([`telegram/${BOT_ID}/1001`]);
    await arrive(update(BOB, '@ops read me the plan'));
    expect(turns()).toHaveLength(0);

    expect((await routeTo(DOCS, { requesters: [{ id: '1001', label: 'Ada' }, { id: '1002', label: 'Bob' }] })).status).toBe(201);
    await arrive(update(BOB, '@docs write it down'));
    expect(turns()).toHaveLength(0);
    const feed = await gate.feed();
    expect(feed.entries.map(({ service, writerName, text }) => ({ service, writerName, text }))).toEqual([{ service: 'telegram', writerName: 'Bob', text: '@docs write it down' }]);
    const [{ id, revision }] = feed.entries as [(typeof feed.entries)[number]];
    expect((await gate.approve(OWNER, id, { revision })).status).toBe(200);
    await gate.idle();
    await messengers.door.idle();
    expect(turns().map(({ who, text }) => [who, text.includes('write it down')])).toEqual([[`telegram/${BOT_ID}/1002`, true]]);
  });

  it('stops before anything is changed at Telegram when a webhook is set, until the operator names its host', async () => {
    webhook = 'https://other.example/hooks/secret-path';
    const { status, json: answer } = await call('POST', '/api/managed-bots/messengers', connectBody());
    expect([status, answer['code'], answer['webhook']]).toEqual([409, 'webhook-set', { host: 'other.example', pending: 3 }]);
    expect(JSON.stringify(answer)).not.toContain('secret-path');
    expect(calls.map(({ method }) => method)).toEqual(['getMe', 'getWebhookInfo']);
    expect((await call('POST', '/api/managed-bots/messengers', connectBody({ replaceWebhook: 'wrong.example' }))).status).toBe(409);
    expect(callsOf('deleteWebhook')).toEqual([]);
    expect((await call('GET', '/api/managed-bots/messengers')).json['messengers']).toEqual([]);

    expect((await call('POST', '/api/managed-bots/messengers', connectBody({ replaceWebhook: 'other.example' }))).status).toBe(201);
    expect(callsOf('deleteWebhook')).toEqual([{ drop_pending_updates: false }]);
  });

  it('refuses another account than the checked one', async () => {
    webhook = 'https://other.example/hooks/1';
    const given = { replaceWebhook: 'other.example' };
    expect(await call('POST', '/api/managed-bots/messengers', connectBody({ ...given, installationId: '888000111' }))).toEqual({ status: 409, json: { code: 'checked-other', error: 'Telegram names another account than the one you checked. Nothing was changed. Check again.' } });
    const missing = await call('POST', '/api/managed-bots/messengers', connectBody({ ...given, installationId: undefined }));
    expect([missing.status, missing.json['error']]).toEqual([400, 'installationId must be the account that the check showed. Reload the page and check again.']);
    expect([webhook, callsOf('deleteWebhook')]).toEqual(['https://other.example/hooks/1', []]);
    for (const installationId of [String(BOT_ID), '888000111']) {
      const ref = { provider: 'telegram', installationId } as const;
      expect([await messengerToken(ref), getManagedBotMessenger(ref)]).toEqual([null, null]);
    }
  });

  it('never takes a bot back from a webhook that is set later', async () => {
    await ready();
    webhook = 'https://other.example/hook';
    wakeUp?.();
    await eventually(async () => expect((await call('GET', '/api/managed-bots/messengers')).json['messengers'][0]).toMatchObject({ health: 'webhook-set' }));
    expect(callsOf('deleteWebhook')).toEqual([]);
  });

  it('has the token in no answer, no log line, no record and no error', async () => {
    const consoles = (['log', 'info', 'warn', 'error'] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const bodies: unknown[] = [];
    bodies.push(await call('POST', '/api/managed-bots/messengers/check', { provider: 'telegram', token: TOKEN }));
    await ready();
    answers['sendMessage'] = [() => { throw new TypeError(`fetch failed for https://api.telegram.org/bot${TOKEN}/sendMessage`); }];
    await arrive(update(ADA, '@ops hello'));
    accepted = [];
    bodies.push(await call('POST', '/api/managed-bots/messengers', connectBody({ token: NEW_TOKEN, version: 1 })));
    // The first post fails with the address in its error, and after it the token is refused.
    for (let n = 0; n < 2; n += 1) bodies.push(await call('POST', `/api/managed-bots/messengers/${ID}/test`, { operationId: op() }));
    bodies.push(await call('POST', '/api/managed-bots/messengers', connectBody({ token: `${TOKEN}!` })));
    bodies.push(await call('GET', '/api/managed-bots/messengers'));
    expect(bodies.map((body) => (body as { status: number }).status)).toEqual([200, 400, 503, 400, 400, 200]);
    const db = managedBotRouteDatabase();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'managed_bot_%'").all<{ name: string }>();
    const everything = JSON.stringify([bodies, logs, consoles.map(({ mock }) => mock.calls.map((args) => args.map(String))), tables.map(({ name }) => db.prepare(`SELECT * FROM ${name}`).all())]);
    for (const secret of [TOKEN, NEW_TOKEN]) expect(everything).not.toContain(secret.split(':')[1]);
    expect(redactSensitiveText(`it is ${TOKEN} here`)).toBe('it is [REDACTED_TOKEN] here');
    const file = join(TEST_HOME, 'secrets', 'messengers', `telegram-${BOT_ID}`);
    expect([readFileSync(file, 'utf8'), statSync(file).mode & 0o777]).toEqual([TOKEN, 0o600]);
    for (const spy of consoles) spy.mockRestore();
  });
});

describe('the connection', () => {
  it('belongs to the operator in person', async () => {
    for (const [method, path, body] of [
      ['GET', '/api/managed-bots/messengers', {}], ['POST', '/api/managed-bots/messengers/check', { provider: 'telegram', token: TOKEN }], ['POST', '/api/managed-bots/messengers', connectBody()],
      ['POST', `/api/managed-bots/messengers/${ID}/change`, { version: 1, operationId: op(), action: 'disconnect' }], ['POST', `/api/managed-bots/messengers/${ID}/code`, { for: 'owner' }], ['POST', `/api/managed-bots/messengers/${ID}/test`, { operationId: op() }],
    ] as const) expect((await call(method, path, body, CLI)).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('takes a repeated connect once, and refuses a second one and an old version', async () => {
    const body = connectBody();
    expect((await call('POST', '/api/managed-bots/messengers', body)).json['replayed']).toBe(false);
    expect(await call('POST', '/api/managed-bots/messengers', body)).toMatchObject({ status: 200, json: { replayed: true } });
    expect((await call('POST', '/api/managed-bots/messengers', connectBody())).json['code']).toBe('already-connected');
    expect((await call('POST', '/api/managed-bots/messengers', connectBody({ token: NEW_TOKEN, version: 9 }))).json['code']).toBe('stale-version');
    expect(await call('POST', '/api/managed-bots/messengers', connectBody({ token: NEW_TOKEN, version: 1 }))).toMatchObject({ status: 200, json: { messenger: { version: 2 } } });
    expect(readFileSync(join(TEST_HOME, 'secrets', 'messengers', `telegram-${BOT_ID}`), 'utf8')).toBe(NEW_TOKEN);
  });

  it('sends the test only to the operator', async () => {
    await call('POST', '/api/managed-bots/messengers', connectBody());
    expect((await call('POST', `/api/managed-bots/messengers/${ID}/test`, { operationId: op() })).json['code']).toBe('no-owner');
    messengers.start();
    await link(ADA, 'owner');
    calls = [];
    const body = { operationId: op() };
    expect((await call('POST', `/api/managed-bots/messengers/${ID}/test`, body)).status).toBe(200);
    expect((await call('POST', `/api/managed-bots/messengers/${ID}/test`, body)).status).toBe(200);
    expect(callsOf('sendMessage').map(({ chat_id }) => chat_id)).toEqual([ADA.id]);
  });

  it('ends everything behind it when it is disconnected', async () => {
    await ready();
    await arrive(update(ADA, '@ops a long job'));
    const roomKey = `${BOT_ID}|dm|${ADA.id}|`;
    expect(managedBotRouteOfRoom({ provider: 'telegram', installationId: String(BOT_ID) }, roomKey)).not.toBeNull();
    const room = routeRoomOf('telegram')!;
    const post = { id: 'mbrd_0001', mark: 'm1', title: '**Ops**', body: 'Done.' };
    expect(await room.send({ installationId: String(BOT_ID), roomKey }, post)).toBe('posted');
    expect((await call('POST', `/api/managed-bots/messengers/${ID}/change`, { version: 1, operationId: op(), action: 'disconnect' })).json).toMatchObject({ messenger: { state: 'off' }, next: expect.stringContaining('/revoke') });
    const before = calls.length;
    expect(await room.send({ installationId: String(BOT_ID), roomKey }, { ...post, id: 'mbrd_0002' })).toBe('gone');
    expect(calls).toHaveLength(before);
    expect([listLiveManagedBotGrants(now), stopped]).toEqual([[], [turns()[0]!.id]]);
    expect(() => statSync(join(TEST_HOME, 'secrets', 'messengers', `telegram-${BOT_ID}`))).toThrow('ENOENT');
  });

  it('takes the access away with the person', async () => {
    await ready();
    await link(BOB, 'person');
    await routeTo(DOCS, { requesters: [{ id: '1002', label: 'Bob' }] });
    const { status } = await call('POST', `/api/managed-bots/messengers/${ID}/change`, { version: 1, operationId: op(), action: 'remove-person', person: '1002' });
    expect(status).toBe(200);
    expect(listLiveManagedBotGrants(now).map(({ principal }) => principal.label)).toEqual(['Ada']);
    await arrive(update(BOB, '@docs hello'));
    expect((await gate.feed()).entries).toEqual([]);
  });
});

describe('posts', () => {
  const at = { installationId: String(BOT_ID), roomKey: `${BOT_ID}|dm|${ADA.id}|` };
  const post = { id: 'mbrd_0001', mark: 'm1', title: '**Ops**', body: 'Done.' };

  it('never sends an answer again that got no reply, and says that it is not known', async () => {
    await ready();
    await arrive(update(ADA, '@ops a job'));
    calls = [];
    answers['sendMessage'] = [() => { throw new TypeError('fetch failed'); }];
    const room = routeRoomOf('telegram')!;
    expect(await room.send(at, post)).toBe('unsure');
    expect(await room.send(at, post)).toBe('unsure');
    expect(callsOf('sendMessage')).toHaveLength(1);
  });

  it('waits as long as Telegram says, and sends it after that', async () => {
    await ready();
    await arrive(update(ADA, '@ops a job'));
    calls = [];
    answers['sendMessage'] = [() => refusal(429, 'Too Many Requests: retry after 20', { retry_after: 20 })];
    const room = routeRoomOf('telegram')!;
    expect([await room.send(at, post), await room.send(at, post)]).toEqual(['later', 'later']);
    expect(callsOf('sendMessage')).toHaveLength(1);
    now += 21_000;
    expect([await room.send(at, post), await room.send(at, post)]).toEqual(['posted', 'posted']);
    expect(callsOf('sendMessage')).toHaveLength(2);
  });

  it('tells a file that is too large from one that was refused', async () => {
    const tried = (status: number, description: string): Promise<string> => createTelegramApi(async () => Response.json({ ok: false, description }, { status }))
      .sendDocument(TOKEN, { chat: '1', topic: null, replyTo: null }, { name: 'big.zip', bytes: Buffer.from('x'), words: '' }, new AbortController().signal).then(() => 'sent', (error: { code: string }) => error.code);
    expect([await tried(413, 'Request Entity Too Large'), await tried(400, 'Bad Request: file is too big'), await tried(400, 'Bad Request: chat not found')]).toEqual(['too-large', 'too-large', 'refused']);
  });

  it('brings a file along, and tells what it does not act on', async () => {
    await ready();
    const withFile = update(ADA, '');
    withFile['message'] = { ...withFile['message'], text: undefined, caption: '@ops read this', document: { file_id: 'f1', file_name: 'notes.txt', mime_type: 'text/plain', file_size: 5 } };
    await arrive(withFile, update(ADA, 'pay him', { more: { forward_origin: { type: 'user' } } }), update(ADA, '/start'));
    expect(turns()).toHaveLength(1);
    expect(turns()[0]!.text).toContain('notes.txt');
    expect(said()).toEqual(expect.arrayContaining([MESSENGER_TEXT.forwarded, MESSENGER_TEXT.help]));
  });

  it('formats only what Telegram can show, and keeps the rest as text', () => {
    expect(telegramHtml('## Title\n**bold** `a<b` [x](https://e.example/?a=1&b=2) <i>\n- item\n```ts\nif (a < b) **c**\n```'))
      .toBe('<b>Title</b>\n<b>bold</b> <code>a&lt;b</code> <a href="https://e.example/?a=1&amp;b=2">x</a> &lt;i&gt;\n• item\n<pre>if (a &lt; b) **c**</pre>');
  });
});

describe('the reactions on a message (PAN-8485)', () => {
  it('are one emoji each time, so the second takes the place of the first', async () => {
    await ready();
    const target = { provider: 'telegram', installationId: String(BOT_ID), eventId: 'msg:-100500:77', place: '-100500' };
    await reactionPort.react(target, 'seen');
    await reactionPort.react(target, 'started');
    const expected = (emoji: string) => ({ chat_id: -100500, message_id: 77, reaction: [{ type: 'emoji', emoji }] });
    expect(callsOf('setMessageReaction')).toEqual([expected('👀'), expected('👍')]);
  });

  it('that Telegram refuses post nothing', async () => {
    await ready();
    answers['setMessageReaction'] = [() => refusal(400, 'Bad Request: REACTION_INVALID')];
    await expect(reactionPort.react({ provider: 'telegram', installationId: String(BOT_ID), eventId: 'msg:1001:5', place: '1001' }, 'seen')).rejects.toMatchObject({ code: 'refused' });
    expect(said()).toEqual([]);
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
  const toBob = { installationId: String(BOT_ID), roomKey: `${BOT_ID}|dm|${BOB.id}|` };
  const LINE = 4_242;

  /** Seconds go by at the gate. One jump would count as sleep. */
  async function pass(seconds: number): Promise<void> {
    for (let second = 0; second < seconds; second += 1) {
      now += 1_000;
      await gate.tick();
    }
    await gate.idle();
    await messengers.door.idle();
  }

  /** Bob may ask @docs, and Telegram gives the next message the id `LINE`. */
  async function bobMayAsk(): Promise<void> {
    await ready();
    await link(BOB, 'person');
    expect((await routeTo(DOCS, { requesters: [{ id: String(BOB.id), label: 'Bob' }] })).status).toBe(201);
    calls = [];
    answers['sendMessage'] = [() => json({ message_id: LINE })];
  }

  it('deletes the line of a message that is approved, and says nothing but the answer', async () => {
    await bobMayAsk();
    await arrive(update(BOB, '@docs write it down'));
    await gate.idle();
    expect(said()).toEqual([WAITS]);
    await approve();
    await messengers.door.idle();
    expect(turns()).toHaveLength(1);
    expect(callsOf('deleteMessage')).toEqual([{ chat_id: BOB.id, message_id: LINE }]);
    expect(await routeRoomOf('telegram')!.send(toBob, answer)).toBe('posted');
    expect(said()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });

  it('a message with a countdown gets nothing but the answer', async () => {
    await bobMayAsk();
    await arrive(update(BOB, '@docs write it down'));
    await switchOn();
    await pass(30);
    expect([turns().length, callsOf('deleteMessage').length]).toEqual([1, 1]);
    calls = [];
    await arrive(update(BOB, '@docs and the rest'));
    await pass(30);
    expect(turns()).toHaveLength(2);
    expect(await routeRoomOf('telegram')!.send(toBob, answer)).toBe('posted');
    expect([said(), callsOf('deleteMessage')]).toEqual([[expect.stringContaining('Done.')], []]);
  });

  it('leaves the line of a message that waited for more than 48 hours', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    await bobMayAsk();
    await arrive(update(BOB, '@docs write it down'));
    await gate.idle();
    answers['deleteMessage'] = [() => refusal(400, "Bad Request: message can't be deleted for everyone")];
    await approve();
    await messengers.door.idle();
    expect([turns().length, callsOf('deleteMessage').length]).toEqual([1, 1]);
    expect(await routeRoomOf('telegram')!.send(toBob, answer)).toBe('posted');
    expect(said()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });
});
