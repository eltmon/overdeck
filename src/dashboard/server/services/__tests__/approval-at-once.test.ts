/** PAN-8465: messages of Overdeck go out at once, unless the owner chose to see them first. Nothing hangs in a card. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: vi.fn() }));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { DEFAULT_NORMALIZED_INTEGRATIONS, normalizeIntegrationsConfig } from '../../../../lib/config-yaml/integrations.js';
import { claimForeignMessage, getForeignMessage, insertForeignMessage } from '../../../../lib/overdeck/foreign-message-records.js';
import { resetOperatorAnswers } from '../../../../lib/push/operator-answers.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { AT_ONCE_PER_HOUR, AT_ONCE_WHY } from '../approval-at-once.js';
import { type ApprovalGate, type GateDoor, makeApprovalGate, WRITER_TEXT } from '../approval-gate.js';
import type { PreparedMessage } from '../approval-kept-answers.js';
import { keptFiles, loaderFor } from '../chat-answer-files.js';
import { chatFileKey, ChatFiles } from '../chat-files.js';

const T0 = Date.parse('2027-01-01T12:00:00.000Z');
const OWNER: DashboardCredential = { kind: 'root-session' };
const ED = { id: 'U1', name: 'Ed' };
const MIA = { id: 'U2', name: 'Mia' };
const DOORS = ['slack', 'google-chat'] as const;
type Door = (typeof DOORS)[number];

interface Payload { readonly event: string }

let db: OverdeckTestDb;
let dir: string;
let files: ChatFiles;
let gate: ApprovalGate;
let showFirst: boolean;
let ids: number;
let count: number;
/** What the place got, in its order. */
let posts: string[];
/** The lines that the gate wrote in the thread. */
let told: string[];
/** The words of Overdeck for a conversation. */
let notices: string[];
const postAnswer = vi.fn<NonNullable<GateDoor<Payload>['postAnswer']>>();
const postFiles = vi.fn<NonNullable<GateDoor<Payload>['postFiles']>>();
const mayRepeat = vi.fn<NonNullable<GateDoor<Payload>['mayRepeat']>>();
const saveShowFirst = vi.fn(async (next: boolean) => { showFirst = next; });

