/**
 * PAN-8196 WI-2: named bots in Messages on a Mac. The Mac is a fake: a real SQLite file with the tables of Messages, and a stand-in for
 * `osascript` that stores what it is told to send, as Messages does. The rest is real: the database of Overdeck, the approval gate and
 * the routes. No message leaves the machine, and nothing here was ever in somebody's Messages.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { RunProcess } from '../../../../../lib/browser/passwords/run-process.js';
import type { SqliteDatabase } from '../../../../../lib/database/driver.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8196-messages-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);
vi.stubEnv('OVERDECK_INTERNAL_TOKEN', 'pan-8196-test-token');

const auth = vi.hoisted(() => ({ credential: null as unknown }));
vi.mock('../../../routes/dashboard-auth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../routes/dashboard-auth.js')>(),
  resolveRequestCredential: () => auth.credential,
}));

const { openDatabase } = await import('../../../../../lib/database/driver.js');
const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { managedBotRouteDatabase } = await import('../../../../../lib/overdeck/managed-bot-route-records.js');
const { addManagedBotRouteDeliveries } = await import('../../../../../lib/overdeck/managed-bot-route-deliveries.js');
const { putForeignMessagePerson } = await import('../../../../../lib/overdeck/foreign-message-records.js');
const { inManagedBotChatTransaction } = await import('../../../../../lib/overdeck/managed-bot-chat-records.js');
const { getManagedBotMessenger, saveManagedBotMessenger } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { beginManagedBotLocalchatSend, listManagedBotLocalchats } = await import('../../../../../lib/overdeck/managed-bot-localchat-records.js');
const { makeManagedBotMessengersRouteLayer, makeManagedBotRoutesRouteLayer } = await import('../../../routes/managed-bots.js');
const { listLinkedMacs } = await import('../../../routes/fleet-awareness.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { setupManagedBotRoutes } = await import('../routes-setup.js');
const { messengerConnections } = await import('../routes-setup-deps.js');
const { threadManagedBotRoutes } = await import('../routes-thread.js');
const { routeRoomOf } = await import('../routes-rooms.js');
const { setupManagedBotMessengers } = await import('../messengers-setup.js');
const { MESSENGER_TEXT } = await import('../messengers-adapter.js');
const { messagesManagedBotLocalchat, plainMessagesText } = await import('../localchat-messages.js');
const { readAttributedBody } = await import('../localchat-messages-db.js');
const { forgetMessengerAccount, MessengerThreadStore } = await import('../messengers-door.js');
const { makeApprovalGate } = await import('../../approval-gate.js');
const { ChatFiles } = await import('../../chat-files.js');
const { chatReactions } = await import('../../chat-reactions.js');
const { ChatStatusLines } = await import('../../chat-status-line.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const [OPS, DOCS] = ['a', 'b'].map((letter) => `mb_${letter.repeat(32)}`) as [string, string];
const OWNER: DashboardCredential = { kind: 'root-session' };
const ACCOUNT = '5D7A0C11-0000-4000-8000-00000000AAAA';
const ID = ACCOUNT.replaceAll('-', '');
const REF = { provider: 'imessage', installationId: ID } as const;
const [ME, ADA, BOB, EVE] = ['me@example.com', '+15550000001', '+15550000002', '+15550000003'];
const [SELF, WITH_ADA, WITH_EVE, GROUP] = [`iMessage;-;${ME}`, `iMessage;-;${ADA}`, `iMessage;-;${EVE}`, 'iMessage;+;chat0001'];

// ---- the Mac ----

const MESSAGES = join(TEST_HOME, 'Library', 'Messages');
const ATTACHMENTS = join(MESSAGES, 'Attachments');
const CHAT_DB = join(MESSAGES, 'chat.db');
const TABLES = `
  CREATE TABLE message (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0, service TEXT, date INTEGER, is_from_me INTEGER DEFAULT 0, thread_originator_guid TEXT, associated_message_type INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0);
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, service TEXT NOT NULL);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, style INTEGER, service_name TEXT, display_name TEXT, account_login TEXT, last_addressed_handle TEXT);
  CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY AUTOINCREMENT, guid TEXT UNIQUE NOT NULL, filename TEXT, mime_type TEXT, transfer_state INTEGER, transfer_name TEXT, total_bytes INTEGER);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER); CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER); CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);
`;
let mac: SqliteDatabase;
let accounts: string[];
/** Whether macOS lets Overdeck send. */
let mayAutomate: boolean;
/** What `osascript` was told to send: the chat, and the words or the path. */
let sent: { chat: string; what: string }[];
/** The next answers of `osascript` to a send, before the ordinary one. */
let sendAnswers: ((chat: string, what: string) => { code: number | null; stdout: string })[];
/** A busy Mac: `osascript` sends nothing before this. */
let beforeSend: Promise<void> | null;
let counter: number;
let now: number;

