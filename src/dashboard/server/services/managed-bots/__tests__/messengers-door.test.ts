/**
 * PAN-8405: what goes out through the door belongs to one connection. The records are a real database; the service, the routes and the
 * gate are made up, and the gate only keeps the door that registers at it.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GateDoor } from '../../approval-gate.js';
import type { MessengerMessage } from '../messengers-door.js';
import type { ManagedBotRoutePort } from '../routes-port.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8405-door-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { endManagedBotMessenger, getManagedBotMessenger, saveManagedBotMessenger } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { messengerDoor, MessengerThreadStore } = await import('../messengers-door.js');
const { ChatFiles } = await import('../../chat-files.js');

const REF = { provider: 'telegram', installationId: '777000111' } as const;
const IDENTITY = { ...REF, username: '@helper_bot', name: 'Helper', link: '', checks: [], binding: null };
const HOST = { id: 'here', label: 'Desk' };
const ROOM = `${REF.installationId}|dm|1001|`;

let now: number;
let counter: number;
let sent: string[];
/** Runs while a post is on its way. */
let whileSending: (what: string) => void | Promise<void>;
let door: ReturnType<typeof messengerDoor>;
/** What the gate calls. */
let atGate: GateDoor<MessengerMessage>;

const op = () => ({ id: `operation-${++counter}`, fingerprint: 'f' });
const connectedAt = (): number => getManagedBotMessenger(REF)!.createdAtMs;
function connect(version: number | null = null): void {
  now += 1_000;
  expect(saveManagedBotMessenger(IDENTITY, HOST, version, op(), now).kind).toBe('saved');
}
function connectAgain(): void {
  expect(endManagedBotMessenger(REF, getManagedBotMessenger(REF)!.version, op(), now, () => undefined).kind).toBe('saved');
  connect();
}
/** Something happens once, while the first post is on its way. */
function duringTheFirst(happens: () => void): void {
  let isFirst = true;
  whileSending = () => {
    if (isFirst) happens();
    isFirst = false;
  };
}

const messageOf = (more: Partial<MessengerMessage> = {}): MessengerMessage => ({
  ...REF, eventId: `msg:${++counter}`, sentAtMs: now, person: { id: '1001', label: 'Ada' }, placeLabel: 'Direct message', server: null, words: '@ops hello', isReply: false,
  place: '1001', thread: '', isDirect: true, to: { chat: '1001', topic: null, replyTo: null }, ...more,
});
const post = async (what: string): Promise<string> => {
  sent.push(what);
  await whileSending(what);
  return `p-${++counter}`;
};
const routes: Pick<ManagedBotRoutePort, 'resolve' | 'accept' | 'deliver' | 'stop'> = {
  resolve: async (message) => ({ kind: 'bot', routeId: 'r1', botId: 'b1', botName: 'Ops', projectKey: null, chatId: null, isStop: false, message }),
  accept: async () => ({ turnId: 't1', replayed: true, needsThread: false }), deliver: async () => null, stop: async () => false,
};

beforeEach(() => {
  [now, counter, sent, whileSending] = [Date.parse('2027-01-02T12:00:00.000Z'), 0, [], () => undefined];
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  door = messengerDoor({
    provider: 'telegram', name: { source: 'telegram', label: 'Telegram', place: 'group' }, store: new MessengerThreadStore('telegram'), files: new ChatFiles(), routes: () => routes, mayWrite: async () => true, now: () => now, log: () => undefined,
    gate: {
      admit: async () => ({ by: 'owner' }) as never,
      register(given) {
        atGate = given as unknown as GateDoor<MessengerMessage>;
        return () => undefined;
      },
    },
    api: {
      split: (markdown) => markdown.split('\n'), safe: (text) => text, isResting: () => false, loadFile: async () => ({ why: 'not_loaded' }),
      send: (_ref, _to, part) => post(part), sendFile: (_ref, _to, { name }) => post(name),
    },
  });
  door.register();
  connect();
});
afterAll(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(TEST_HOME, { recursive: true, force: true });
});

describe('the connection of a post', () => {
  it.each([['says its connection', true], ['is from before PAN-8196', false]] as const)('sends no second file through a new connection, for a message that %s', async (_what, isKnown) => {
    const message = messageOf(isKnown ? { connectedAtMs: connectedAt() } : {});
    const arrived: string[] = [];
    duringTheFirst(connectAgain);
    const files = ['one.txt', 'two.txt'].map((name) => ({ name, type: 'text/plain', bytes: Buffer.from(name) }));
    await expect(atGate.postFiles!(message, files, { arrived: (name) => { arrived.push(name); }, signal: new AbortController().signal })).rejects.toMatchObject({ code: 'unauthorized' });
    expect([sent, arrived]).toEqual([['one.txt'], ['one.txt']]);
  });

  it('sends no second part through a new connection, and nothing for a room from before it', async () => {
    await door.receive(messageOf());
    await door.idle();
    duringTheFirst(connectAgain);
    expect(await door.rooms.send(ROOM, { id: 'mbrd_1', markdown: 'one\ntwo' })).toBe('offline');
    expect(sent).toEqual(['one']);
    expect(await door.rooms.send(ROOM, { id: 'mbrd_2', markdown: 'three' })).toBe('offline');
    expect(await door.rooms.sendFile(ROOM, { id: 'mbrd_3', name: 'four.txt', bytes: Buffer.from('4'), words: '' })).toBe('offline');
    expect(sent).toEqual(['one']);
    // Whoever writes there again has the new connection.
    await door.receive(messageOf());
    await door.idle();
    expect(await door.rooms.send(ROOM, { id: 'mbrd_4', markdown: 'five' })).toBe('posted');
    expect(sent).toEqual(['one', 'five']);
  });

  it('sends no second part of an answer that the operator let through', async () => {
    duringTheFirst(connectAgain);
    await expect(atGate.postAnswer!(messageOf({ connectedAtMs: connectedAt() }), 'one\ntwo')).rejects.toMatchObject({ code: 'unauthorized' });
    expect(sent).toEqual(['one']);
  });

  it('a new token does not stop an answer', async () => {
    await door.receive(messageOf());
    await door.idle();
    const before = getManagedBotMessenger(REF)!;
    duringTheFirst(() => connect(before.version));
    expect(await door.rooms.send(ROOM, { id: 'mbrd_1', markdown: 'one\ntwo' })).toBe('posted');
    expect(sent).toEqual(['one', 'two']);
    expect(getManagedBotMessenger(REF)).toMatchObject({ version: before.version + 1, createdAtMs: before.createdAtMs });
  });

  it('idle waits for a text that nobody waits for', async () => {
    let letGo = (): void => undefined;
    whileSending = () => new Promise<void>((resolve) => { letGo = resolve; });
    const order: string[] = [];
    void door.tell(messageOf(), 'a text').then(() => order.push('told'));
    const idle = door.idle().then(() => order.push('idle'));
    await new Promise((resolve) => setImmediate(resolve));
    expect([sent, order]).toEqual([['a text'], []]);
    letGo();
    await idle;
    expect(order).toEqual(['told', 'idle']);
  });
});