function startGate(): ApprovalGate {
  files = new ChatFiles({ root: () => join(dir, 'chat-files') });
  const made = makeApprovalGate({
    now: Date.now, newId: () => `m-${(ids += 1)}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files,
    people: { members: async () => null, isOutside: async () => false }, showFirst: () => showFirst, saveShowFirst, log: () => undefined,
  });
  for (const name of DOORS) {
    made.register<Payload>({
      name, account: () => 'T1', allowed: async () => true, current: async () => 'same', run: async () => ({ ok: true }),
      tell: async (_payload, text) => { told.push(text); }, postAnswer, postFiles, mayRepeat,
    });
  }
  made.tellConversations((conversation, text) => { notices.push(`${conversation}: ${text}`); });
  return made;
}

/** A file that the conversation named, as it is kept. */
async function fileSet(door: Door, content = 'a,b') {
  const n = (count += 1);
  const key = chatFileKey(door, 'T1', `answer:${n}`);
  const path = join(dir, `budget-${n}.csv`);
  await writeFile(path, content);
  return { path, kept: keptFiles(key, await files.load(key, [{ name: 'budget.csv', type: null, size: null, ref: path }], loaderFor(door, [dir]))) };
}

const prepared = (door: Door, more: Partial<PreparedMessage> = {}): PreparedMessage => {
  const n = (count += 1);
  return {
    id: `p${n}`, tieId: `tie ${door}`, door, payload: { event: `prepared ${n}` } satisfies Payload, owner: ED, place: { key: '#web', label: '#web' }, threadKey: `new ${n}`,
    conversation: 'otter', text: `message ${n}`, to: null, person: null, ...more,
  };
};

/** A question of the owner, which passes without a card, and the answer to it. */
function answerOwner(door: Door, text: string, more: Parameters<ApprovalGate['keepAnswer']>[3]): boolean {
  const n = (count += 1);
  return gate.keepAnswer({ door, payload: { event: `own ${n}` } satisfies Payload, writer: ED, place: { key: '#web', label: '#web' }, threadKey: 't', conversation: 'otter' }, `q${n}`, text, more);
}

/** A message of somebody else, which waits. */
async function writes(door: Door): Promise<string> {
  const event = `question ${(count += 1)}`;
  const admission = await gate.admit({
    door, eventKey: event, payload: { event } satisfies Payload, writer: MIA, owner: ED,
    read: async () => ({ target: { issueId: null, conversation: 'otter', projectKey: null, projects: [] }, place: { key: '#web', label: '#web' }, threadKey: event, text: event }),
  });
  if (!('waits' in admission)) throw new Error('it did not wait');
  return admission.waits;
}

const feed = (): Promise<ToApproveFeed> => gate.feed();
/** Moves the clock until the result is there. The second try waits on a timer, the files on the disk. */
async function settled<T>(result: Promise<T>): Promise<T> {
  let isDone = false;
  void result.finally(() => { isDone = true; });
  while (!isDone) {
    await vi.advanceTimersByTimeAsync(500);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return result;
}
const approveFirst = async (answerFirst?: boolean): Promise<void> => {
  const [entry] = (await feed()).entries;
  expect((await gate.approve(OWNER, entry!.id, { revision: entry!.revision, ...(answerFirst === undefined ? {} : { answerFirst }) })).status).toBe(200);
  await gate.idle();
};

beforeEach(async () => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.resetAllMocks();
  db = setupOverdeckTestDb();
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-8465-at-once-')));
  showFirst = false;
  ids = 0;
  count = 0;
  posts = [];
  told = [];
  notices = [];
  saveShowFirst.mockImplementation(async (next) => { showFirst = next; });
  postAnswer.mockImplementation(async (_payload, text) => { posts.push(text); });
  postFiles.mockImplementation(async (_payload, sent, { arrived }) => {
    for (const { name, bytes } of sent) {
      posts.push(`${name}: ${String(bytes)}`);
      arrived(name);
    }
  });
  mayRepeat.mockReturnValue(false);
  resetOperatorAnswers();
  gate = startGate();
});
afterEach(async () => {
  await gate.idle();
  vi.useRealTimers();
  teardownOverdeckTestDb(db);
  await rm(dir, { recursive: true, force: true });
});

describe('the setting', () => {
  it('is off without the key, and reads the key', () => {
    expect(DEFAULT_NORMALIZED_INTEGRATIONS.outgoing).toEqual({ showFirst: false, questionsInSharedPlaces: false });
    expect(normalizeIntegrationsConfig({ slack: { delegation: true } }, DEFAULT_NORMALIZED_INTEGRATIONS).outgoing).toEqual({ showFirst: false, questionsInSharedPlaces: false });
    expect(normalizeIntegrationsConfig({ outgoing: { show_first: true } }, DEFAULT_NORMALIZED_INTEGRATIONS).outgoing).toEqual({ showFirst: true, questionsInSharedPlaces: false });
    expect(() => normalizeIntegrationsConfig({ outgoing: { show_first: 'yes' as never } }, DEFAULT_NORMALIZED_INTEGRATIONS)).toThrow('integrations.outgoing.show_first must be true or false');
  });

  it('is changed only by a person, and the feed says how it is', async () => {
    expect((await feed()).showFirst).toBe(false);
    expect(await gate.changePeople({ kind: 'internal-token' }, { showFirst: true })).toMatchObject({ status: 403 });
    expect(await gate.changePeople(OWNER, { showFirst: 'yes' })).toMatchObject({ status: 400 });
    expect(saveShowFirst).not.toHaveBeenCalled();
    expect(await gate.changePeople(OWNER, { showFirst: true })).toMatchObject({ status: 200, body: { showFirst: true } });
    expect((await feed()).showFirst).toBe(true);
  });
});

describe.each(DOORS)('a message of Overdeck to %s', (door) => {
  it('goes out at once with its file, whomever it is for, with no card and nothing under Decided', async () => {
    const own = await fileSet(door);
    expect(answerOwner(door, 'For you.', { files: own.kept, conversation: 'otter' })).toBe(true);
    await gate.idle();
    const asked = await writes(door);
    await approveFirst();
    const theirs = await fileSet(door);
    expect(gate.keepAnswer({ entryId: asked }, 'q-mia', 'For Mia.', { files: theirs.kept, conversation: 'otter' })).toBe(true);
    await gate.idle();
    const withFile = await fileSet(door);
    expect(await gate.sendPrepared(prepared(door, { text: 'A later one.', files: withFile.kept, person: MIA }))).toBeNull();
    expect(await gate.sendPrepared(prepared(door, { text: 'A new thread.' }))).toBeNull();

    expect(posts).toEqual(['budget.csv: a,b', 'For you.', 'budget.csv: a,b', 'For Mia.', 'budget.csv: a,b', 'A later one.', 'A new thread.']);
    const now = await feed();
    expect(now.entries).toEqual([]);
    expect(now.decided.map(({ id }) => id)).toEqual([asked]);
    expect(notices).toEqual([]);
    expect(told.filter((line) => line !== WRITER_TEXT.approved('Ed'))).toEqual([expect.stringContaining('waits')]);
  });

  it('waits as before with the setting on, and nothing is posted', async () => {
    showFirst = true;
    const own = await fileSet(door);
    answerOwner(door, 'For you.', { files: own.kept, conversation: 'otter' });
    expect(gate.keepPrepared(prepared(door, { text: 'A new thread.' }))).toBe('waits');
    await gate.idle();
    expect((await feed()).entries.map(({ text, status }) => `${status}: ${text}`)).toEqual(['waiting: For you.', 'waiting: A new thread.']);
    expect(posts).toEqual([]);
  });

  it('of another person still waits', async () => {
    const id = await writes(door);
    expect((await feed()).entries).toEqual([expect.objectContaining({ id, kind: 'message', status: 'waiting' })]);
    expect((await feed()).entries[0]).not.toHaveProperty('newOnesGoOut');
  });
});

describe('the answer to a message that was approved with "Show me the answer first"', () => {
  it('waits also with the setting off, and the box is not remembered for the place', async () => {
    showFirst = true;
    await writes('slack');
    await approveFirst(true);
    await writes('slack');
    expect((await feed()).entries[0]).toMatchObject({ answerFirst: true });
    showFirst = false;
    const other = await writes('google-chat');
    expect((await feed()).entries.find(({ id }) => id === other)).toMatchObject({ answerFirst: false });
    await approveFirstOf(other, true);
    expect(gate.holdAnswer([other], 'q', 'Read me.')).toBe(true);
    await gate.idle();
    expect((await feed()).entries.map(({ text }) => text)).toContain('Read me.');
    expect(posts).toEqual([]);
    showFirst = true;
    const next = await writes('google-chat');
    expect((await feed()).entries.find(({ id }) => id === next)).toMatchObject({ answerFirst: false });
  });

  const approveFirstOf = async (id: string, answerFirst: boolean): Promise<void> => {
    expect((await gate.approve(OWNER, id, { revision: 1, answerFirst })).status).toBe(200);
    await gate.idle();
  };
});

describe('what cannot go out', () => {
  it('a text with a secret sends nothing, and the conversation is told', async () => {
    expect(await gate.sendPrepared(prepared('slack', { text: 'The key is hidden.', secret: true }))).toEqual({ why: AT_ONCE_WHY.secret });
    const own = await fileSet('slack');
    answerOwner('slack', 'With a key.', { files: own.kept, secret: true, conversation: 'otter' });
    await gate.idle();
    expect(posts).toEqual([]);
    expect(told).toEqual([WRITER_TEXT.answerNotSent]);
    expect(notices).toEqual([expect.stringMatching(/^otter: From Overdeck: your answer to chat message q\d+ in #web \(Slack\) was not sent\. The check for keys and passwords found something.*prepare_chat_message with reply_to "q\d+"\.$/)]);
    expect((await feed()).entries).toEqual([]);
    expect((await feed()).decided).toEqual([]);
  });

  it('a file that changed since it was named sends nothing', async () => {
    const changed = await fileSet('slack');
    await writeFile(changed.path, 'other');
    expect(await gate.sendPrepared(prepared('slack', { files: changed.kept }))).toEqual({ why: AT_ONCE_WHY.changed('budget.csv') });
    expect(posts).toEqual([]);
    expect((await feed()).entries).toEqual([]);
  });

  it('tries a failed post once more only when the door says it cannot double, and never a third time', async () => {
    postAnswer.mockRejectedValue(new Error('Slack is busy.'));
    expect(await gate.sendPrepared(prepared('slack'))).toEqual({ why: AT_ONCE_WHY.failed('Slack', 'Slack is busy.') });
    expect(postAnswer).toHaveBeenCalledTimes(1);

    mayRepeat.mockReturnValue(true);
    postAnswer.mockClear();
    expect(await settled(gate.sendPrepared(prepared('slack')))).toEqual({ why: AT_ONCE_WHY.failed('Slack', 'Slack is busy.') });
    expect(postAnswer).toHaveBeenCalledTimes(2);
    expect((await feed()).entries).toEqual([]);
  });

  it('a second try does not send a file again that arrived', async () => {
    mayRepeat.mockReturnValue(true);
    postAnswer.mockRejectedValueOnce(new Error('busy'));
    const one = await fileSet('slack');
    expect(await settled(gate.sendPrepared(prepared('slack', { text: 'Here.', files: one.kept })))).toBeNull();
    expect(posts).toEqual(['budget.csv: a,b', 'Here.']);
    expect(mayRepeat).toHaveBeenCalledWith(expect.any(Error), 'text');
  });

  it(`ends a loop at ${AT_ONCE_PER_HOUR} messages of one conversation an hour`, async () => {
    for (let n = 0; n < AT_ONCE_PER_HOUR; n += 1) expect(await gate.sendPrepared(prepared('slack'))).toBeNull();
    expect(await gate.sendPrepared(prepared('slack'))).toEqual({ why: AT_ONCE_WHY.limit });
    expect(posts).toHaveLength(AT_ONCE_PER_HOUR);
    // Another conversation has its own count, and an hour later this one has a new one.
    expect(await gate.sendPrepared(prepared('slack', { conversation: 'badger' }))).toBeNull();
    vi.setSystemTime(Date.now() + 61 * 60_000);
    expect(await gate.sendPrepared(prepared('slack'))).toBeNull();
  });

  it('after a restart, sends what never began and reports what was cut off', async () => {
    const row = (id: string): void => void insertForeignMessage({
      id, eventKey: `prepared:${id}`, kind: 'answer', parentId: null, door: 'slack', payload: { event: id } satisfies Payload, writerId: ED.id, writerName: ED.name, placeKey: '#web', placeLabel: '#web', threadKey: id, text: id,
      target: { issueId: null, conversation: 'otter', projectKey: null, projects: [] },
      context: { ownerName: ED.name, quoted: null, thread: null, files: 0, prepared: { tieId: 't', to: null }, atOnce: { conversation: 'otter', messageId: null } },
      answerFirst: false, arrivedAtMs: Date.now(),
    });
    row('never began');
    row('cut off');
    expect(claimForeignMessage('cut off', 1, { editedText: null, answerFirst: false, nowMs: Date.now() })).toBe(true);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    gate = startGate();
    await gate.sweep();
    await gate.idle();
    await gate.sweep();
    await gate.idle();
    expect(posts).toEqual(['never began']);
    expect(getForeignMessage('cut off')).toMatchObject({ status: 'expired' });
    expect(notices).toEqual([`otter: From Overdeck: your message for #web (Slack) was not sent. ${AT_ONCE_WHY.cutOff} To send it, use the tool prepare_chat_message.`]);
    expect((await feed()).entries).toEqual([]);
  });
});

