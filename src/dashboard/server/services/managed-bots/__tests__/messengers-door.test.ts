/**
 * PAN-8405: what goes out through the door belongs to one connection. The records are a real database; the service, the routes and the
 * gate are made up, and the gate only keeps the door that registers at it. PAN-8484: the line that a message waits is deleted once.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GateDoor } from '../../approval-gate.js';
import type { ReactionPort, ReactionTarget, StartSign } from '../../chat-reactions.js';
import type { MessengerDoorDeps, MessengerMessage } from '../messengers-door.js';
import type { ManagedBotRoutePort } from '../routes-port.js';

const TEST_HOME = mkdtempSync(join(tmpdir(), 'pan-8405-door-'));
vi.stubEnv('OVERDECK_HOME', TEST_HOME);
vi.stubEnv('HOME', TEST_HOME);

const { closeOverdeckDatabase } = await import('../../../../../lib/overdeck/infra.js');
const { endManagedBotMessenger, getManagedBotMessenger, saveManagedBotMessenger } = await import('../../../../../lib/overdeck/managed-bot-messenger-records.js');
const { messengerDoor, MessengerError, MessengerThreadStore } = await import('../messengers-door.js');
const { ChatFiles } = await import('../../chat-files.js');
const { ChatStatusLines } = await import('../../chat-status-line.js');

const REF = { provider: 'telegram', installationId: '777000111' } as const;
const IDENTITY = { ...REF, username: '@helper_bot', name: 'Helper', link: '', checks: [], binding: null };
const HOST = { id: 'here', label: 'Desk' };
const ROOM = `${REF.installationId}|dm|1001|`;

let now: number;
let counter: number;
let sent: string[];
let ids: string[];
let removed: string[];
let whileRemoving: () => void;
/** Runs while a post is on its way. */
let whileSending: (what: string) => void | Promise<void>;
let door: ReturnType<typeof messengerDoor>;
/** What the gate calls. */
let atGate: GateDoor<MessengerMessage>;
let admission: object;
let isResting: boolean;
/** What the door told the reactions, and what its port asked the service for. */
let marks: [string, ReactionTarget, StartSign?][];
let reactionPort: ReactionPort | null;
let react: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<void>>>;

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
  ids.push(`p-${++counter}`);
  return ids.at(-1)!;
};
const routes: Pick<ManagedBotRoutePort, 'resolve' | 'accept' | 'deliver' | 'stop'> = {
  resolve: async (message) => ({ kind: 'bot', routeId: 'r1', botId: 'b1', botName: 'Ops', projectKey: null, chatId: null, isStop: false, message }),
  accept: async () => ({ turnId: 't1', replayed: true, needsThread: false }), deliver: async () => null, stop: async () => false,
};

beforeEach(() => {
  [admission, isResting, marks, reactionPort, react] = [{ by: 'owner' }, false, [], null, vi.fn(async () => undefined)];
  [now, counter, sent, ids, removed, whileSending, whileRemoving] = [Date.parse('2027-01-02T12:00:00.000Z'), 0, [], [], [], () => undefined, () => undefined];
  closeOverdeckDatabase();
  rmSync(TEST_HOME, { recursive: true, force: true });
  makeDoor();
  connect();
});
/** The real door over the made-up service. */
function makeDoor(api: Partial<MessengerDoorDeps['api']> = {}, mayWrite = true): void {
  door = messengerDoor({
    status: new ChatStatusLines({ now: () => now }),
    provider: 'telegram', name: { source: 'telegram', label: 'Telegram', place: 'group' }, store: new MessengerThreadStore('telegram'), files: new ChatFiles(), routes: () => routes, mayWrite: async () => mayWrite, now: () => now, log: () => undefined,
    gate: {
      admit: async () => admission as never,
      register(given) {
        atGate = given as unknown as GateDoor<MessengerMessage>;
        return () => undefined;
      },
    },
    reactions: {
      register(provider, port) {
        expect(provider).toBe('telegram');
        reactionPort = port;
        return () => { reactionPort = null; };
      },
      seen: (target) => { marks.push(['seen', target]); },
      startsWhen: (target, sign) => { marks.push(['sign', target, sign]); },
    },
    api: {
      split: (markdown) => markdown.split('\n'), safe: (text) => text, isResting: () => isResting, loadFile: async () => ({ why: 'not_loaded' }),
      send: (_ref, _to, part) => post(part), sendFile: (_ref, _to, { name }) => post(name), react,
      async remove(_ref, { chat }, id) {
        removed.push(`${chat}/${id}`);
        whileRemoving();
      },
      ...api,
    },
  });
  door.register();
}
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