/** As Messages archives a text. */
function archived(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  const length = bytes.length < 0x80 ? Buffer.from([bytes.length]) : Buffer.from([0x81, bytes.length & 0xff, bytes.length >> 8]);
  return Buffer.concat([Buffer.from('\x04\x0bstreamtyped\x81\xe8\x03\x84\x01@\x84\x84\x84\x12NSAttributedString\x00\x84\x84\x08NSObject\x00\x85\x92\x84\x84\x84\x08NSString\x01\x94\x84\x01+', 'latin1'), length, bytes, Buffer.from('\x86\x84\x02iI', 'latin1')]);
}
const rowOf = (chat: string): number => mac.prepare('SELECT ROWID AS id FROM chat WHERE guid = ?').get<{ id: number }>(chat)!.id;
function addChat(guid: string, members: string[], name: string | null = null): void {
  const chat = Number(mac.prepare('INSERT INTO chat (guid, style, service_name, display_name, account_login, last_addressed_handle) VALUES (?, ?, ?, ?, ?, ?)').run(guid, guid.includes(';+;') ? 43 : 45, 'iMessage', name, `E:${ME}`, ME).lastInsertRowid);
  for (const member of members) {
    const handle = Number(mac.prepare('INSERT INTO handle (id, service) VALUES (?, ?)').run(member, 'iMessage').lastInsertRowid);
    mac.prepare('INSERT INTO chat_handle_join VALUES (?, ?)').run(chat, handle);
  }
}
interface Words { own?: boolean; from?: string; service?: string; origin?: string; at?: number; kind?: number; file?: { path: string; name: string; state?: number }; isPlain?: boolean }
/** Messages stores a message. Gives its id. */
function store(chat: string, text: string | null, { own = false, from, service = 'iMessage', origin, at = now, kind = 0, file, isPlain = true }: Words = {}): string {
  const guid = `MSG-${++counter}`;
  const handle = from === undefined ? 0 : mac.prepare('SELECT h.ROWID AS id FROM handle h JOIN chat_handle_join j ON j.handle_id = h.ROWID WHERE h.id = ? AND j.chat_id = ?').get<{ id: number }>(from, rowOf(chat))!.id;
  const row = mac.prepare('INSERT INTO message (guid, text, attributedBody, handle_id, service, date, is_from_me, thread_originator_guid, associated_message_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(guid, isPlain ? text : null, text === null ? null : archived(text), handle, service, BigInt(at - Date.UTC(2001, 0, 1)) * 1_000_000n, own ? 1 : 0, origin ?? null, kind).lastInsertRowid;
  if (file) {
    const id = mac.prepare('INSERT INTO attachment (guid, filename, mime_type, transfer_state, transfer_name, total_bytes) VALUES (?, ?, ?, ?, ?, ?)').run(`at_0_${guid}`, file.path, 'text/plain', file.state ?? 5, file.name, 15).lastInsertRowid;
    mac.prepare('INSERT INTO message_attachment_join VALUES (?, ?)').run(row, id);
  }
  mac.prepare('INSERT INTO chat_message_join VALUES (?, ?)').run(rowOf(chat), row);
  return guid;
}
/** Messages shows what it sent as a message of its account. To oneself it comes a second time, as if from somebody else. */
function deliver(chat: string, what: string, file: boolean): void {
  const words = { own: true, ...(file ? { file: { path: what, name: what.split('/').at(-1)! } } : { isPlain: false }) };
  store(chat, file ? '\ufffc' : what, words);
  if (chat === SELF) store(chat, file ? '\ufffc' : what, { ...words, own: false, from: ME });
}
const osascript: RunProcess = async (command, args, stdin) => {
  expect([command, args]).toEqual(['/usr/bin/osascript', ['-']]);
  if (!mayAutomate) return { code: 0, stdout: 'error -1743\n' };
  const source = stdin.toString('utf8');
  if (source.includes('every account')) return { code: 0, stdout: `ok\n${accounts.join('\n')}\n` };
  const read = (literal: string): string => literal.replace(/\\(.)/gs, '$1');
  const [, isFile, what, chat] = /set what to (POSIX file )?"((?:[^"\\]|\\.)*)"\ntell application "Messages" to send what to chat id "((?:[^"\\]|\\.)*)"/s.exec(source)!;
  await beforeSend;
  sent.push({ chat: read(chat!), what: read(what!) });
  const special = sendAnswers.shift();
  if (special) return special(read(chat!), read(what!));
  deliver(read(chat!), read(what!), isFile !== undefined);
  return { code: 0, stdout: 'ok\n' };
};

// ---- Overdeck ----

let logs: string[];
let platform: NodeJS.Platform;
let macs: { environmentId: string; label: string }[];
let messages: ReturnType<typeof messagesManagedBotLocalchat>;
let gate: ReturnType<typeof makeApprovalGate>;
const op = (): string => `operation-${++counter}`;

const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: () => null, messageOrigin: () => null });
const routes = threadManagedBotRoutes(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE }, async () => undefined);

