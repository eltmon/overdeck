/**
 * PAN-8405: a disconnect leaves no words and no files of what waited, whatever else happens at that moment. The database, the approval
 * gate, the routes, the token file and the setup are real. The service behind the door is made up; no request leaves the machine.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../../tests/helpers/eventually.js';
import type { DashboardCredential } from '../../../routes/dashboard-auth.js';
import type { ApprovalGate } from '../../approval-gate.js';
import type { MessengerAdapter } from '../messengers-adapter.js';
import type { MessengerMessage } from '../messengers-door.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8405-disconnect-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { insertManagedBot } = await import('../../../../../lib/overdeck/managed-bot-records.js');
const { managedBotRouteDatabase } = await import('../../../../../lib/overdeck/managed-bot-route-records.js');
const { getManagedBotMessenger, makeManagedBotMessengerCode, saveManagedBotMessenger, useManagedBotMessengerCode } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { writeMessengerToken } = await import('../../../../../lib/overdeck/managed-bot-messenger-secrets.js');
const { admissionManagedBotAuthority } = await import('../authority-admission.js');
const { defaultManagedBotChatsDeps } = await import('../chats-binding.js');
const { setupManagedBotRoutes } = await import('../routes-setup.js');
const { messengerConnections } = await import('../routes-setup-deps.js');
const { threadManagedBotRoutes } = await import('../routes-thread.js');
const { setupManagedBotMessengers } = await import('../messengers-setup.js');
const { forgetMessengerAccount, messengerDoor, MessengerThreadStore } = await import('../messengers-door.js');
const { makeApprovalGate } = await import('../../approval-gate.js');
const { ChatFiles } = await import('../../chat-files.js');
const { ChatStatusLines } = await import('../../chat-status-line.js');

const HERE = '11111111-1111-4111-8111-111111111111';
const T0 = Date.parse('2027-01-02T12:00:00.000Z');
const OPS = `mb_${'a'.repeat(32)}`;
const OWNER: DashboardCredential = { kind: 'root-session' };
const REF = { provider: 'telegram', installationId: '777000111' } as const;
const [ADA, BOB] = [{ id: '1001', label: 'Ada' }, { id: '1002', label: 'Bob' }] as const;
const SECRETS = join(TEST_HOME, 'secrets', 'messengers');
const TOKEN_FILE = join(SECRETS, 'telegram-777000111');

let now: number;
let counter: number;
let logs: string[];
let sent: string[];
let loaded: string[];
let stopped: string[];
let gate: ApprovalGate;
let door: ReturnType<typeof messengerDoor>;
const op = (): string => `operation-${++counter}`;
const admission = admissionManagedBotAuthority({ now: () => now, selfId: async () => HERE, jobOfSession: () => null, messageOrigin: () => null });
const stopMessage = async (id: string): Promise<void> => { stopped.push(id); };
const routes = threadManagedBotRoutes(admission, { ...defaultManagedBotChatsDeps(() => undefined), now: () => now, selfId: async () => HERE }, stopMessage);

const makeGate = (): ApprovalGate => makeApprovalGate({ showFirst: () => true, saveShowFirst: async () => undefined, now: () => now, newId: () => `m-${++counter}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { logs.push(line); } });
const makeDoor = (at: Pick<ApprovalGate, 'admit' | 'register'>): typeof door => messengerDoor({
  provider: 'telegram', name: { source: 'telegram', label: 'Telegram', place: 'group' }, store: new MessengerThreadStore('telegram'), files: new ChatFiles(), gate: at, status: new ChatStatusLines({ now: () => now }), routes: () => routes, mayWrite: async () => true, now: () => now, log: (line) => { logs.push(line); },
  api: {
    split: (markdown) => [markdown], safe: (text) => text, isResting: () => false,
    async send(_ref, _to, part) { sent.push(part); return `p-${++counter}`; },
    async sendFile(_ref, _to, { name }) { sent.push(name); return `p-${++counter}`; },
    async loadFile(_ref, { name }) { loaded.push(name!); return { bytes: Buffer.from('the plum file') }; },
  },
});

const adapter: MessengerAdapter = {
  provider: 'telegram', inspect: async () => { throw new Error('not asked here'); }, removeWebhook: async () => undefined, linkOf: () => null, tellPerson: async () => undefined, wake: () => undefined, end: () => undefined,
};
/** On another dashboard of this home, `at` is a gate without a door. */
const disconnect = (at: ApprovalGate = gate, operationId = op()) =>
  setupManagedBotMessengers(admission, { adapters: [adapter], now: () => now, host: async () => ({ id: HERE, label: 'Desk' }), stopMessage, forgetWaiting: (ref) => forgetMessengerAccount(at, ref) })
    .change(OWNER, 'telegram:777000111', { version: getManagedBotMessenger(REF)!.state === 'active' ? getManagedBotMessenger(REF)!.version : 1, operationId, action: 'disconnect' });