describe('a card that waits from before', () => {
  it('stays, says that new ones go out by themselves, runs no countdown and takes no new one', async () => {
    showFirst = true;
    expect(gate.keepPrepared(prepared('slack', { text: 'From before.', person: MIA }))).toBe('waits');
    const [before] = (await feed()).entries;
    expect(before).not.toHaveProperty('newOnesGoOut');
    expect((await gate.switchOn(OWNER, before!.id, { seconds: 30 })).status).toBe(200);
    showFirst = false;
    expect(await gate.sendPrepared(prepared('slack', { text: 'A new one.' }))).toBeNull();
    for (let second = 0; second < 120; second += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      await gate.tick();
    }
    await gate.idle();
    const [after] = (await feed()).entries;
    expect(after).toMatchObject({ id: before!.id, status: 'waiting', newOnesGoOut: true });
    expect(after).not.toHaveProperty('automatic');
    expect(await gate.switchOn(OWNER, before!.id, { seconds: 30 })).toMatchObject({ status: 409 });
    expect(posts).toEqual(['A new one.']);
    // The owner can still send it.
    expect((await gate.approve(OWNER, before!.id, { revision: after!.revision })).status).toBe(200);
    await gate.idle();
    expect(posts).toEqual(['A new one.', 'From before.']);
  });
});