/** As after a start of the server: nothing but the files and the database is left from before. */
function makeMessages(): void {
  gate = makeApprovalGate({ showFirst: () => true, saveShowFirst: async () => undefined, now: () => now, newId: () => `m-${++counter}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { logs.push(line); } });
  messages = messagesManagedBotLocalchat({
    platform, home: TEST_HOME, run: osascript, gate, status: new ChatStatusLines({ now: () => now }), store: new MessengerThreadStore('imessage'), files: new ChatFiles(), routes: () => routes, selfId: async () => HERE, pairedMacs: async () => macs, noteEvent: async () => undefined, pollMs: 5,
    now: () => now, log: (line) => { logs.push(line); },
  });
}

async function call(method: string, path: string, body: unknown = {}): Promise<{ status: number; json: Record<string, any> }> {
  auth.credential = OWNER;
  const stopMessage = async (): Promise<void> => undefined;
  const layer = path.includes('/messengers')
    ? makeManagedBotMessengersRouteLayer(setupManagedBotMessengers(admission, { adapters: [messages], now: () => now, host: async () => ({ id: HERE, label: 'Studio Mac' }), stopMessage, forgetWaiting: (ref) => forgetMessengerAccount(gate, ref) }))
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
const messenger = () => getManagedBotMessenger(REF)!;
/** Overdeck is past everything that Messages has, also what it sent itself meanwhile. */
async function settled(): Promise<void> {
  const caughtUp = (): void => expect((JSON.parse(messenger().cursor ?? '{}') as { row?: number }).row).toBe(mac.prepare('SELECT MAX(ROWID) AS row FROM message').get<{ row: number }>()!.row);
  for (let quiet = 0; quiet < 2; quiet++) {
    await until(caughtUp);
    await messages.door.idle();
  }
  await until(caughtUp);
}

interface Turn { chat: string; bot: string; who: string; text: string }
function turns(): Turn[] {
  inManagedBotChatTransaction(() => undefined);
  return managedBotRouteDatabase().prepare('SELECT chat_id AS chat, bot_id AS bot, author_id AS who, text FROM managed_bot_chat_messages ORDER BY seq').all<Turn>();
}
const connect = (mode: 'self' | 'separate', more: object = {}): ReturnType<typeof call> => call('POST', '/api/managed-bots/messengers', { provider: 'imessage', token: `consent:${mode}`, installationId: ID, replaceWebhook: null, version: null, operationId: op(), ...more });
const routeTo = (botId: string, who: string): ReturnType<typeof call> => call('POST', `/api/managed-bots/${botId}/routes`, {
  provider: 'imessage', installationId: ID, places: [], anywhere: true, projectKey: 'overdeck', identity: null, requesters: [{ id: who, label: who }], operationId: op(),
});
async function codeFor(purpose: 'owner' | 'person'): Promise<string> {
  return (await call('POST', `/api/managed-bots/messengers/imessage:${ID}/code`, { for: purpose })).json['code'] as string;
}

/** Connected, one person is linked, and @ops answers them. */
async function ready(mode: 'self' | 'separate'): Promise<void> {
  expect((await connect(mode)).status).toBe(201);
  messages.start();
  await until(() => expect(messenger().health).toBe('receiving'));
  const [chat, words, who] = mode === 'self' ? [SELF, { own: true }, ME] as const : [WITH_ADA, { from: ADA }, ADA] as const;
  store(chat, `link ${await codeFor('owner')}`, words);
  await until(() => expect(messenger().owner?.id).toBe(who));
  await settled();
  expect((await routeTo(OPS, who)).status).toBe(201);
  sent = [];
}
const answer = { id: 'mbrd_1', mark: 'm', title: '**Ops**', body: 'Done.' };
const roomOf = (chat: string) => ({ installationId: ID, roomKey: `${ID}|${chat.includes(';+;') ? 'group' : 'dm'}|${chat}|` });
const room = () => routeRoomOf('imessage')!;

beforeEach(() => {
  [now, counter, logs, sent, sendAnswers, beforeSend, accounts, mayAutomate, platform, macs] = [T0, 0, [], [], [], null, [ACCOUNT], true, 'darwin', []];
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  for (const folder of ['integrations', 'secrets', 'chat-files', 'Library']) rmSync(join(TEST_HOME, folder), { recursive: true, force: true });
  mkdirSync(ATTACHMENTS, { recursive: true });
  mac = openDatabase(CHAT_DB);
  mac.exec(TABLES);
  addChat(SELF, [ME]);
  addChat(WITH_ADA, [ADA]);
  addChat(WITH_EVE, [EVE]);
  addChat(GROUP, [ADA, BOB], 'Planning');
  store(WITH_EVE, 'an old secret of Eve', { from: EVE });
  for (const [id, handle] of [[OPS, 'ops'], [DOCS, 'docs']] as const) {
    insertManagedBot({
      id, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Studio Mac', hostIsLocal: true, handle, name: handle[0]!.toUpperCase() + handle.slice(1), purpose: '', avatar: 'bot',
      runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
    }, { id: op(), fingerprint: handle }, T0);
  }
  makeMessages();
});
afterEach(async () => {
  await messages.stop();
  mac.close();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('messages.ac1', () => {
  it('brings a file and the next message of a person into the same chat, and the answer back to it', async () => {
    await ready('separate');
    writeFileSync(join(ATTACHMENTS, 'plan.txt'), 'the secret plan');
    store(WITH_ADA, '\ufffc@ops read this', { from: ADA, file: { path: '~/Library/Messages/Attachments/plan.txt', name: 'plan.txt' } });
    await settled();
    store(WITH_ADA, 'and now the other one', { from: ADA, isPlain: false });
    await settled();
    const [first, next] = turns();
    expect(first!.text).toMatch(/1 file: plan\.txt[\s\S]*@ops read this/);
    expect(next!.text).toContain('and now the other one');
    expect([next!.chat, next!.who, turns().length]).toEqual([first!.chat, `imessage/${ID}/${ADA}`, 2]);
    expect(managedBotRouteDatabase().prepare('SELECT chat_id AS chat FROM managed_bot_chat_files').all<{ chat: string }>()).toEqual([{ chat: first!.chat }]);

    expect(await room().send(roomOf(WITH_ADA), answer)).toBe('posted');
    expect(await room().sendFile(roomOf(WITH_ADA), { id: 'mbrd_2', mark: 'm', title: 'A file', name: 'report.pdf', bytes: Buffer.from('the report') })).toBe('posted');
    expect(new Set(sent.map(({ chat }) => chat))).toEqual(new Set([WITH_ADA]));
    const path = sent.at(-1)!.what;
    expect([path.startsWith(join(ATTACHMENTS, 'overdeck')), path.endsWith('/report.pdf'), readFileSync(path, 'utf8')]).toEqual([true, true, 'the report']);
  });

  it('starts nothing with its own answers in the chat with oneself', async () => {
    await ready('self');
    store(SELF, '@ops what changed', { own: true });
    store(SELF, '@ops what changed', { from: ME });
    await settled();
    expect(turns()).toHaveLength(1);
    expect(await room().send(roomOf(SELF), { ...answer, body: 'Ask @ops "why"\\ and   then @docs.' })).toBe('posted');
    expect(await room().sendFile(roomOf(SELF), { id: 'mbrd_2', mark: 'm', title: 'A file', name: 'a.txt', bytes: Buffer.from('x') })).toBe('posted');
    await settled();
    expect(turns()).toHaveLength(1);
    store(SELF, 'thanks, go on', { own: true });
    await settled();
    expect(turns()).toHaveLength(2);
  });

  it('knows its own message after a break, and also when Messages changed the words', async () => {
    await ready('self');
    store(SELF, '@ops what changed', { own: true });
    await settled();
    // Messages sent it, but the script never said so, and then Overdeck was started again.
    sendAnswers = [(chat) => { deliver(chat, '@ops other words', false); return { code: null, stdout: '' }; }];
    expect(await room().send(roomOf(SELF), answer)).toBe('unsure');
    await messages.stop();
    makeMessages();
    messages.start();
    await until(() => expect(messenger().health).toBe('receiving'));
    now += 31_000;
    await settled();
    expect(turns()).toHaveLength(1);
    expect(messenger().skipped).toBe(1);
    store(SELF, 'still here', { own: true });
    await settled();
    expect(turns()).toHaveLength(2);
  });

  it('takes nothing that the account of the bot writes itself on a Mac with one for it alone', async () => {
    await ready('separate');
    store(WITH_ADA, '@ops from the keyboard of the Mac', { own: true });
    await settled();
    expect(turns()).toEqual([]);
  });
});

describe('files that went out', () => {
  const STAGED = join(ATTACHMENTS, 'overdeck');
  const file = { id: 'mbrd_2', mark: 'm', title: 'A file', name: 'report.pdf', bytes: Buffer.from('the report') };
  const DAY = 86_400_000;
  /** An entry that went out more than a day ago. */
  function old(name: string): string {
    const path = join(STAGED, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'old.pdf'), 'old');
    utimesSync(path, (T0 - DAY - 1_000) / 1_000, (T0 - DAY - 1_000) / 1_000);
    return path;
  }

  it('deletes files after a day without another send', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      await ready('separate');
      store(WITH_ADA, '@ops a job', { from: ADA });
      await settled();
      expect(await room().sendFile(roomOf(WITH_ADA), file)).toBe('posted');
      const folder = dirname(sent.at(-1)!.what);
      utimesSync(folder, T0 / 1_000, T0 / 1_000);
      const young = old('young');
      utimesSync(young, (T0 + DAY) / 1_000, (T0 + DAY) / 1_000);
      now = T0 + DAY + 1_000;
      vi.advanceTimersByTime(3_600_000);
      await eventually(() => expect(existsSync(folder)).toBe(false), { pauseMs: 5, advanceFakeTimers: false });
      expect([existsSync(young), sent.filter(({ what }) => what.endsWith('.pdf')).length]).toEqual([true, 1]);
      await messages.stop();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('goes on when a file is gone already, or cannot be deleted', async () => {
    const others = ['a', 'z'].map(old);
    // Both are in the list of the folder. Of the first one nothing is left, and the second one leads to itself.
    symlinkSync(join(STAGED, 'nowhere'), join(STAGED, 'gone'));
    symlinkSync(join(STAGED, 'private-name'), join(STAGED, 'private-name'));
    await ready('separate');
    await until(() => expect(others.map((path) => existsSync(path))).toEqual([false, false]));
    await until(() => expect(logs.filter((line) => line.includes('staged'))).toEqual(['[imessage-bot] staged_not_deleted']));
    store(WITH_ADA, '@ops a job', { from: ADA });
    await settled();
    expect(await room().sendFile(roomOf(WITH_ADA), file)).toBe('posted');
  });
});

describe('a send without a receipt', () => {
  /** Nobody can say whether it went out, and Messages shows nothing. */
  async function lost(mode: 'self' | 'separate'): Promise<string> {
    await ready(mode);
    store(...(mode === 'self' ? [SELF, '@ops a job', { own: true }] as const : [WITH_ADA, '@ops a job', { from: ADA }] as const));
    await settled();
    sendAnswers = [() => ({ code: null, stdout: '' })];
    expect(await room().send(roomOf(mode === 'self' ? SELF : WITH_ADA), answer)).toBe('unsure');
    return sent.at(-1)!.what;
  }

  it('a later send with the same words is posted', async () => {
    const words = await lost('separate');
    now += 60_000;
    expect(await room().send(roomOf(WITH_ADA), { ...answer, id: 'mbrd_2' })).toBe('posted');
    expect(sent.slice(-2).map(({ what }) => what)).toEqual([words, words]);
  });

  it.each([[9, 1], [11, 2]])("the operator's own words count again after 10 minutes: %i minutes, %i turns", async (minutes, count) => {
    const words = await lost('self');
    now += minutes * 60_000;
    store(SELF, words, { own: true });
    await settled();
    expect(turns()).toHaveLength(count);
  });
});

describe('a new yes', () => {
  const sql = (statement: string): void => { managedBotRouteDatabase().prepare(statement).run(); };

  it('another Mac starts at its newest message, and still knows its open sends', async () => {
    await ready('self');
    await messages.stop();
    // Made on a Mac with fewer messages, and a send on it that got no receipt.
    sql("UPDATE managed_bot_messengers SET host_id = 'another', cursor = '{\"row\":1}'");
    beginManagedBotLocalchatSend(REF, SELF, 9_999, 'from the old Mac', now);
    store(SELF, '@ops from before', { own: true });
    expect((await connect('self', { version: messenger().version })).status).toBe(200);
    expect(messenger()).toMatchObject({ cursor: null, hostId: HERE });
    messages.start();
    await settled();
    store(SELF, 'from the old Mac', { own: true });
    await settled();
    expect(turns()).toEqual([]);
    store(SELF, '@ops from now on', { own: true });
    await settled();
    expect(turns()).toHaveLength(1);
  });

  it('the same Mac goes on where it was, and so does another service on another computer', async () => {
    await ready('separate');
    await messages.stop();
    store(WITH_ADA, '@ops while nobody looked', { from: ADA });
    const { cursor, version } = messenger();
    expect((await connect('separate', { version })).status).toBe(200);
    expect(messenger().cursor).toBe(cursor);
    messages.start();
    await settled();
    expect(turns()).toHaveLength(1);

    const telegram = { provider: 'telegram', installationId: '777000111', username: '@helper_bot', name: 'Helper', link: '', checks: [], binding: null } as const;
    saveManagedBotMessenger(telegram, { id: 'another', label: 'Old' }, null, { id: op(), fingerprint: 'a' }, now);
    sql("UPDATE managed_bot_messengers SET cursor = '{\"offset\":7}' WHERE provider = 'telegram'");
    saveManagedBotMessenger(telegram, { id: HERE, label: 'New' }, 1, { id: op(), fingerprint: 'b' }, now);
    expect(getManagedBotMessenger(telegram)).toMatchObject({ hostId: HERE, cursor: '{"offset":7}' });
  });
});

describe('messages.ac2', () => {
  it.each([
    ['the permission to read', () => renameSync(CHAT_DB, `${CHAT_DB}.away`), () => renameSync(`${CHAT_DB}.away`, CHAT_DB), 'permission-missing'],
    ['the permission to send', () => { mayAutomate = false; }, () => { mayAutomate = true; }, 'permission-missing'],
    ['the account', () => { accounts = ['99999999-0000-4000-8000-00000000BBBB']; }, () => { accounts = [ACCOUNT]; }, 'account-changed'],
    ['the sign-in', () => { accounts = []; }, () => { accounts = [ACCOUNT]; }, 'account-changed'],
  ] as const)('sends and takes nothing when %s is gone', async (_what, takeAway, giveBack, health) => {
    await ready('separate');
    store(WITH_ADA, '@ops a job', { from: ADA });
    await settled();
    sent = [];
    takeAway();
    now += 31_000;
    await until(() => expect(messenger().health).toBe(health));
    expect(await room().send(roomOf(WITH_ADA), answer)).toBe('offline');
    expect([sent, turns().length]).toEqual([[], 1]);
    giveBack();
    store(WITH_ADA, '@ops while it was gone', { from: ADA });
    messages.wake(REF);
    await until(() => expect(messenger().health).toBe('receiving'));
    await settled();
    expect(turns()).toHaveLength(2);
  });

  it('lets nothing through that waited for the operator when the account changed meanwhile', async () => {
    await ready('separate');
    store(GROUP, `link ${await codeFor('person')}`, { from: BOB });
    await settled();
    expect((await routeTo(DOCS, BOB)).status).toBe(201);
    store(GROUP, '@docs look at it', { from: BOB });
    await settled();
    const [entry] = (await gate.feed()).entries;
    expect(entry).toMatchObject({ service: 'imessage', text: '@docs look at it', placeLabel: 'Planning' });
    accounts = ['99999999-0000-4000-8000-00000000BBBB'];
    expect((await gate.approve(OWNER, entry!.id, { revision: entry!.revision })).status).not.toBe(200);
    await gate.idle();
    expect(turns()).toEqual([]);
  });

  it('says on another computer that it needs a Mac, and names the linked ones', async () => {
    platform = 'linux';
    makeMessages();
    const check = (): ReturnType<typeof call> => call('POST', '/api/managed-bots/messengers/check', { provider: 'imessage', token: 'consent:self' });
    expect(await check()).toMatchObject({ status: 409, json: { code: 'unsupported-host', macs: [], error: expect.stringContaining('Link a Mac') as string } });
    macs = [{ environmentId: HERE, label: 'Studio Mac' }];
    expect(await check()).toMatchObject({ status: 409, json: { code: 'unsupported-host', macs, error: expect.stringContaining('Open Overdeck on Studio Mac') as string } });
    expect((await connect('self')).status).toBe(409);
    expect(getManagedBotMessenger(REF)).toBeNull();
  });

  it('counts only linked machines as a Mac that say so themselves', async () => {
    const links = ['mac', 'pc', 'silent', 'off'].map((id) => ({ id, environmentId: `env-${id}`, label: id, revokedAt: null }) as never);
    const found = await listLinkedMacs({
      links: async () => links, status: (id: string) => ({ state: id === 'off' ? 'offline' : 'online' }) as never,
      search: async (environmentId, path) => {
        expect(path).toBe('/api/environment');
        if (environmentId === 'env-silent') throw new Error('no answer');
        return { status: 200, json: { platform: { os: environmentId === 'env-mac' ? 'darwin' : 'win32' } } };
      },
    });
    expect(found).toEqual([{ environmentId: 'env-mac', label: 'mac' }]);
  });
});

describe('which chats count', () => {
  it('reads no words of other chats into anything', async () => {
    await ready('separate');
    store(WITH_EVE, '@ops a new secret of Eve', { from: EVE });
    await settled();
    expect([turns(), sent, (await gate.feed()).entries]).toEqual([[], [], []]);
    expect(logs.join('\n')).not.toContain('secret');
    expect(readFileSync(join(TEST_HOME, 'overdeck.db')).includes('secret of Eve')).toBe(false);
  });

  it('links a code once, only over iMessage, and with oneself only in the own chat', async () => {
    expect((await connect('self')).status).toBe(201);
    messages.start();
    await until(() => expect(messenger().health).toBe('receiving'));
    const code = await codeFor('owner');
    store(WITH_EVE, `link ${code}`, { own: true });
    store(SELF, `link ${code}`, { own: true, service: 'SMS' });
    await settled();
    expect([messenger().owner, listManagedBotLocalchats(REF), sent]).toEqual([null, [], []]);
    store(SELF, code, { own: true });
    await until(() => expect(sent).toEqual([{ chat: SELF, what: MESSENGER_TEXT.linkedOwner }]));
    expect(listManagedBotLocalchats(REF)).toEqual([{ chat: SELF, members: [ME], isDirect: true }]);
    await settled();
    store(SELF, `link ${code}`, { own: true });
    await settled();
    expect(messenger().owner?.id).toBe(ME);
  });

  it('is not idle while the greeting after a code is still on its way', async () => {
    expect((await connect('separate')).status).toBe(201);
    messages.start();
    await until(() => expect(messenger().health).toBe('receiving'));
    let send = (): void => undefined;
    beforeSend = new Promise((resolve) => { send = resolve; });
    store(WITH_ADA, `link ${await codeFor('owner')}`, { from: ADA });
    await until(() => expect(messenger().owner?.id).toBe(ADA));
    let isIdle = false;
    const idle = messages.door.idle().then(() => { isIdle = true; });
    await new Promise((resolve) => { setImmediate(resolve); });
    expect([isIdle, sent]).toEqual([false, []]);
    send();
    await idle;
    expect(sent).toEqual([{ chat: WITH_ADA, what: MESSENGER_TEXT.linkedOwner }]);
  });

  it('does not take a code that is too old', async () => {
    expect((await connect('separate')).status).toBe(201);
    messages.start();
    await until(() => expect(messenger().health).toBe('receiving'));
    const code = await codeFor('owner');
    now += 8 * 86_400_000;
    store(WITH_ADA, `link ${code}`, { from: ADA });
    await settled();
    expect(listManagedBotLocalchats(REF)).toEqual([]);
  });

  it('sends nothing into a group that somebody joined since', async () => {
    await ready('separate');
    store(GROUP, `link ${await codeFor('person')}`, { from: ADA });
    await settled();
    store(GROUP, '@ops hello', { from: ADA });
    await settled();
    expect(turns()).toHaveLength(1);
    sent = [];
    const eve = Number(mac.prepare('INSERT INTO handle (id, service) VALUES (?, ?)').run(EVE, 'iMessage').lastInsertRowid);
    mac.prepare('INSERT INTO chat_handle_join VALUES (?, ?)').run(rowOf(GROUP), eve);
    expect(await room().send(roomOf(GROUP), answer)).toBe('refused');
    store(GROUP, '@ops and now', { from: ADA });
    await settled();
    expect([sent, turns().length, listManagedBotLocalchats(REF).map(({ chat }) => chat)]).toEqual([[], 1, [WITH_ADA]]);
  });

  it('hears in a group only what begins with a name or replies to a bot, and nobody who is not on the list', async () => {
    await ready('separate');
    store(GROUP, `link ${await codeFor('person')}`, { from: ADA });
    await settled();
    store(GROUP, 'lunch?', { from: ADA });
    store(GROUP, '@ops let me in', { from: BOB });
    store(GROUP, '@ops loved it', { from: ADA, kind: 2000 });
    await settled();
    expect(turns()).toEqual([]);
    store(GROUP, '@ops what is new', { from: ADA });
    await settled();
    await until(() => expect(sent.at(-1)?.chat).toBe(GROUP));
    const own = mac.prepare('SELECT guid FROM message WHERE is_from_me = 1 ORDER BY ROWID DESC LIMIT 1').get<{ guid: string }>()!.guid;
    store(GROUP, 'and before that?', { from: ADA, origin: own });
    await settled();
    expect(turns().map(({ text }) => /what is new|before that/.exec(text)?.[0])).toEqual(['what is new', 'before that']);
  });

  it('takes only files from the folder of Messages', async () => {
    await ready('separate');
    writeFileSync(join(TEST_HOME, 'private.txt'), 'not for bots');
    symlinkSync(join(TEST_HOME, 'private.txt'), join(ATTACHMENTS, 'link.txt'));
    for (const path of [join(ATTACHMENTS, 'link.txt'), join(ATTACHMENTS, '..', '..', '..', 'private.txt')]) store(WITH_ADA, '@ops read it', { from: ADA, file: { path, name: 'x.txt' } });
    await settled();
    expect(turns()).toHaveLength(2);
    expect(managedBotRouteDatabase().prepare('SELECT COUNT(*) AS n FROM managed_bot_chat_files').get<{ n: number }>()!.n).toBe(0);
  });

  it('begins with what comes after the connection, and leaves old messages alone', async () => {
    store(WITH_ADA, '@ops from before', { from: ADA });
    await ready('separate');
    store(WITH_ADA, '@ops an hour ago', { from: ADA, at: now - 3_600_000 });
    await settled();
    expect([turns(), messenger().skipped]).toEqual([[], 1]);
  });
});

describe('the setup', () => {
  it('refuses another account than the checked one', async () => {
    const { json } = await call('POST', '/api/managed-bots/messengers/check', { provider: 'imessage', token: 'consent:self' });
    expect(json['installationId']).toBe(ID);
    // Somebody signed this Mac in to another Apple account after the check.
    accounts = ['99999999-0000-4000-8000-00000000BBBB'];
    expect(await connect('self')).toMatchObject({ status: 409, json: { code: 'checked-other', error: 'Messages names another account than the one you checked. Nothing was changed. Check again.' } });
    expect((await call('GET', '/api/managed-bots/messengers')).json['messengers']).toEqual([]);
  });

  it('shows the account and both permissions before it stores anything, and sends the test only to the operator', async () => {
    const { json } = await call('POST', '/api/managed-bots/messengers/check', { provider: 'imessage', token: 'consent:separate' });
    expect(json).toMatchObject({ installationId: ID, username: ME, hostLabel: 'Studio Mac', binding: { mode: 'separate', account: { id: ID, label: ME } } });
    expect(getManagedBotMessenger(REF)).toBeNull();
    await ready('separate');
    expect((await call('POST', `/api/managed-bots/messengers/imessage:${ID}/test`, { operationId: op() })).json).toEqual({ test: { sentTo: ADA, as: `imessage:${ID}`, from: 'Studio Mac' } });
    expect(sent.map(({ chat }) => chat)).toEqual([WITH_ADA]);
  });

  it('sends no test from another computer than the one that receives', async () => {
    await ready('separate');
    managedBotRouteDatabase().prepare("UPDATE managed_bot_messengers SET host_id = 'another', host_label = 'Old Mac'").run();
    expect(await call('POST', `/api/managed-bots/messengers/imessage:${ID}/test`, { operationId: op() })).toMatchObject({ status: 409, json: { code: 'host-missing', error: 'Old Mac receives for this bot, and this is Studio Mac. Reconnect it here first.' } });
    expect(sent).toEqual([]);
  });

  it('says which permission is missing, and takes no other yes', async () => {
    const check = (token = 'consent:self'): ReturnType<typeof call> => call('POST', '/api/managed-bots/messengers/check', { provider: 'imessage', token });
    expect(await check('yes')).toMatchObject({ status: 400, json: { code: 'bad-token' } });
    mayAutomate = false;
    expect(await check()).toMatchObject({ status: 409, json: { code: 'missing-permission', error: expect.stringContaining('Automation') as string } });
    mayAutomate = true;
    chmodSync(CHAT_DB, 0o000);
    const refused = await check();
    chmodSync(CHAT_DB, 0o600);
    expect(refused).toMatchObject({ status: 409, json: { code: 'missing-permission', error: expect.stringContaining('Full Disk Access') as string } });
  });

  it('does not change from one way to the other without a new beginning', async () => {
    await ready('separate');
    expect(await connect('self', { version: messenger().version })).toMatchObject({ status: 409, json: { code: 'other-account' } });
  });

  it('forgets the chats and what it sent when the operator disconnects', async () => {
    await ready('separate');
    expect((await call('POST', `/api/managed-bots/messengers/imessage:${ID}/change`, { action: 'disconnect', version: messenger().version, operationId: op() })).status).toBe(200);
    expect(listManagedBotLocalchats(REF)).toEqual([]);
    expect(managedBotRouteDatabase().prepare('SELECT COUNT(*) AS n FROM managed_bot_messenger_sends').get<{ n: number }>()!.n).toBe(0);
    sent = [];
    store(WITH_ADA, '@ops anybody there', { from: ADA });
    expect(await room().send(roomOf(WITH_ADA), answer)).not.toBe('posted');
    expect([sent, turns()]).toEqual([[], []]);
  });

  it('keeps who wrote and when, and no words and no way through, of what waited when the operator disconnected', async () => {
    await ready('separate');
    store(GROUP, `link ${await codeFor('person')}`, { from: BOB });
    await settled();
    await routeTo(DOCS, BOB);
    store(WITH_ADA, '@ops a job', { from: ADA });
    store(GROUP, '@docs the plum words', { from: BOB });
    await settled();
    const db = managedBotRouteDatabase();
    const [turn] = db.prepare('SELECT id FROM managed_bot_route_turns').all<{ id: string }>();
    addManagedBotRouteDeliveries(turn!, null, [{ artifact: 'late', kind: 'text', content: 'the plum answer' }], now + 3_600_000);
    const [entry] = (await gate.feed()).entries;
    expect(entry!.text).toBe('@docs the plum words');
    putForeignMessagePerson({ id: 'rule', door: 'imessage', account: ID, writerId: BOB, writerName: BOB, seconds: 60, sinceMs: now });
    putForeignMessagePerson({ id: 'other', door: 'telegram', account: ID, writerId: BOB, writerName: BOB, seconds: 60, sinceMs: now });

    await call('POST', `/api/managed-bots/messengers/imessage:${ID}/change`, { action: 'disconnect', version: messenger().version, operationId: op() });
    const { entries, decided, people } = await gate.feed();
    expect([entries, people.map(({ id }) => id)]).toEqual([[], ['other']]);
    expect(decided).toMatchObject([{ id: entry!.id, status: 'disconnected', text: '', writerId: BOB, placeLabel: 'Planning' }]);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    for (const { name } of tables) expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain('plum');
    expect(db.prepare("SELECT state, code FROM managed_bot_route_deliveries WHERE artifact = 'late'").get()).toEqual({ state: 'blocked', code: 'route-off' });

    now += 1000;
    await connect('separate', { version: null });
    store(GROUP, `link ${await codeFor('person')}`, { from: BOB });
    await settled();
    await routeTo(DOCS, BOB);
    expect((await gate.approve(OWNER, entry!.id, { revision: entry!.revision })).status).toBe(409);
    await settled();
    expect(turns().filter(({ bot }) => bot === DOCS)).toEqual([]);
  });
});

describe('the words', () => {
  it('reads what Messages archived, short and long, and nothing from something else', () => {
    for (const text of ['hi', 'ä+"ö"', 'word '.repeat(100)]) expect(readAttributedBody(archived(text))).toBe(text);
    for (const body of [Buffer.from('nothing'), archived('cut off here').subarray(0, -12)]) expect(readAttributedBody(body)).toBeNull();
  });

  it('writes no signs of Markdown', () => {
    expect(plainMessagesText('# Title\n**Done**: see [the log](https://example.com/a) and https://example.com')).toBe('Title\nDone: see the log (https://example.com/a) and https://example.com');
  });
});

describe('the reactions on a message (PAN-8485)', () => {
  it('do not exist in Messages, and the bot still gets what a person writes', async () => {
    const register = vi.spyOn(chatReactions, 'register');
    await ready('separate');
    store(WITH_ADA, '@ops hello', { from: ADA });
    await settled();
    expect(turns()).toHaveLength(1);
    expect(register).not.toHaveBeenCalled();
    register.mockRestore();
  });
});

describe('the normal course (PAN-8484)', () => {
  const WAITS = expect.stringContaining("approval. No model has read it.") as string;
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
  const words = (): string[] => sent.map(({ what }) => what);

  /** Seconds go by at the gate. One jump would count as sleep. */
  async function pass(seconds: number): Promise<void> {
    for (let second = 0; second < seconds; second += 1) {
      now += 1_000;
      await gate.tick();
    }
    await gate.idle();
    await settled();
  }

  async function bobAsked(): Promise<void> {
    await ready('separate');
    store(GROUP, `link ${await codeFor('person')}`, { from: BOB });
    await settled();
    expect((await routeTo(DOCS, BOB)).status).toBe(201);
    sent = [];
    store(GROUP, '@docs look at it', { from: BOB });
    await settled();
    await gate.idle();
    expect(words()).toEqual([WAITS]);
  }
  const threads = (): string[] => Object.keys((JSON.parse(readFileSync(join(TEST_HOME, 'integrations', 'imessage-threads.json'), 'utf8')) as { records: object }).records);

  it('leaves the line of a message that is approved, and says nothing but the answer', async () => {
    await bobAsked();
    await approve();
    await settled();
    expect(turns()).toHaveLength(1);
    expect(words()).toEqual([WAITS]);
    const roomKey = threads().find((key) => key.includes(GROUP))!;
    expect(await room().send({ installationId: ID, roomKey }, answer)).toBe('posted');
    expect(words()).toEqual([WAITS, expect.stringContaining('Done.')]);
  });

  it('a message with a countdown gets nothing but the answer', async () => {
    await bobAsked();
    await switchOn();
    await pass(30);
    expect(turns()).toHaveLength(1);
    sent = [];
    store(GROUP, '@docs and the rest', { from: BOB });
    await settled();
    await pass(30);
    expect(turns()).toHaveLength(2);
    const roomKey = threads().find((key) => key.includes(GROUP))!;
    expect(await room().send({ installationId: ID, roomKey }, answer)).toBe('posted');
    expect(words()).toEqual([expect.stringContaining('Done.')]);
  });
});