/** Ada is the operator, and both may ask @ops. */
async function connect(): Promise<void> {
  const identity = { ...REF, username: '@helper_bot', name: 'Helper', link: '', checks: [], binding: null };
  expect(saveManagedBotMessenger(identity, { id: HERE, label: 'Desk' }, null, { id: op(), fingerprint: 'connect' }, now).kind).toBe('saved');
  await writeMessengerToken(REF, `777000111:${'AA'}${'x'.repeat(33)}`);
  for (const [person, purpose] of [[ADA, 'owner'], [BOB, 'person']] as const) expect(useManagedBotMessengerCode(REF, makeManagedBotMessengerCode(REF, purpose, now + 60_000, now), person, now)).toBe(purpose);
  const setup = setupManagedBotRoutes(admission, { now: () => now, connections: async () => ({ known: messengerConnections(), isComplete: true }), personOf: async (_provider, person) => person, identityKind: async () => 'other', isTied: async () => false, stopMessage });
  expect((await setup.connect(OWNER, OPS, { ...REF, places: [], anywhere: true, projectKey: 'overdeck', identity: null, requesters: [ADA, BOB], operationId: op() })).status).toBe(201);
}

const messageOf = (person: typeof ADA | typeof BOB, words: string, more: Partial<MessengerMessage> = {}): MessengerMessage => ({
  ...REF, eventId: `msg:${++counter}`, sentAtMs: now, person, placeLabel: 'Direct message', server: null, words, isReply: false, place: person.id, thread: '', isDirect: true, to: { chat: person.id, topic: null, replyTo: null }, ...more,
});
const withFile = (): MessengerMessage => messageOf(BOB, '@ops the plum words', { files: 1, fileRefs: [{ name: 'plum.txt', type: 'text/plain', size: 13, ref: 'f1' }], quote: { text: 'the plum quote', writer: 'Eve' } as MessengerMessage['quote'] });
const fileSets = (): string[] => (existsSync(join(TEST_HOME, 'chat-files')) ? readdirSync(join(TEST_HOME, 'chat-files')) : []);

/** Bob wrote with a quote and a file, and it waits for Ada. */
async function waiting() {
  await door.receive(withFile());
  await gate.idle();
  const [entry] = (await gate.feed()).entries;
  expect([entry?.text, entry?.attachments?.state, fileSets().length]).toEqual(['@ops the plum words', 'ready', 1]);
  return entry!;
}