describe('the reactions of a message (PAN-8485)', () => {
  const targetOf = ({ eventId }: MessengerMessage): ReactionTarget => ({ ...REF, eventId, place: '1001' });

  it('marks what the gate lets pass and stores the turn, and marks what it holds without one', async () => {
    const [passed, held] = [messageOf(), messageOf()];
    await door.receive(passed);
    await door.idle();
    expect(marks).toEqual([['seen', targetOf(passed)], ['sign', targetOf(passed), { kind: 'turn', turnId: 't1' }]]);
    marks = [];
    admission = { waits: 'entry-1' };
    await door.receive(held);
    expect(marks).toEqual([['seen', targetOf(held)]]);
    // The operator lets it through, and now it has a turn.
    expect(await atGate.run({ ...held, connectedAtMs: connectedAt() }, { text: held.words, writer: { id: '1001', name: 'Ada' }, context: {}, target: { projectKey: null, bot: { id: 'b1' } } } as never, { by: 'operator' } as never)).toEqual({ ok: true });
    await door.idle();
    expect(marks.slice(1)).toEqual([['sign', targetOf(held), { kind: 'turn', turnId: 't1' }]]);
  });

  it('marks nothing that is refused, dropped or from somebody who is not on the list', async () => {
    admission = { refused: 'list_full' };
    await door.receive(messageOf());
    admission = { by: 'owner' };
    const resolve = vi.spyOn(routes, 'resolve').mockResolvedValue(null);
    await door.receive(messageOf({ isReply: true }));
    resolve.mockRestore();
    makeDoor({}, false);
    await door.receive(messageOf());
    expect(marks).toEqual([]);
  });

  it('asks the service, but not while it rests, and not after the door is closed', async () => {
    const close = door.register();
    const target = targetOf(messageOf());
    await reactionPort!.react(target, 'seen');
    expect(react.mock.calls).toEqual([[REF, target, 'seen']]);
    isResting = true;
    await reactionPort!.react(target, 'started');
    expect(react).toHaveBeenCalledOnce();
    close();
    expect(reactionPort).toBeNull();
  });

  it('registers nothing for a service without reactions, and its bots still get every message', async () => {
    reactionPort = null;
    makeDoor({ react: undefined });
    expect(reactionPort).toBeNull();
    const accept = vi.spyOn(routes, 'accept');
    await door.receive(messageOf());
    await door.idle();
    expect(accept).toHaveBeenCalledOnce();
    accept.mockRestore();
    expect(sent).toEqual([]);
  });
});

describe('the line of a message that waits (PAN-8484)', () => {
  const WAITS = "Your message waits for Ada's approval.";
  const waits = async (message: MessengerMessage): Promise<void> => atGate.status!(message, 'waits', WAITS);
  const goesOn = async (message: MessengerMessage): Promise<void> => atGate.status!(message, 'approved', 'Ada approved your message.');
  const ofNow = (): MessengerMessage => messageOf({ connectedAtMs: connectedAt() });

  it('is posted once and deleted once, and nothing else is said', async () => {
    const message = ofNow();
    await waits(message);
    await atGate.status!(message, 'countsDown', 'It goes on in 30 seconds.');
    await atGate.status!(message, 'waits', 'The countdown was stopped.');
    expect([sent, removed]).toEqual([[WAITS], []]);
    // After a start of the server the line is still known.
    makeDoor();
    await goesOn(message);
    await goesOn(message);
    expect([sent, removed]).toEqual([[WAITS], [`1001/${ids[0]}`]]);
  });

  it('a message that never waited gets no line and no delete', async () => {
    const message = ofNow();
    await atGate.status!(message, 'countsDown', 'It goes on in 30 seconds.');
    await goesOn(message);
    expect([sent, removed]).toEqual([[], []]);
  });

  it('stays when the service refuses the delete, which is tried once, and the answer still arrives', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    whileRemoving = () => { throw new MessengerError('refused', 'too old'); };
    const message = ofNow();
    await waits(message);
    await goesOn(message);
    await goesOn(message);
    await atGate.postAnswer!(message, 'Done.');
    expect([sent, removed]).toEqual([[WAITS, 'Done.'], [`1001/${ids[0]}`]]);
  });

  it('stays where the adapter cannot delete, and the answer still arrives', async () => {
    makeDoor({ remove: undefined });
    const message = ofNow();
    await waits(message);
    await goesOn(message);
    await atGate.postAnswer!(message, 'Done.');
    expect([sent, removed]).toEqual([[WAITS, 'Done.'], []]);
  });

  it.each([['ended', () => { endManagedBotMessenger(REF, getManagedBotMessenger(REF)!.version, op(), now, () => undefined); }], ['ended and made again', connectAgain]] as const)('is not deleted through a connection that was %s', async (_how, happens) => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const message = ofNow();
    await waits(message);
    happens();
    await goesOn(message);
    expect([sent, removed]).toEqual([[WAITS], []]);
  });

  it('from before this version is not posted a second time', async () => {
    const message = ofNow();
    await atGate.tell(message, WAITS);
    await waits(message);
    await goesOn(message);
    expect([sent, removed]).toEqual([[WAITS], []]);
  });

  it('comes later when the service was not reached', async () => {
    const message = ofNow();
    whileSending = () => { throw new MessengerError('offline', 'no way there'); };
    await expect(waits(message)).rejects.toMatchObject({ code: 'offline' });
    whileSending = () => undefined;
    await waits(message);
    await goesOn(message);
    expect([sent, removed]).toEqual([[WAITS, WAITS], [`1001/${ids[0]}`]]);
  });
});
