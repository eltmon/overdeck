/** PAN-8246: messages of a chosen person go on by themselves after a countdown, exactly once and never in secret. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatFileRef, countdownWords, type DelegationProvider, type MessageTarget, type ToApproveEntry, type ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: vi.fn() }));
vi.mock('../approval-gate-facts.js', () => ({ describeTarget: vi.fn((target: object) => target), othersCanWrite: vi.fn(async () => false) }));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { claimForeignMessage, getForeignMessage, listForeignMessagePeople } from '../../../../lib/overdeck/foreign-message-records.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { operatorAnsweredBetween, resetOperatorAnswers } from '../../../../lib/push/operator-answers.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ApprovalGate, DELIVERY_OVERDUE_MS, type ForeignMessage, type GateDoor, makeApprovalGate, type WrittenMessage } from '../approval-gate.js';
import { startApprovalGate } from '../approval-gate-boot.js';
import { chatFileKey, chatFileRefs, ChatFiles } from '../chat-files.js';

const T0 = Date.parse('2026-12-30T12:00:00.000Z');
const OWNER: DashboardCredential = { kind: 'root-session' };
const TARGET: MessageTarget = { issueId: 'PAN-1', conversation: null, projectKey: 'overdeck', projects: [] };
const TALK: MessageTarget = { ...TARGET, issueId: null, conversation: 'otter' };
const FILE: ChatFileRef = { name: 'notes.txt', type: 'text/plain', size: 5, ref: 'F1' };
const WAITS = "Your message waits for Ed's approval. No model has read it.";
const WAITS_NOW = "Your message waits for Ed's approval now.";
const WENT_ON = 'Your message went on automatically. Overdeck works on it now.';
const goesOn = (words = '30 seconds'): string => `Your message goes on in ${words} unless Ed stops it. No model has read it.`;
const oldHome = process.env.OVERDECK_HOME;

interface Payload { readonly event: number; readonly account: string; readonly fileRefs?: readonly ChatFileRef[] }

let home: string;
let gate: ApprovalGate;
let lines: string[];
let events: number;
let heard: number;
/** Holds the load of a file until it is called. */
let release: (() => void) | null;

function fakeDoor(name: DelegationProvider = 'slack') {
  return {
    name,
    account: ({ account }: Payload) => account,
    tell: vi.fn<GateDoor<Payload>['tell']>(async () => {}),
    allowed: vi.fn<GateDoor<Payload>['allowed']>(async () => true),
    current: vi.fn<GateDoor<Payload>['current']>(async () => 'same'),
    run: vi.fn<GateDoor<Payload>['run']>(async () => ({ ok: true })),
    postAnswer: vi.fn(async (_payload: Payload, _text: string) => {}),
    files: {
      key: ({ event }: Payload) => chatFileKey(name, 'T1', String(event)),
      refs: (payload: Payload) => chatFileRefs({ fileRefs: payload.fileRefs ?? [] }),
      load: vi.fn(async () => {
        await new Promise<void>((resolve) => { release = resolve; });
        return { bytes: Buffer.from('hello') };
      }),
    },
  };
}
let door: ReturnType<typeof fakeDoor>;