async function expectNothingLeft(id: string): Promise<void> {
  const { entries, decided } = await gate.feed();
  expect(entries).toEqual([]);
  expect(decided).toMatchObject([{ id, status: 'disconnected', text: '', writerId: BOB.id, writerName: 'Bob', placeLabel: 'Direct message', arrivedAt: new Date(T0).toISOString() }]);
  const db = managedBotRouteDatabase();
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>()) expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain('plum');
  await eventually(() => expect(fileSets()).toEqual([]), { pauseMs: 5 });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  [now, counter, logs, sent, loaded, stopped] = [T0, 0, [], [], [], []];
  closeOverdeckDatabase();
  for (const file of ['overdeck.db', 'overdeck.db-wal', 'overdeck.db-shm']) rmSync(join(TEST_HOME, file), { force: true });
  for (const folder of ['integrations', 'secrets', 'chat-files']) rmSync(join(TEST_HOME, folder), { recursive: true, force: true });
  insertManagedBot({
    id: OPS, ownerId: `operator:${HERE}`, hostId: HERE, hostLabel: 'Desk', hostIsLocal: true, handle: 'ops', name: 'Ops', purpose: '', avatar: 'bot',
    runtime: { harness: 'claude-code', model: 'claude-sonnet-5-6', effort: 'high' }, projects: ['overdeck'], skills: [],
  }, { id: op(), fingerprint: 'ops' }, T0);
  gate = makeGate();
  door = makeDoor(gate);
  door.register();
  await connect();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('a disconnect', () => {
  it('purges words and files without a registered door', async () => {
    const { id } = await waiting();
    expect((await disconnect(makeGate())).status).toBe(200);
    await expectNothingLeft(id);
    expect(existsSync(TOKEN_FILE)).toBe(false);
  });

  it.each(['fails', 'ends'] as const)('does not bring back what was being sent, when the delivery %s after it', async (how) => {
    const { id, revision } = await waiting();
    sent = [];
    const turn = { turnId: 'mbrn_made-up', replayed: false, needsThread: false };
    let settle = (): void => undefined;
    const accept = vi.spyOn(routes, 'accept').mockImplementationOnce(() => new Promise((resolve, reject) => { settle = () => (how === 'fails' ? reject(new Error('the plum delivery failed')) : resolve(turn)); }));
    const approved = gate.approve(OWNER, id, { revision, withFiles: true });
    await eventually(() => expect(accept).toHaveBeenCalledOnce(), { pauseMs: 5 });
    expect((await gate.feed()).entries).toMatchObject([{ id, status: 'sending' }]);
    expect((await disconnect()).status).toBe(200);
    settle();
    expect((await approved).status).toBe(how === 'fails' ? 502 : 200);
    await gate.idle();
    await door.idle();
    await expectNothingLeft(id);
    expect(sent).toEqual([]);
  });

  it.each([['ends', false], ['is made again', true]] as const)('stores nothing when the connection %s before the message is stored', async (_what, isAgain) => {
    door = makeDoor({
      register: gate.register,
      admit: (message) => gate.admit({
        ...message,
        async read() {
          const written = await message.read();
          expect((await disconnect()).status).toBe(200);
          now += 1_000;
          if (isAgain) await connect();
          return written;
        },
      }),
    });
    await door.receive(withFile());
    await gate.idle();
    await door.idle();
    const { entries, decided } = await gate.feed();
    expect([entries, decided, sent, loaded, fileSets()]).toEqual([[], [], [], [], []]);
    expect(logs).toEqual([expect.stringMatching(/^\[to-approve\] m-\d+ disconnected$/), expect.stringMatching(/^\[telegram-bot\] msg:\d+ disconnected$/)]);
  });

  it('goes on when the token cannot be deleted', async () => {
    await door.receive(messageOf(ADA, '@ops a long job'));
    await door.idle();
    const [asked] = managedBotRouteDatabase().prepare("SELECT message_id AS id FROM managed_bot_route_turns WHERE state = 'asked'").all<{ id: string }>();
    const { id } = await waiting();
    rmSync(TOKEN_FILE);
    mkdirSync(TOKEN_FILE);
    const operationId = op();
    await expect(disconnect(gate, operationId)).rejects.toMatchObject({ code: 'ERR_FS_EISDIR' });
    await expectNothingLeft(id);
    expect(stopped).toEqual([asked!.id]);

    rmSync(TOKEN_FILE, { recursive: true });
    expect(await disconnect(gate, operationId)).toMatchObject({ status: 200, body: { replayed: true, messenger: { state: 'off' } } });
    expect(stopped).toEqual([asked!.id]);
  });
});
