/** PAN-8410: messages of Overdeck for a chosen person go out by themselves, exactly as the card shows them, or wait. */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { ToApproveEntry, ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: vi.fn() }));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { getForeignMessage, listForeignMessageRecipients } from '../../../../lib/overdeck/foreign-message-records.js';
import { getOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { operatorAnsweredBetween, resetOperatorAnswers } from '../../../../lib/push/operator-answers.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { answerWaitsText } from '../approval-answer-line.js';
import { type ApprovalGate, DELIVERY_OVERDUE_MS, type GateDoor, makeApprovalGate } from '../approval-gate.js';
import { type PlacePeople, PlaceTooBig } from '../approval-last-look.js';
import { OUTGOING_PER_HOUR } from '../approval-outgoing.js';
import { keptFiles, loaderFor } from '../chat-answer-files.js';
import { chatFileKey, ChatFiles } from '../chat-files.js';

const T0 = Date.parse('2026-12-30T12:00:00.000Z');
const OWNER: DashboardCredential = { kind: 'root-session' };
const MIA = { id: 'U2', name: 'Mia' };
const ED = { id: 'U1', name: 'Ed' };
const ANSWER_WAITS = answerWaitsText('Ed');

type Kind = 'answer' | 'prepared';
const KINDS: readonly Kind[] = ['answer', 'prepared'];

interface Payload { readonly event: string }
interface Kept {
  readonly person?: { readonly id: string; readonly name: string | null } | null;
  /** The content of the one file; null: none, which only a prepared message can be. */
  readonly file?: string | null;
  /** The file is an archive of Google Chat. With a zero byte in it, it goes out as a download link. */
  readonly link?: true;
  readonly secret?: true;
  readonly mixed?: true;
  readonly place?: string;
  readonly text?: string;
  /** The conversation that prepared it. One message waits for each. */
  readonly tie?: string;
}

let db: OverdeckTestDb;
let dir: string;
let files: ChatFiles;
let gate: ApprovalGate;
let count: number;
let ids: number;
let lines: string[];
/** What the place got, in its order. */
let posts: string[];
let told: string[];
const members = vi.fn<PlacePeople['members']>();
const isOutside = vi.fn<PlacePeople['isOutside']>();
const allows = vi.fn<NonNullable<GateDoor<Payload>['allows']>>();
const postFiles = vi.fn<NonNullable<GateDoor<Payload>['postFiles']>>();
const run = vi.fn<GateDoor<Payload>['run']>();

/** The gate of a dashboard that has just started. The entries are in the database, the files on the disk. */
function startGate(): ApprovalGate {
  files = new ChatFiles({ root: () => join(dir, 'chat-files') });
  const made = makeApprovalGate({
    showFirst: () => true, saveShowFirst: async () => undefined,
    now: Date.now, newId: () => `m-${(ids += 1)}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files, people: { members, isOutside }, log: (line) => { lines.push(line); },
  });
  made.register<Payload>({
    name: 'slack', account: () => 'T1', allowed: async () => true, allows, current: async () => 'same', run, postFiles,
    tell: async (_payload, text) => { told.push(text); },
    postAnswer: async (_payload, text) => { posts.push(text); },
  });
  return made;
}

/** Seconds go by with the clock of these gates running. */
async function pass(seconds: number, gates: readonly ApprovalGate[] = [gate]): Promise<void> {
  for (let second = 0; second < seconds; second += 1) {
    vi.setSystemTime(Date.now() + 1_000);
    await Promise.all(gates.map((one) => one.tick()));
  }
  await gate.idle();
}

/** A message that somebody wrote, before the owner decides. */
async function writes(person: { readonly id: string; readonly name: string | null } = MIA, place = '#web'): Promise<string> {
  const event = `question ${(count += 1)}`;
  const admission = await gate.admit({
    door: 'slack', eventKey: event, payload: { event } satisfies Payload, writer: person, owner: ED,
    read: async () => ({ target: { issueId: null, conversation: 'otter', projectKey: null, projects: [] }, place: { key: place, label: place }, threadKey: event, text: event }),
  });
  if (!('waits' in admission)) throw new Error('it did not wait');
  return admission.waits;
}

/** Overdeck has a message for somebody. Gives the id of its entry. */
async function keep(kind: Kind, { person = MIA, file = 'a,b', link, secret, mixed, place = '#web', text, tie }: Kept = {}): Promise<string> {
  const n = (count += 1);
  const before = new Set((await feed()).entries.map(({ id }) => id));
  let kept;
  if (file !== null) {
    const key = chatFileKey('slack', 'T1', `answer:${n}`);
    const name = link ? 'budget.zip' : 'budget.csv';
    const path = join(dir, name);
    await writeFile(path, file);
    kept = keptFiles(key, await files.load(key, [{ name, type: null, size: null, ref: path }], loaderFor(link ? 'google-chat' : 'slack', [dir])));
  }
  const why = { ...(secret ? { secret } : {}), ...(kept === undefined ? {} : { files: kept }) };
  if (kind === 'prepared') {
    const to = person === null ? null : { writer: person.id === ED.id ? null : person.name, at: new Date(T0).toISOString() };
    const result = gate.keepPrepared({
      id: `p${n}`, tieId: tie ?? `tie ${n}`, door: 'slack', payload: { event: `prepared ${n}` } satisfies Payload, owner: ED, place: { key: place, label: place }, threadKey: 't', conversation: 'otter',
      text: text ?? `message ${n}`, to, person: person?.id === ED.id ? null : person, ...why,
    });
    expect(['waits', 'replaced']).toContain(result);
  } else {
    if (person === null) throw new Error('an answer has a question');
    let from;
    if (person.id === ED.id) {
      from = { door: 'slack' as const, payload: { event: `own ${n}` } satisfies Payload, writer: ED, place: { key: place, label: place }, threadKey: 't', conversation: 'otter' };
    } else {
      from = { entryId: await writes(person, place) };
      expect((await gate.approve(OWNER, from.entryId, { revision: 1 })).status).toBe(200);
    }
    expect(gate.keepAnswer(from, String(n), text ?? `message ${n}`, { ...why, ...(mixed ? { mixed } : {}) })).toBe(true);
    await gate.idle();
    told = told.filter((line) => line === ANSWER_WAITS);
    resetOperatorAnswers();
  }
  await gate.idle();
  return (await feed()).entries.find(({ id }) => !before.has(id))!.id;
}

const feed = (): Promise<ToApproveFeed> => gate.feed();
const entry = async (id: string): Promise<ToApproveEntry | undefined> => (await feed()).entries.find((one) => one.id === id);
const switchOn = async (id: string, seconds = 30, credential: DashboardCredential | null = OWNER) => gate.switchOn(credential, id, { seconds });
const removeRule = (): void => void expect(gate.changePeople(OWNER, { id: listForeignMessageRecipients()[0]!.id, remove: true }).status).toBe(200);
const counts = async (id: string): Promise<boolean> => ((await entry(id))?.automatic?.countdown ?? null) !== null;

beforeEach(async () => {
  vi.useFakeTimers({ now: T0, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.resetAllMocks();
  db = setupOverdeckTestDb();
  dir = await realpath(await mkdtemp(join(tmpdir(), 'pan-8410-outgoing-')));
  members.mockResolvedValue(['U1', 'U2']);
  isOutside.mockResolvedValue(true);
  allows.mockResolvedValue(true);
  run.mockResolvedValue({ ok: true });
  postFiles.mockImplementation(async (_payload, sent, { arrived }) => {
    for (const { name, bytes } of sent) {
      posts.push(`${name}: ${String(bytes)}`);
      arrived(name);
    }
  });
  count = 0;
  ids = 0;
  lines = [];
  posts = [];
  told = [];
  resetOperatorAnswers();
  gate = startGate();
  await gate.tick();
});
afterEach(async () => {
  vi.useRealTimers();
  teardownOverdeckTestDb(db);
  await rm(dir, { recursive: true, force: true });
});

describe.each(KINDS)('a message of Overdeck (%s)', (kind) => {
  it('goes out after the countdown with its files, once, and nobody is told that the owner sent it', async () => {
    const id = await keep(kind, { text: 'Here it is.' });
    expect(await entry(id)).toMatchObject({ outgoing: { person: MIA, waits: null }, automatic: { rule: null, countdown: null, stopped: null } });
    const result = await switchOn(id);
    expect(result).toMatchObject({ status: 200, body: { people: [], paused: false, recipients: [{ id: expect.stringMatching(/^o-/), service: 'slack', personId: 'U2', personName: 'Mia', placeLabel: '#web', seconds: 30, since: new Date(T0).toISOString() }] } });
    expect((await entry(id))?.automatic).toEqual({ rule: { id: expect.stringMatching(/^o-/), seconds: 30 }, countdown: { endsAt: new Date(T0 + 30_000).toISOString(), seconds: 30 }, stopped: null });
    const before = [...told];
    await pass(29);
    expect(posts).toEqual([]);
    await pass(60);
    expect(posts).toEqual(['budget.csv: a,b', 'Here it is.']);
    expect(told).toEqual(before);
    expect((await feed()).decided.find((one) => one.id === id)).toMatchObject({ status: 'sent', automaticAfter: 30, files: { passedOn: ['budget.csv'], left: [] } });
    expect(operatorAnsweredBetween(`msg:${id}`, T0, Date.now())).toBe(false);
    expect(lines.join('\n')).not.toMatch(/Here it is|budget|Mia|#web|U2/);
  });

  it('a rule for the writer\'s messages sends no answer', async () => {
    expect(await gate.switchOn(OWNER, await writes(), { seconds: 30 })).toMatchObject({ status: 200 });
    const id = await keep(kind);
    await pass(120);
    expect(await entry(id)).toMatchObject({ status: 'waiting', automatic: { rule: null, countdown: null } });
    expect(posts).toEqual([]);
  });

  it('a rule here lets no message in, and holds for one person in one place', async () => {
    await switchOn(await keep(kind));
    const others = [await keep(kind, { person: { id: 'U9', name: 'Mia' } }), await keep(kind, { place: '#all' })];
    const question = await writes();
    await pass(60);
    expect(posts).toHaveLength(2);
    for (const id of others) expect((await entry(id))?.automatic).toEqual({ rule: null, countdown: null, stopped: null });
    expect((await entry(question))?.automatic).toEqual({ rule: null, countdown: null, stopped: null });
    expect(getForeignMessage(question)?.status).toBe('waiting');
  });

  it('a hidden word and a file left out for a secret keep it waiting', async () => {
    await switchOn(await keep(kind));
    const id = await keep(kind, { secret: true });
    await pass(60);
    expect(posts).toHaveLength(2);
    expect(await entry(id)).toMatchObject({ outgoing: { waits: 'The check for keys and passwords found something, so it waits for you.' }, automatic: { rule: { seconds: 30 }, countdown: null, stopped: null } });
  });

  it('a file that goes out as a download link keeps it waiting for the press of the owner (PAN-8329)', async () => {
    await switchOn(await keep(kind));
    const id = await keep(kind, { link: true, file: 'PK\0', text: 'The archive.' });
    await pass(60);
    expect(posts).toHaveLength(2);
    expect(await entry(id)).toMatchObject({
      status: 'waiting', outgoing: { waits: 'A file goes out as a download link, which also works outside this space, so it waits for you.' }, automatic: { rule: { seconds: 30 }, countdown: null, stopped: null },
    });
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true, linksShown: true })).status).toBe(200);
    expect(posts.slice(2)).toEqual(['budget.zip: PK\0', 'The archive.']);
  });

  it.each([['changed', () => writeFile(join(dir, 'budget.csv'), 'a,b,c')], ['is gone', () => rm(join(dir, 'budget.csv'))]])(
    'a file that %s keeps it waiting, and the corrected message counts', async (_what, change) => {
      const id = await keep(kind, { tie: 'one' });
      await switchOn(id);
      await pass(10);
      await change();
      await pass(60);
      expect(posts).toEqual([]);
      expect(await entry(id)).toMatchObject({
        status: 'waiting', lastError: 'Not sent: budget.csv changed on the computer after the conversation named it. The card shows it as it was.', automatic: { countdown: null, stopped: 'failed' },
      });
      const next = await keep(kind, { tie: 'one', file: 'new' });
      expect(await counts(next)).toBe(true);
      await pass(30);
      expect(posts[0]).toBe('budget.csv: new');
      expect(getForeignMessage(id)?.status).toBe(kind === 'prepared' ? 'withdrawn' : 'waiting');
    });

  it('somebody from outside who joined keeps it waiting; off and on starts anew', async () => {
    const id = await keep(kind);
    await switchOn(id);
    members.mockResolvedValue(['U1', 'U2', 'U-GUEST']);
    await pass(30);
    expect(posts).toEqual([]);
    expect(isOutside.mock.calls.map(([, who]) => who)).toEqual(['U-GUEST']);
    expect((await entry(id))?.lastError).toContain('somebody from outside your organization joined #web');
    // The same rule again is no new yes.
    await switchOn(id, 20);
    await pass(60);
    expect(posts).toEqual([]);
    removeRule();
    await switchOn(id);
    expect(await entry(id)).toMatchObject({ lastError: null, automatic: { countdown: { seconds: 30 }, stopped: null } });
    await pass(30);
    expect(posts).toHaveLength(2);
  });

  it('somebody who was taken off the list gets nothing', async () => {
    const id = await keep(kind);
    await switchOn(id);
    allows.mockResolvedValue(false);
    await pass(60);
    expect(posts).toEqual([]);
    expect((await entry(id))?.lastError).toBe('Not sent: Mia is not on your list any more.');
  });

  it('the place gets the bytes that the card shows', async () => {
    const id = await keep(kind, { file: 'the first' });
    await switchOn(id);
    const card = await gate.file(OWNER, id, 1);
    await pass(30);
    expect('file' in card && String(card.file.bytes)).toBe('the first');
    expect(postFiles.mock.calls[0]![1]).toEqual(['file' in card ? card.file : null]);
  });

  it('after 11 seconds away it counts again in full', async () => {
    const id = await keep(kind);
    await switchOn(id);
    await pass(25);
    vi.setSystemTime(Date.now() + 11_000);
    await gate.tick();
    expect(posts).toEqual([]);
    expect((await entry(id))?.automatic?.countdown).toEqual({ endsAt: new Date(T0 + 66_000).toISOString(), seconds: 30 });
    await pass(30);
    expect(posts).toHaveLength(2);
  });

  it('a sleep during the last look sends nothing before it counted again', async () => {
    const id = await keep(kind);
    await switchOn(id);
    members.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 20_000);
      return ['U1', 'U2'];
    });
    await pass(30);
    expect(posts).toEqual([]);
    await pass(1);
    expect((await entry(id))?.automatic?.countdown?.seconds).toBe(30);
    await pass(30);
    expect(posts).toHaveLength(2);
  });

  it('after a restart it goes on, and its thread does not hear that it waits', async () => {
    await switchOn(await keep(kind));
    const id = await keep(kind);
    told = [];
    await pass(5);
    gate = startGate();
    await gate.tick();
    expect(await counts(id)).toBe(true);
    gate.sweep();
    await gate.idle();
    await pass(60);
    expect(posts).toHaveLength(4);
    expect(told).toEqual([]);
  });

  it('two dashboards and a press send it once', async () => {
    const other = startGate();
    await other.tick();
    const id = await keep(kind);
    other.sweep();
    await other.idle();
    await switchOn(id);
    await pass(29, [gate, other]);
    vi.setSystemTime(Date.now() + 1_000);
    await Promise.all([gate.tick(), other.tick(), gate.approve(OWNER, id, { revision: 1, withFiles: true })]);
    await pass(60, [gate, other]);
    expect(posts).toHaveLength(2);
  });

  it('the seventh in an hour waits, also among ones that count, and stays so after the hour', async () => {
    expect(OUTGOING_PER_HOUR).toBe(6);
    await switchOn(await keep(kind), 5);
    for (let n = 0; n < 2; n += 1) await keep(kind);
    await pass(20);
    expect(posts).toHaveLength(6);
    const counting = [await keep(kind), await keep(kind), await keep(kind)];
    told = [];
    const seventh = await keep(kind);
    expect(await Promise.all(counting.map(counts))).toEqual([true, true, true]);
    expect(await entry(seventh)).toMatchObject({
      outgoing: { waits: 'Within an hour, 6 messages for Mia went out by themselves or count now, so it waits for you.' }, automatic: { countdown: null, stopped: null },
    });
    expect(told).toEqual(kind === 'answer' ? [ANSWER_WAITS] : []);
    await pass(3_700);
    expect(posts).toHaveLength(12);
    expect(getForeignMessage(seventh)?.status).toBe('waiting');
    // A new one counts again, and what the owner sends does not use up the number.
    expect((await gate.approve(OWNER, seventh, { revision: 1, withFiles: true })).status).toBe(200);
    for (let n = 0; n < OUTGOING_PER_HOUR; n += 1) expect(await counts(await keep(kind))).toBe(true);
  });

  it('Wait for me, Pause all and Remove stop it', async () => {
    const id = await keep(kind);
    await switchOn(id);
    expect(gate.changePeople(OWNER, { paused: true })).toMatchObject({ body: { paused: true } });
    await pass(60);
    expect(await counts(id)).toBe(false);
    gate.changePeople(OWNER, { paused: false });
    expect(await counts(id)).toBe(true);
    expect(gate.hold(OWNER, id, { revision: 1 }).status).toBe(200);
    expect((await entry(id))?.automatic).toMatchObject({ rule: { seconds: 30 }, countdown: null, stopped: 'owner' });
    const next = await keep(kind);
    expect(gate.changePeople(OWNER, { id: listForeignMessageRecipients()[0]!.id, seconds: 60 })).toMatchObject({ body: { recipients: [{ seconds: 60 }] } });
    removeRule();
    expect(await counts(next)).toBe(false);
    await pass(120);
    expect(posts).toEqual([]);
  });

  it('a countdown that was stopped while it looked sends nothing', async () => {
    const id = await keep(kind);
    await switchOn(id);
    members.mockImplementationOnce(async () => {
      gate.hold(OWNER, id, { revision: 1 });
      return ['U1', 'U2'];
    });
    await pass(60);
    expect(posts).toEqual([]);
    expect(await entry(id)).toMatchObject({ lastError: null, automatic: { stopped: 'owner' } });
  });
});

describe('who it is for', () => {
  const waitsOf = async (id: string) => (await entry(id))?.outgoing;

  it('a new message, a reply to the owner and an old entry wait', async () => {
    const fresh = await keep('prepared', { person: null });
    const own = [await keep('prepared', { person: ED }), await keep('answer', { person: ED })];
    const old = await keep('prepared');
    getOverdeckDatabase().prepare("UPDATE foreign_messages SET context = json_remove(context, '$.outgoing') WHERE id = ?").run(old);
    expect(await waitsOf(fresh)).toEqual({ person: null, waits: 'It starts a new message, and nobody can be sure whom it is for, so it waits for you.' });
    for (const id of own) expect(await waitsOf(id)).toEqual({ person: null, waits: 'It answers your own message, so it waits for you.' });
    expect(await waitsOf(old)).toEqual({ person: null, waits: 'Overdeck kept it before it could send such messages by itself, so it waits for you.' });
    await switchOn(await keep('prepared'));
    for (const id of [fresh, ...own, old]) {
      expect(await entry(id)).not.toHaveProperty('automatic');
      expect(await switchOn(id)).toMatchObject({ status: 400, body: { code: 'no-person' } });
    }
    await pass(60);
    expect(posts).toHaveLength(2);
    expect(listForeignMessageRecipients()).toHaveLength(1);
  });

  it('a mixed turn and the wish to see the answer first keep it waiting', async () => {
    const mixed = await keep('answer', { mixed: true });
    await switchOn(mixed);
    expect(await waitsOf(mixed)).toEqual({ person: MIA, waits: 'Something else was written in the conversation during this turn, so it waits for you.' });
    const question = await writes();
    await gate.approve(OWNER, question, { revision: 1, answerFirst: true });
    const key = chatFileKey('slack', 'T1', 'answer:first');
    const set = await files.load(key, [{ name: 'budget.csv', type: null, size: null, ref: join(dir, 'budget.csv') }], loaderFor('slack', [dir]));
    gate.keepAnswer({ entryId: question }, 'first', 'the answer', { files: keptFiles(key, set) });
    await gate.idle();
    expect((await feed()).entries.at(-1)).toMatchObject({ outgoing: { waits: 'You wanted to see this answer first, so it waits for you.' } });
    await pass(60);
    expect(posts).toEqual([]);
  });

  it('a file that is not on this computer any more keeps it waiting', async () => {
    const id = await keep('answer');
    await switchOn(id);
    await rm(join(dir, 'chat-files'), { recursive: true });
    gate = startGate();
    gate.sweep();
    await gate.idle();
    await pass(60);
    expect(await waitsOf(id)).toMatchObject({ waits: 'Not every file is on this computer any more, so it waits for you.' });
    expect(posts).toEqual([]);
  });

  it('an answer of a managed bot never counts', async () => {
    const question = await writes();
    await gate.approve(OWNER, question, { revision: 1, answerFirst: true });
    await switchOn(await keep('answer'));
    expect(gate.holdAnswer([question], 'bot:1', 'the answer of the bot')).toBe(true);
    const held = (await feed()).entries.find(({ text }) => text === 'the answer of the bot')!;
    expect(held).not.toHaveProperty('outgoing');
    expect(held).not.toHaveProperty('automatic');
    expect(await switchOn(held.id)).toMatchObject({ status: 400, body: { code: 'is-answer' } });
    await pass(120);
    expect(posts).not.toContain('the answer of the bot');
    expect(getForeignMessage(held.id)?.status).toBe('waiting');
  });
});

describe('a prepared message that replaces another one', () => {
  it('Wait for me holds for the message that replaces it', async () => {
    const first = await keep('prepared', { tie: 'one' });
    await switchOn(first);
    gate.hold(OWNER, first, { revision: 1 });
    const second = await keep('prepared', { tie: 'one' });
    expect((await entry(second))?.automatic).toMatchObject({ countdown: null, stopped: 'owner' });
    await pass(60);
    expect(posts).toEqual([]);
  });

  it('one that was cut off or failed never counts, nor the one that replaces it', async () => {
    const failed = await keep('prepared', { tie: 'one' });
    await switchOn(failed);
    postFiles.mockRejectedValueOnce(new Error('the connection broke'));
    await pass(30);
    expect(await entry(failed)).toMatchObject({ status: 'waiting', lastError: expect.stringContaining('Not sent'), automatic: { stopped: 'failed' } });

    const cut = await keep('prepared', { tie: 'two' });
    postFiles.mockReturnValueOnce(new Promise(() => {}));
    vi.setSystemTime(Date.now() + 1_000);
    for (let second = 0; second < 29; second += 1) {
      await gate.tick();
      vi.setSystemTime(Date.now() + 1_000);
    }
    void gate.tick();
    await eventually(() => expect(getForeignMessage(cut)?.status).toBe('sending'));
    gate = startGate();
    vi.setSystemTime(Date.now() + DELIVERY_OVERDUE_MS + 1);
    await gate.tick();
    expect(await entry(cut)).toMatchObject({ status: 'waiting', lastError: expect.stringContaining('it may have arrived') });

    removeRule();
    await switchOn(failed);
    const next = [await keep('prepared', { tie: 'one' }), await keep('prepared', { tie: 'two' })];
    await pass(60);
    expect(posts).toEqual([]);
    for (const id of next) expect(await entry(id)).toMatchObject({ outgoing: { waits: 'An earlier try to send it may have arrived, so it waits for you.' }, automatic: { countdown: null } });
  });
});

describe('the thread', () => {
  it('hears that the answer waits once, and only when it waits', async () => {
    const first = await keep('answer');
    expect(told).toEqual([ANSWER_WAITS]);
    await switchOn(first);
    await pass(30);
    told = [];
    const second = await keep('answer');
    await pass(10);
    expect(told).toEqual([]);
    gate.hold(OWNER, second, { revision: 1 });
    await pass(10);
    expect(told).toEqual([ANSWER_WAITS]);
    told = [];
    await keep('prepared');
    removeRule();
    await keep('prepared');
    await pass(5);
    expect(told).toEqual([]);
  });

  it('hears it also when the last look keeps the answer', async () => {
    await switchOn(await keep('answer'));
    await pass(30);
    told = [];
    await keep('answer');
    allows.mockResolvedValue(false);
    await pass(60);
    expect(told).toEqual([ANSWER_WAITS]);
  });
});

describe('the switch', () => {
  it('an agent, the internal token, a linked machine and a connector cannot switch on, change or remove', async () => {
    const id = await keep('answer');
    await switchOn(await keep('prepared'), 3_600);
    const [rule] = listForeignMessageRecipients();
    const others = [null, { kind: 'internal-token' }, { kind: 'token', tokenId: 't', scopes: ['approve'] }, { kind: 'machine' }, { kind: 'connector' }, { kind: 'member' }] as (DashboardCredential | null)[];
    members.mockClear();
    for (const credential of others) {
      expect(await switchOn(id, 5, credential)).toMatchObject({ status: 403 });
      expect(gate.hold(credential, id, { revision: 1 })).toMatchObject({ status: 403 });
      for (const body of [{ id: rule!.id, seconds: 5 }, { id: rule!.id, remove: true }, { paused: true }]) expect(gate.changePeople(credential, body)).toMatchObject({ status: 403 });
    }
    expect(members).not.toHaveBeenCalled();
    expect(listForeignMessageRecipients()).toEqual([rule]);
  });

  it('is not made when nobody can say who is in the place, or the message was decided meanwhile', async () => {
    const id = await keep('answer');
    for (const error of [new PlaceTooBig(), new Error('offline')]) {
      members.mockRejectedValueOnce(error);
      expect(await switchOn(id)).toMatchObject({ status: 409, body: { code: 'people-not-read' } });
    }
    members.mockImplementationOnce(async () => {
      gate.decline(OWNER, id, { revision: 1 });
      return [];
    });
    expect(await switchOn(id)).toMatchObject({ status: 409, body: { code: 'already-decided' } });
    expect(listForeignMessageRecipients()).toEqual([]);
  });

  it('disconnecting the place ends the rule, and another place keeps its own', async () => {
    const id = await keep('answer');
    await switchOn(id);
    await switchOn(await keep('answer', { place: '#all' }));
    gate.forgetPlace('slack', 'T1', '#web');
    expect((await feed()).recipients).toMatchObject([{ placeLabel: '#all' }]);
    expect(await counts(id)).toBe(false);
    gate.forgetAccount<Payload>('slack', 'T1', { account: () => 'T1', fileKey: () => 'none' });
    expect((await feed()).recipients).toEqual([]);
  });
});