function makeGate(): ApprovalGate {
  const prefix = Math.random().toString(36).slice(2, 6);
  let ids = 0;
  const made = makeApprovalGate({
    showFirst: () => true, saveShowFirst: async () => undefined,
    now: Date.now, newId: () => `m-${prefix}-${++ids}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { lines.push(line); },
  });
  made.register(door);
  return made;
}

interface Change extends Partial<WrittenMessage> {
  readonly writer?: ForeignMessage['writer'];
  readonly account?: string;
  readonly at?: DelegationProvider;
  readonly fileRefs?: readonly ChatFileRef[];
}

async function waits({ writer, account = 'T1', at = 'slack', fileRefs, ...written }: Change = {}): Promise<string> {
  events += 1;
  const text = `message ${events}`;
  const admission = await gate.admit({
    door: at, eventKey: `${at}:${account}:${events}`, payload: { event: events, account, ...(fileRefs === undefined ? {} : { fileRefs }) } satisfies Payload,
    writer: writer ?? { id: 'U2', name: 'Mia' }, owner: { id: 'U1', name: 'Ed' },
    read: async () => ({ target: TARGET, place: { key: 'C1', label: '#dev' }, threadKey: `C1:${events}`, text, ...written }),
  });
  if (!('waits' in admission)) throw new Error('it did not wait');
  return admission.waits;
}

const feed = async (): Promise<ToApproveFeed> => (await gate.list(OWNER)).body as ToApproveFeed;
const entry = async (id: string): Promise<ToApproveEntry | undefined> => (await feed()).entries.find((one) => one.id === id);
const switchOn = (id: string, seconds: unknown = 30, more: object = {}) => gate.switchOn(OWNER, id, { seconds, ...more });
const told = (): string[] => door.tell.mock.calls.map(([, text]) => text);
const ran = (): string[] => door.run.mock.calls.map(([, as]) => as.text);

/** Lets the file that a message brought arrive. */
async function loaded(): Promise<void> {
  const nowMs = Date.now();
  await eventually(() => expect(release).not.toBeNull());
  // Waiting moves the fake clock.
  vi.setSystemTime(nowMs);
  release!();
  await gate.idle();
}

/** Seconds go by with the clock of these gates running. */
async function pass(seconds: number, gates: readonly ApprovalGate[] = [gate]): Promise<void> {
  for (let second = 0; second < seconds; second += 1) {
    vi.setSystemTime(Date.now() + 1_000);
    await Promise.all(gates.map((one) => one.tick()));
  }
}

beforeEach(async () => {
  vi.useFakeTimers({ now: T0 });
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-8246-countdown-'));
  process.env.OVERDECK_HOME = home;
  lines = [];
  events = 0;
  heard = 0;
  release = null;
  resetOperatorAnswers();
  door = fakeDoor();
  gate = makeGate();
  gate.onChange(() => { heard += 1; });
  await gate.tick();
});

afterEach(() => {
  vi.useRealTimers();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('at zero', () => {
  it('sends the message once, as it stands on the card, and says that nobody approved it', async () => {
    const id = await waits({ target: TALK });
    expect(switchOn(id).status).toBe(200);
    expect((await entry(id))?.automatic).toEqual({
      rule: { id: expect.stringMatching(/^p-/), seconds: 30 }, countdown: { endsAt: new Date(T0 + 30_000).toISOString(), seconds: 30 }, stopped: null,
    });
    await pass(29);
    expect(door.run).not.toHaveBeenCalled();
    await pass(1);
    await pass(60);
    expect(door.run).toHaveBeenCalledTimes(1);
    const [, as, proof] = door.run.mock.calls[0]!;
    expect(as).toMatchObject({ text: 'message 1', target: TALK, projectKey: null, writer: { id: 'U2', name: 'Mia', automatic: true }, withFiles: false });
    expect(proof).toEqual({ by: 'approval', entryId: id, automatic: true });
    expect(told()).toEqual([WAITS]);
    expect((await feed()).decided).toEqual([expect.objectContaining({ id, status: 'sent', automaticAfter: 30 })]);
    // The push history must not say that the owner answered.
    expect(operatorAnsweredBetween(`msg:${id}`, T0, Date.now())).toBe(false);
  });

  it('counts a new message of the person at once, and tells the writer nothing (PAN-8484)', async () => {
    switchOn(await waits(), 45);
    await pass(45);
    door.tell.mockClear();
    const id = await waits();
    expect((await entry(id))?.automatic?.countdown?.seconds).toBe(45);
    await pass(45);
    expect(ran()).toHaveLength(2);
    expect(told()).toEqual([]);
  });

  it('tells every step to a door that has a status, as the one of a shared session (PAN-8249)', async () => {
    const status = vi.fn<NonNullable<GateDoor<Payload>['status']>>(async () => {});
    gate.register({ ...door, status });
    const id = await waits();
    switchOn(id);
    await pass(10);
    expect(gate.hold(OWNER, id, { revision: 1 }).status).toBe(200);
    await pass(60);
    await waits();
    await pass(30);
    expect(status.mock.calls.map(([{ event }, shown, text]) => [event, shown, text])).toEqual([
      [1, 'waits', WAITS], [1, 'countsDown', goesOn()], [1, 'waits', WAITS_NOW],
      [2, 'countsDown', goesOn()], [2, 'approved', WENT_ON],
    ]);
    expect(told()).toEqual([]);
  });

  it('three that wait go on after 30, 60 and 90 seconds, oldest first', async () => {
    const ids: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      ids.push(await waits());
      await pass(1);
    }
    door.tell.mockClear();
    switchOn(ids[2]!);
    expect(await Promise.all(ids.map(async (id) => (await entry(id))?.automatic?.countdown?.seconds))).toEqual([30, 60, 90]);
    expect(told()).toEqual([]);
    await pass(29);
    expect(ran()).toEqual([]);
    await pass(1);
    expect(ran()).toEqual(['message 1']);
    await pass(29);
    expect(ran()).toEqual(['message 1']);
    await pass(1);
    expect(ran()).toEqual(['message 1', 'message 2']);
    await pass(30);
    expect(ran()).toEqual(['message 1', 'message 2', 'message 3']);
  });

  it('one that comes later gets its full time, but never ends before one that counts already', async () => {
    const [first, second] = [await waits(), await waits()];
    switchOn(first);
    await pass(10);
    const third = await waits();
    const at = async (id: string): Promise<number> => (Date.parse((await entry(id))!.automatic!.countdown!.endsAt) - T0) / 1_000;
    expect([await at(first), await at(second), await at(third)]).toEqual([30, 60, 60]);
    expect((await entry(third))?.automatic?.countdown?.seconds).toBe(50);
    await pass(20);
    const fourth = await waits();
    expect(await at(fourth)).toBe(60);
    await pass(30);
    expect(ran()).toEqual(['message 1', 'message 2', 'message 3', 'message 4']);
  });

  it('sends one after the other for a person, and does not let another person wait for that', async () => {
    const [first, second] = [await waits(), await waits()];
    const other = await waits({ writer: { id: 'U3', name: 'Bo' } });
    switchOn(first, 5);
    switchOn(other, 5);
    let finish: (value: { ok: true }) => void = () => {};
    door.run.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    for (let second_ = 0; second_ < 12; second_ += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      void gate.tick();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(ran()).toEqual(['message 1', 'message 3']);
    finish({ ok: true });
    await vi.advanceTimersByTimeAsync(0);
    await pass(1);
    expect(ran()).toEqual(['message 1', 'message 3', 'message 2']);
    expect(getForeignMessage(second)?.status).toBe('sent');
  });

  it('sends the files that the card shows, and starts only when it shows them', async () => {
    const id = await waits({ fileRefs: [FILE] });
    switchOn(id);
    await pass(60);
    expect((await entry(id))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null });
    expect(door.run).not.toHaveBeenCalled();
    await loaded();
    expect((await entry(id))?.automatic?.countdown).toEqual({ endsAt: new Date(T0 + 90_000).toISOString(), seconds: 30 });
    await pass(30);
    expect(door.run.mock.calls[0]?.[1]).toMatchObject({ withFiles: true });
    expect((await feed()).decided[0]?.files).toEqual({ passedOn: ['notes.txt'], left: [] });
  });

  describe('of a message whose files are not loaded yet (PAN-8484)', () => {
    const status = vi.fn<NonNullable<GateDoor<Payload>['status']>>(async () => {});
    const shown = (): unknown[] => status.mock.calls.map(([{ event }, state, text]) => [event, state, text]);
    let id: string;
    beforeEach(async () => {
      switchOn(await waits());
      await pass(30);
      status.mockClear();
      door.tell.mockClear();
      gate.register({ ...door, status });
      id = await waits({ fileRefs: [FILE] });
    });

    it('says nothing before they are there, and nothing after', async () => {
      await pass(5);
      expect((await entry(id))?.automatic?.countdown).toBeNull();
      expect([shown(), told()]).toEqual([[], []]);
      await loaded();
      await pass(30);
      expect(getForeignMessage(id)?.status).toBe('sent');
      expect([shown(), told()]).toEqual([[[2, 'countsDown', goesOn()], [2, 'approved', WENT_ON]], []]);
    });

    it('says that it waits when its rule is removed meanwhile', async () => {
      gate.changePeople(OWNER, { id: listForeignMessagePeople()[0]!.id, remove: true });
      expect(shown()).toEqual([[2, 'waits', WAITS_NOW]]);
      await loaded();
      await pass(60);
      expect(shown()).toHaveLength(1);
      expect(getForeignMessage(id)?.status).toBe('waiting');
    });

    it('a door without a status hears the same, and only that', async () => {
      gate.register(door);
      gate.changePeople(OWNER, { paused: true });
      await pass(3);
      expect([shown(), told()]).toEqual([[], [WAITS_NOW]]);
    });
  });

  it('keeps the answer for the owner when the box is ticked at the switch or while it counts', async () => {
    const first = await waits({ target: TALK });
    const second = await waits({ target: TALK });
    expect(switchOn(first, 30, { answerFirst: true }).status).toBe(200);
    expect((await entry(first))?.answerFirst).toBe(true);
    expect(gate.setAnswerFirst(OWNER, second, { revision: 1, answerFirst: true }).status).toBe(200);
    expect(gate.setAnswerFirst(OWNER, second, { revision: 1, answerFirst: false }).status).toBe(200);
    await pass(60);
    expect(gate.holdAnswer([first], 'turn:1', 'the answer')).toBe(true);
    expect(gate.holdAnswer([second], 'turn:2', 'the answer')).toBe(false);
    const issue = await waits();
    expect(gate.setAnswerFirst(OWNER, issue, { revision: 1, answerFirst: true })).toMatchObject({ status: 400 });
    expect(gate.setAnswerFirst(OWNER, issue, { revision: 1 })).toMatchObject({ status: 400 });
  });

  it('keeps the answer for the owner when the box was ticked before a countdown started at another message', async () => {
    const [first, second] = [await waits({ target: TALK }), await waits({ target: TALK })];
    expect(gate.setAnswerFirst(OWNER, second, { revision: 1, answerFirst: true }).status).toBe(200);
    switchOn(first);
    await pass(60);
    expect(gate.holdAnswer([second], 'turn:2', 'the answer')).toBe(true);
    expect(gate.holdAnswer([first], 'turn:1', 'the answer')).toBe(false);
  });

  it('tells the reason of a message that started nothing', async () => {
    switchOn(await waits());
    door.run.mockResolvedValueOnce({ ok: true, nothingStarted: 'PAN-1 is closed, so nothing started.' });
    await pass(30);
    expect(told().at(-1)).toBe('PAN-1 is closed, so nothing started.');
  });
});

describe('for whom', () => {
  it('holds for the id in one account of one service, in all its places, and never for a name', async () => {
    const linear = fakeDoor('linear');
    gate.register(linear);
    switchOn(await waits());
    const others = [
      await waits({ writer: { id: 'U9', name: 'Mia' } }),
      await waits({ account: 'T2' }),
      await waits({ at: 'linear' }),
    ];
    const same = await waits({ writer: { id: 'U2', name: 'Mia Renamed' }, place: { key: 'C2', label: '#other' } });
    for (const id of others) expect((await entry(id))?.automatic).toEqual({ rule: null, countdown: null, stopped: null });
    expect((await entry(same))?.automatic?.countdown).not.toBeNull();
    await pass(120);
    expect(ran()).toEqual(['message 1', 'message 5']);
    expect(linear.run).not.toHaveBeenCalled();
    expect((await feed()).entries.map(({ id }) => id)).toEqual(others);
  });

  it('lists the people, and takes only whole seconds from 5 to 3,600', async () => {
    const id = await waits();
    for (const seconds of [4, 3_601, 30.5, '30', null, undefined]) expect(gate.switchOn(OWNER, id, { seconds })).toMatchObject({ status: 400 });
    expect(await feed()).toMatchObject({ people: [], paused: false });
    switchOn(id, 5);
    switchOn(id, 3_600);
    const { people } = await feed();
    expect(people).toEqual([{ id: expect.any(String), service: 'slack', writerId: 'U2', writerName: 'Mia', seconds: 3_600, since: new Date(T0).toISOString() }]);
    expect(gate.changePeople(OWNER, { id: people![0]!.id, seconds: 4 })).toMatchObject({ status: 400 });
    for (const body of [{}, { id: people![0]!.id }, { id: 'p', seconds: 5, remove: true }, { id: 'p', remove: false }, { paused: 'yes' }, { id: 'p', paused: true }]) {
      expect(gate.changePeople(OWNER, body)).toMatchObject({ status: 400 });
    }
    expect(gate.changePeople(OWNER, { id: 'p-none', remove: true })).toMatchObject({ status: 404 });
    expect(gate.changePeople(OWNER, { id: 'p-none', seconds: 5 })).toMatchObject({ status: 404 });
  });

  it('only the owner changes anything', async () => {
    const id = await waits();
    const others: (DashboardCredential | null)[] = [null, { kind: 'internal-token' }, { kind: 'token', tokenId: 't', scopes: ['approve'] }];
    for (const credential of others) {
      expect(gate.switchOn(credential, id, { seconds: 30 })).toMatchObject({ status: 403 });
      expect(gate.hold(credential, id, { revision: 1 })).toMatchObject({ status: 403 });
      expect(gate.setAnswerFirst(credential, id, { revision: 1, answerFirst: true })).toMatchObject({ status: 403 });
      expect(gate.changePeople(credential, { paused: true })).toMatchObject({ status: 403 });
    }
    expect(await feed()).toMatchObject({ people: [], paused: false });
  });

  it('changed seconds count for the countdowns that start later', async () => {
    const id = await waits();
    switchOn(id);
    const [person] = listForeignMessagePeople();
    expect(gate.changePeople(OWNER, { id: person!.id, seconds: 300 })).toMatchObject({ status: 200, body: { people: [{ seconds: 300 }] } });
    expect((await entry(id))?.automatic).toMatchObject({ rule: { seconds: 300 }, countdown: { seconds: 30 } });
    expect((await entry(await waits()))?.automatic?.countdown?.seconds).toBe(300);
  });

  it('a removed person and Pause all stop what counts, and after Resume it counts in full', async () => {
    const [first, second] = [await waits(), await waits()];
    switchOn(first);
    await pass(20);
    door.tell.mockClear();
    expect(gate.changePeople(OWNER, { paused: true })).toMatchObject({ status: 200, body: { paused: true } });
    expect(told()).toEqual([WAITS_NOW, WAITS_NOW]);
    await pass(300);
    expect(door.run).not.toHaveBeenCalled();
    expect((await entry(first))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null, stopped: null });
    gate.changePeople(OWNER, { paused: false });
    expect((await entry(first))?.automatic?.countdown?.endsAt).toBe(new Date(Date.now() + 30_000).toISOString());
    expect((await entry(second))?.automatic?.countdown?.seconds).toBe(60);
    gate.changePeople(OWNER, { id: listForeignMessagePeople()[0]!.id, remove: true });
    await pass(300);
    expect(door.run).not.toHaveBeenCalled();
    expect((await entry(first))?.automatic).toEqual({ rule: null, countdown: null, stopped: null });
  });
});

describe('what needs a decision waits', () => {
  it('an answer never goes on by itself', async () => {
    const id = await waits({ target: TALK });
    switchOn(id, 30, { answerFirst: true });
    await pass(30);
    gate.holdAnswer([id], 'turn:1', 'the answer');
    const [answer] = (await feed()).entries;
    expect(answer).not.toHaveProperty('automatic');
    expect(switchOn(answer!.id)).toMatchObject({ status: 400 });
    await pass(4_000);
    expect(door.postAnswer).not.toHaveBeenCalled();
    expect((await feed()).entries).toHaveLength(1);
  });

  it('an answer with files waits for Send, also when the question went on by itself (PAN-8250)', async () => {
    const postFiles = vi.fn<NonNullable<GateDoor<Payload>['postFiles']>>(async (_payload, files, { arrived }) => { for (const { name } of files) arrived(name); });
    gate.register({ ...door, postFiles });
    const id = await waits({ target: TALK });
    switchOn(id);
    await pass(30);
    expect(ran()).toEqual(['message 1']);

    const key = chatFileKey('slack', 'T1', 'answer:1');
    await new ChatFiles().load(key, [{ name: 'fix.patch', type: null, size: null, ref: 'fix.patch' }], async () => ({ bytes: Buffer.from('the patch') }));
    expect(gate.keepAnswer({ entryId: id }, '1', 'Here it is.', { files: { key, names: ['fix.patch'], kept: ['fix.patch'] } })).toBe(true);
    await gate.idle();
    const [answer] = (await feed()).entries;
    expect(answer).toMatchObject({ kind: 'answer', attachments: { state: 'ready', kept: [{ name: 'fix.patch' }] } });
    // The rule for what Mia writes is none for what Overdeck sends them (PAN-8410).
    expect(answer).toMatchObject({ outgoing: { person: { id: 'U2', name: 'Mia' }, waits: null }, automatic: { rule: null, countdown: null, stopped: null } });
    // Neither the rule of the writer nor a later message of theirs moves it.
    await waits({ target: TALK });
    await pass(4_000);
    expect(ran()).toEqual(['message 1', 'message 2']);
    expect(postFiles).not.toHaveBeenCalled();
    expect(door.postAnswer).not.toHaveBeenCalled();

    expect((await gate.approve(OWNER, answer!.id, { revision: 1, withFiles: true })).status).toBe(200);
    expect(postFiles).toHaveBeenCalledOnce();
    expect(door.postAnswer).toHaveBeenCalledOnce();
  });

  it('a message without a project waits for the choice', async () => {
    const id = await waits({ target: { ...TARGET, issueId: null, projectKey: null, projects: [{ key: 'a', name: 'A' }, { key: 'b', name: 'B' }] } });
    switchOn(id);
    await pass(60);
    expect(door.run).not.toHaveBeenCalled();
    expect((await entry(id))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null });
    expect(told()).toEqual([WAITS]);
    expect((await gate.approve(OWNER, id, { revision: 1, projectKey: 'a' })).status).toBe(200);
    expect(door.run.mock.calls[0]?.[1].writer).toEqual({ id: 'U2', name: 'Mia' });
  });

  it('one whose delivery failed waits, also after the rule is made again', async () => {
    const id = await waits();
    switchOn(id);
    door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' });
    await pass(30);
    expect(await entry(id)).toMatchObject({ status: 'waiting', lastError: 'Not sent: the project is gone.', automatic: { countdown: null, stopped: 'failed' } });
    expect(told()).toEqual([WAITS, WAITS_NOW]);
    gate.changePeople(OWNER, { id: listForeignMessagePeople()[0]!.id, remove: true });
    switchOn(id);
    await pass(300);
    expect(door.run).toHaveBeenCalledTimes(1);
  });

  it('one whose press failed waits too, without a word about a countdown', async () => {
    const id = await waits();
    door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' });
    await gate.approve(OWNER, id, { revision: 1 });
    switchOn(id);
    await pass(60);
    expect(door.run).toHaveBeenCalledTimes(1);
    expect((await entry(id))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null, stopped: null });
  });

  it('one that the gate refuses at zero is tried once', async () => {
    const id = await waits({ text: '', fileRefs: [{ ...FILE, ref: null }] });
    await gate.idle();
    switchOn(id);
    heard = 0;
    await pass(60);
    expect(await entry(id)).toMatchObject({ status: 'waiting', lastError: expect.stringContaining('none of its files can be passed on'), automatic: { stopped: 'failed' } });
    expect(heard).toBe(1);
    expect(lines.filter((line) => line.endsWith('not_sent'))).toHaveLength(1);
  });

  it('a changed text counts again in full', async () => {
    const id = await waits();
    switchOn(id);
    door.current.mockResolvedValue({ text: 'something else' });
    await pass(30);
    expect(door.run).not.toHaveBeenCalled();
    expect(await entry(id)).toMatchObject({ text: 'something else', revision: 2, automatic: { countdown: { endsAt: new Date(T0 + 60_000).toISOString(), seconds: 30 }, stopped: null } });
    await pass(30);
    expect(ran()).toEqual(['something else']);
  });

  it('a deleted message and one of a removed writer do not go on', async () => {
    const [first] = [await waits(), await waits()];
    switchOn(first);
    door.current.mockResolvedValueOnce('gone');
    door.allowed.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await pass(60);
    expect(door.run).not.toHaveBeenCalled();
    const { decided } = await feed();
    expect(decided.map(({ status }) => status)).toEqual(['declined', 'withdrawn']);
    for (const one of decided) expect(one).not.toHaveProperty('automaticAfter');
    // The owner declined nothing.
    expect(told().at(-1)).toBe("Your message was not passed on, because you may not write to Ed's Overdeck any more.");
  });
});

describe('the owner stops one', () => {
  it('Wait for me stops this message only, and a new rule counts it again', async () => {
    const [first, second] = [await waits(), await waits()];
    switchOn(first);
    await pass(10);
    expect(gate.hold(OWNER, first, { revision: 1 })).toMatchObject({ status: 200 });
    expect(gate.hold(OWNER, first, { revision: 1 })).toMatchObject({ status: 200 });
    expect((await entry(first))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null, stopped: 'owner' });
    expect(told().at(-1)).toBe(WAITS_NOW);
    await pass(50);
    expect(ran()).toEqual(['message 2']);
    expect(getForeignMessage(second)?.status).toBe('sent');
    expect(gate.hold(OWNER, second, { revision: 1 })).toMatchObject({ status: 409, body: { error: expect.stringContaining('cannot be stopped any more') } });
    // The same rule again changes nothing for it.
    switchOn(first);
    expect((await entry(first))?.automatic?.stopped).toBe('owner');
    gate.changePeople(OWNER, { id: listForeignMessagePeople()[0]!.id, remove: true });
    switchOn(first);
    expect((await entry(first))?.automatic).toMatchObject({ countdown: { seconds: 30 }, stopped: null });
  });

  it('refuses a stop with an old revision', async () => {
    const id = await waits();
    switchOn(id);
    expect(gate.hold(OWNER, id, { revision: 2 })).toMatchObject({ status: 409 });
    expect(gate.hold(OWNER, id, {})).toMatchObject({ status: 400 });
    expect((await entry(id))?.automatic?.countdown).not.toBeNull();
  });

  it('Approve now is an approval of the owner', async () => {
    const id = await waits();
    switchOn(id);
    await pass(10);
    expect((await gate.approve(OWNER, id, { revision: 1 })).status).toBe(200);
    expect(told()).toEqual([WAITS]);
    expect(door.run.mock.calls[0]?.[1].writer).not.toHaveProperty('automatic');
    expect(door.run.mock.calls[0]?.[2]).not.toHaveProperty('automatic');
    expect((await feed()).decided[0]).not.toHaveProperty('automaticAfter');
    expect(operatorAnsweredBetween(`msg:${id}`, T0, Date.now())).toBe(true);
    await pass(60);
    expect(door.run).toHaveBeenCalledTimes(1);
  });

  it('a declined message does not go on', async () => {
    const id = await waits();
    switchOn(id);
    gate.decline(OWNER, id, { revision: 1 });
    await pass(60);
    expect(door.run).not.toHaveBeenCalled();
    expect(told().at(-1)).toBe('Ed declined your message.');
  });
});

describe('exactly once', () => {
  it('two gates on one database send it once', async () => {
    const other = makeGate();
    await other.tick();
    switchOn(await waits());
    await pass(90, [gate, other]);
    expect(door.run).toHaveBeenCalledTimes(1);
    expect(told()).toEqual([WAITS]);
  });

  it.each([['the press first', true], ['the countdown first', false]])('a press at zero sends it once: %s', async (_name, pressFirst) => {
    const id = await waits();
    switchOn(id);
    await pass(29);
    vi.setSystemTime(Date.now() + 1_000);
    const press = () => gate.approve(OWNER, id, { revision: 1 });
    const results = pressFirst ? [press(), gate.tick()] : [gate.tick(), press()];
    await Promise.all(results);
    await pass(60);
    expect(door.run).toHaveBeenCalledTimes(1);
    expect('automatic' in door.run.mock.calls[0]![1].writer).toBe(!pressFirst);
  });

  it('a claim with another deadline gets nothing', async () => {
    const id = await waits();
    switchOn(id);
    const claim = { editedText: null, answerFirst: false, nowMs: T0 };
    expect(claimForeignMessage(id, 1, { ...claim, automaticAtMs: T0 + 29_999 })).toBe(false);
    gate.hold(OWNER, id, { revision: 1 });
    expect(claimForeignMessage(id, 1, { ...claim, automaticAtMs: T0 + 30_000 })).toBe(false);
  });

  it('a gate that dies after the claim leaves an entry that waits for the owner', async () => {
    const id = await waits();
    switchOn(id);
    door.run.mockReturnValueOnce(new Promise(() => {}));
    vi.setSystemTime(T0 + 9_000);
    await gate.tick();
    vi.setSystemTime(T0 + 18_000);
    await gate.tick();
    vi.setSystemTime(T0 + 27_000);
    await gate.tick();
    vi.setSystemTime(T0 + 30_000);
    void gate.tick();
    await vi.advanceTimersByTimeAsync(0);
    expect(getForeignMessage(id)?.status).toBe('sending');

    gate = makeGate();
    await gate.tick();
    vi.setSystemTime(T0 + 30_001 + DELIVERY_OVERDUE_MS);
    expect(await entry(id)).toMatchObject({ status: 'waiting', lastError: expect.stringContaining('it may have arrived'), automatic: { countdown: null, stopped: 'failed' } });
    await pass(120);
    expect(door.run).toHaveBeenCalledTimes(1);
    expect(told().at(-1)).toBe(WAITS_NOW);
  });
});

describe('nobody was there', () => {
  it('a deadline that passed during sleep starts again in full, and the list hears of it', async () => {
    const id = await waits();
    switchOn(id);
    await pass(10);
    heard = 0;
    vi.setSystemTime(T0 + 3_600_000);
    await gate.tick();
    expect(door.run).not.toHaveBeenCalled();
    expect(heard).toBe(1);
    expect((await entry(id))?.automatic?.countdown).toEqual({ endsAt: new Date(T0 + 3_630_000).toISOString(), seconds: 30 });
    expect(told()).toEqual([WAITS]);
    await pass(30);
    expect(door.run).toHaveBeenCalledTimes(1);
  });

  it('a second or two late is no sleep', async () => {
    switchOn(await waits());
    await pass(28);
    vi.setSystemTime(T0 + 38_000);
    await gate.tick();
    expect(door.run).toHaveBeenCalledTimes(1);
  });

  it('a deadline that passed while Overdeck was off starts again, and an hour that still runs goes on', async () => {
    const short = await waits();
    const long = await waits({ writer: { id: 'U3', name: 'Bo' } });
    switchOn(short);
    switchOn(long, 3_600);
    vi.setSystemTime(T0 + 600_000);
    gate = makeGate();
    expect((await entry(short))?.automatic?.countdown?.endsAt).toBe(new Date(T0 + 30_000).toISOString());
    await gate.tick();
    expect((await entry(short))?.automatic?.countdown?.endsAt).toBe(new Date(T0 + 630_000).toISOString());
    expect((await entry(long))?.automatic?.countdown).toEqual({ endsAt: new Date(T0 + 3_600_000).toISOString(), seconds: 3_600 });
    expect(door.run).not.toHaveBeenCalled();
  });

  it('files that are read again after a restart do not end a countdown, and nothing goes before they are there', async () => {
    const id = await waits({ fileRefs: [FILE] });
    await loaded();
    switchOn(id, 60);
    gate = makeGate();
    await gate.tick();
    expect((await entry(id))?.automatic?.countdown?.endsAt).toBe(new Date(T0 + 60_000).toISOString());
    await pass(60);
    expect(door.run).not.toHaveBeenCalled();
    expect((await entry(id))?.automatic?.countdown).toBeNull();
    gate.sweep();
    await gate.idle();
    expect((await entry(id))?.automatic?.countdown).toEqual({ endsAt: new Date(T0 + 120_000).toISOString(), seconds: 60 });
    expect(door.files.load).toHaveBeenCalledTimes(1);
  });

  it('a clock that was set back starts the countdown again', async () => {
    const id = await waits();
    switchOn(id);
    vi.setSystemTime(T0 - 3_600_000);
    await gate.tick();
    expect((await entry(id))?.automatic?.countdown?.endsAt).toBe(new Date(T0 - 3_570_000).toISOString());
  });

  it('a dashboard that is not the primary one starts nothing', async () => {
    const other = makeGate();
    const id = await waits();
    other.switchOn(OWNER, id, { seconds: 30 });
    expect((await entry(id))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null });
    await gate.tick();
    expect((await entry(id))?.automatic?.countdown).not.toBeNull();
  });

  it('counts by its own timer, with no page open', async () => {
    const { approvalGate } = await import('../approval-gate.js');
    const off = approvalGate.register(door);
    const stop = startApprovalGate();
    const id = await waits();
    approvalGate.switchOn(OWNER, id, { seconds: 5 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(door.run).toHaveBeenCalledTimes(1);
    stop();
    off();
  });
});

describe('what is written down', () => {
  it('has ids and outcomes only', async () => {
    const id = await waits();
    switchOn(id);
    await pass(30);
    for (const line of lines) expect(line).toMatch(/^\[to-approve\] m-\S+ [a-z_]+$/);
    expect(lines.map((line) => line.split(' ')[2])).toEqual(['waits', 'automatic_on', 'countdown_started', 'sent']);
  });

  it('an entry from before the countdown that was not delivered waits for the owner', async () => {
    const id = await waits();
    const db = getOverdeckDatabase();
    for (const column of ['auto_at', 'auto_seconds', 'auto_off', 'auto_told']) db.exec(`ALTER TABLE foreign_messages DROP COLUMN ${column}`);
    db.prepare("UPDATE foreign_messages SET last_error = 'Not sent.' WHERE id = ?").run(id);
    closeOverdeckDatabase();
    switchOn(id);
    await pass(60);
    expect(door.run).not.toHaveBeenCalled();
    expect(getForeignMessage(id)).toMatchObject({ autoOff: 'failed', autoAtMs: null });
  });

  it.each([[5, '5 seconds'], [90, '90 seconds'], [119, '119 seconds'], [120, '2 minutes'], [150, '150 seconds'], [3_600, '60 minutes']])('names %i seconds as %s', (seconds, words) => {
    expect(countdownWords(seconds)).toBe(words);
  });
});
