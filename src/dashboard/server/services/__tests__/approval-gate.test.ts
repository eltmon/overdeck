/** PAN-7881: what waits for the owner, and what one decision does. */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type ChatFileRef, DELEGATION_PROVIDERS, type MessageTarget, type ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { wake } = vi.hoisted(() => ({ wake: vi.fn() }));
vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: wake }));
vi.mock('../approval-gate-facts.js', () => ({ describeTarget: vi.fn((target: object) => target), othersCanWrite: vi.fn(async () => false) }));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { claimForeignMessage, endForeignMessage, foreignCommentStates, getForeignMessage, insertForeignMessage } from '../../../../lib/overdeck/foreign-message-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { AnswerFilesRefused, type AnswerSource, FILES_REFUSED_MS, FILES_SEND_MS } from '../approval-answer-files.js';
import { type ApprovalGate, DELIVERY_OVERDUE_MS, EXPIRES_AFTER_MS, type ForeignMessage, type GateDoor, isPassed, KEPT_AFTER_END_MS, makeApprovalGate, TEXT_ONLY_YES_MS, WAITING_MAX, WAITING_PER_WRITER, type WrittenMessage } from '../approval-gate.js';
import { APPROVAL_SWEEP_MS, startApprovalGate } from '../approval-gate-boot.js';
import type { PreparedMessage } from '../approval-kept-answers.js';
import { chatFileKey, chatFileRefs, ChatFiles } from '../chat-files.js';

const T0 = Date.parse('2026-12-28T12:00:00.000Z');
const OWNER: DashboardCredential = { kind: 'root-session' };
const TARGET: MessageTarget = { issueId: 'PAN-1', conversation: null, projectKey: 'overdeck', projects: [] };
const TALK: MessageTarget = { ...TARGET, issueId: null, conversation: 'otter' };
const oldHome = process.env.OVERDECK_HOME;

let home: string;
let gate: ApprovalGate;
let lines: string[];
let events: number;

function fakeDoor() {
  return {
    name: 'slack' as const,
    account: () => 'T1',
    tell: vi.fn<GateDoor<object>['tell']>(async () => {}),
    allowed: vi.fn<GateDoor<object>['allowed']>(async () => true),
    current: vi.fn<GateDoor<object>['current']>(async () => 'same'),
    run: vi.fn<GateDoor<object>['run']>(async () => ({ ok: true })),
    postAnswer: vi.fn(async (_payload: object, _text: string) => {}),
  };
}
let door: ReturnType<typeof fakeDoor>;

const makeGate = (): ApprovalGate => {
  let ids = 0;
  const prefix = Math.random().toString(36).slice(2, 6);
  return makeApprovalGate({
    showFirst: () => true, saveShowFirst: async () => undefined,
    now: Date.now, newId: () => `m-${prefix}-${++ids}`, describeTarget: (target) => target as never, othersCanWrite: async () => true, files: new ChatFiles(), people: { members: async () => null, isOutside: async () => false }, log: (line) => { lines.push(line); },
  });
};

function message({ writer, owner, ...change }: Partial<WrittenMessage> & Partial<Pick<ForeignMessage, 'writer' | 'owner'>> = {}): ForeignMessage {
  events += 1;
  const text = `fix PAN-1, try ${events}`;
  return {
    door: 'slack', eventKey: `slack:T1:${events}`, payload: { event: events }, writer: writer ?? { id: 'U2', name: 'Mia' }, owner: owner ?? { id: 'U1', name: 'Ed' },
    read: vi.fn(async () => ({ target: TARGET, place: { key: 'C1', label: '#dev' }, threadKey: 'C1:1', text, ...change })),
  };
}

async function waits(change: Parameters<typeof message>[0] = {}): Promise<string> {
  const admission = await gate.admit(message(change));
  if (!('waits' in admission)) throw new Error('it did not wait');
  return admission.waits;
}

const feed = async (): Promise<ToApproveFeed> => (await gate.list(OWNER)).body as ToApproveFeed;
const told = async (): Promise<string[]> => {
  await gate.idle();
  return door.tell.mock.calls.map(([, text]) => text);
};

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7881-gate-'));
  process.env.OVERDECK_HOME = home;
  lines = [];
  events = 0;
  wake.mockClear();
  gate = makeGate();
  door = fakeDoor();
  gate.register(door);
});

afterEach(() => {
  vi.useRealTimers();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

const ANSWER_WAITS = "The answer waits for Ed's approval.";

describe('who waits', () => {
  it.each(DELEGATION_PROVIDERS)('refuses a message of another person in %s while its door is not there (PAN-7892)', async (provider) => {
    await expect(makeGate().admit({ ...message(), door: provider })).rejects.toThrow(`the ${provider} door is not registered`);
    expect((await feed()).entries).toEqual([]);
  });

  it('lets the owner through by id and keeps nothing', async () => {
    const own = message({ writer: { id: 'U1', name: 'Mia' } });
    const admission = await gate.admit(own);
    expect(isPassed(admission) && admission.by).toBe('owner');
    expect(own.read).not.toHaveBeenCalled();
    expect((await feed()).entries).toEqual([]);
  });

  it('lets a message through that no model reads', async () => {
    const admission = await gate.admit(message({ noModel: true }));
    expect(isPassed(admission) && admission.by).toBe('no-model');
  });

  it('keeps everybody waiting when the owner is not known, also one with the name of the owner', async () => {
    await waits({ writer: { id: 'U1', name: 'Ed' }, owner: { id: null, name: null } });
    expect(await told()).toEqual(["Your message waits for the owner's approval. No model has read it."]);
  });

  it('stores the message with what it quotes, tells the writer and runs nothing', async () => {
    const thread = { messages: [{ user: 'U1', text: 'earlier', fromBot: false }], more: false };
    const id = await waits({ context: async () => ({ quoted: 'quoted', thread, files: 2 }) });
    expect((await feed()).entries).toEqual([expect.objectContaining({
      id, kind: 'message', status: 'waiting', revision: 1, repeats: 1, writerName: 'Mia', placeLabel: '#dev', text: 'fix PAN-1, try 1', quoted: 'quoted', thread, files: 2, answerFirst: null, target: TARGET,
    })]);
    expect(await told()).toEqual(["Your message waits for Ed's approval. No model has read it."]);
    expect(door.run).not.toHaveBeenCalled();
  });

  it('makes one entry for an event that is delivered twice', async () => {
    const event = message();
    const first = await gate.admit(event);
    expect(await gate.admit(event)).toEqual(first);
    expect((await feed()).entries).toHaveLength(1);
    expect(await told()).toHaveLength(1);
  });

  it('counts the same text again instead of keeping it twice', async () => {
    const id = await waits({ text: 'again' });
    expect(await waits({ text: 'again' })).toBe(id);
    expect((await feed()).entries).toEqual([expect.objectContaining({ id, repeats: 2 })]);
  });

  it('keeps a message with another chat quote on its own, before and after one without (PAN-8023)', async () => {
    const says = (context?: Record<string, unknown>) => waits({ text: 'please answer', ...(context === undefined ? {} : { context: async () => context }) });
    const first = await says({ quoted: 'one', quotedWriter: 'Mia' });
    const plain = await says();
    const second = await says({ quoted: 'two', quotedWriter: null });
    const missing = await says({ quoted: null, quotedWriter: null, quoteMissing: true });
    // Nobody can say whether two quotes that are missing are one.
    const missingToo = await says({ quoted: null, quotedWriter: null, quoteMissing: true });
    expect(await says()).toBe(plain);
    expect(await says({ quoted: 'one', quotedWriter: 'Mia' })).toBe(first);
    const { entries } = await feed();
    expect(entries.map(({ id, repeats, quoted, quotedWriter, quoteMissing }) => [id, repeats, quoted, quotedWriter, quoteMissing])).toEqual([
      [first, 2, 'one', 'Mia', undefined], [plain, 2, null, undefined, undefined], [second, 1, 'two', null, undefined], [missing, 1, null, null, true], [missingToo, 1, null, null, true],
    ]);
  });

  it('still counts a message again whose quote comes from Linear', async () => {
    const context = async () => ({ quoted: 'the issue' });
    const id = await waits({ text: 'again', context });
    expect(await waits({ text: 'again', context })).toBe(id);
  });

  it('refuses the sixth message of one writer with a text, and takes one of somebody else', async () => {
    for (let i = 0; i < WAITING_PER_WRITER; i += 1) await waits();
    expect(await gate.admit(message())).toEqual({ refused: 'writer_limit' });
    expect((await told()).at(-1)).toBe('You have 5 messages waiting for Ed. Wait until they have answered one.');
    await waits({ writer: { id: 'U3', name: 'Tom' } });
  });

  it('refuses a message when the list is full', async () => {
    for (let i = 0; i < WAITING_MAX; i += 1) await waits({ writer: { id: `W${i}`, name: null } });
    expect(await gate.admit(message())).toEqual({ refused: 'list_full' });
  });

  it('writes no text and no name into the log', async () => {
    await gate.approve(OWNER, await waits(), { revision: 1, text: 'the edit' });
    expect(lines.join('\n')).not.toMatch(/fix PAN-1|Mia|Ed\b|the edit/);
    expect(lines.length).toBeGreaterThan(1);
  });
});

describe('one status line (PAN-8249)', () => {
  const WAITS = "Your message waits for Ed's approval. No model has read it.";
  const APPROVED = 'Ed approved your message. Overdeck works on it now.';
  let status: ReturnType<typeof vi.fn<NonNullable<GateDoor<object>['status']>>>;
  beforeEach(() => {
    status = vi.fn(async () => {});
    gate.register({ ...door, status });
  });

  it('shows "waits" and "approved" as the status of the message, and tells neither', async () => {
    await gate.approve(OWNER, await waits(), { revision: 1 });
    expect(await told()).toEqual([]);
    expect(status.mock.calls).toEqual([[{ event: 1 }, 'waits', WAITS], [{ event: 1 }, 'approved', APPROVED]]);
  });

  it('shows a repeated message on the line of the one that asked first', async () => {
    await waits({ text: 'again' });
    await waits({ text: 'again' });
    expect(await told()).toEqual([]);
    expect(status.mock.calls.map(([payload, shown]) => [payload, shown])).toEqual([[{ event: 1 }, 'waits'], [{ event: 1 }, 'waits']]);
  });

  it('tells a decline, a full list and an approval that starts nothing as posts of their own', async () => {
    await gate.decline(OWNER, await waits(), { revision: 1, reason: 'Not this week.' });
    door.run.mockResolvedValueOnce({ ok: true, nothingStarted: 'PAN-1 is closed.' });
    await gate.approve(OWNER, await waits(), { revision: 1 });
    for (let i = 0; i < WAITING_PER_WRITER; i += 1) await waits();
    await gate.admit(message());
    expect(await told()).toEqual(['Ed declined your message. They wrote: "Not this week."', 'PAN-1 is closed.', 'You have 5 messages waiting for Ed. Wait until they have answered one.']);
    expect(status.mock.calls.map(([, shown]) => shown)).not.toContain('approved');
  });

  it('tells a door without a status only that the message waits (PAN-8484)', async () => {
    gate.register(door);
    await waits({ text: 'again' });
    await gate.approve(OWNER, await waits({ text: 'again' }), { revision: 1 });
    expect(await told()).toEqual([WAITS, WAITS]);
    expect(door.tell.mock.calls.map(([payload]) => payload)).toEqual([{ event: 1 }, { event: 2 }]);
    expect(status).not.toHaveBeenCalled();
  });
});

describe('a decision', () => {
  it('runs the door once for two approvals at the same time', async () => {
    const id = await waits();
    const results = await Promise.all([gate.approve(OWNER, id, { revision: 1 }), gate.approve(OWNER, id, { revision: 1 })]);
    expect(results.map(({ status }) => status)).toEqual([200, 409]);
    expect(door.run).toHaveBeenCalledTimes(1);
    const [payload, as, passed] = door.run.mock.calls[0]!;
    expect(payload).toEqual({ event: 1 });
    expect(as).toMatchObject({ text: 'fix PAN-1, try 1', projectKey: null, writer: { id: 'U2', name: 'Mia' } });
    expect(passed).toEqual({ by: 'approval', entryId: id });
    expect(await told()).toHaveLength(1);
    expect(await feed()).toMatchObject({ entries: [], decided: [{ id, status: 'sent', editedText: null }] });
  });

  it('sends the edited text, keeps both and does not tell the writer of the edit', async () => {
    const id = await waits();
    await gate.approve(OWNER, id, { revision: 1, text: 'fix PAN-1 only' });
    expect(door.run.mock.calls[0]![1].text).toBe('fix PAN-1 only');
    expect((await feed()).decided).toEqual([expect.objectContaining({ text: 'fix PAN-1, try 1', editedText: 'fix PAN-1 only' })]);
    expect((await told()).join()).not.toMatch(/edit|chang/i);
  });

  it('asks again when the writer changed the message', async () => {
    const id = await waits();
    door.current.mockResolvedValueOnce({ text: 'something else' });
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 409, body: { code: 'changed' } });
    expect(door.run).not.toHaveBeenCalled();
    expect((await feed()).entries).toEqual([expect.objectContaining({ text: 'something else', revision: 2, status: 'waiting', lastError: 'Mia changed the message. Read it again.' })]);
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 409, body: { code: 'changed' } });
    expect((await gate.approve(OWNER, id, { revision: 2 })).status).toBe(200);
  });

  it('ends a deleted message as withdrawn', async () => {
    const id = await waits();
    door.current.mockResolvedValueOnce('gone');
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 409, body: { code: 'withdrawn' } });
    expect(door.run).not.toHaveBeenCalled();
    expect((await feed()).decided).toEqual([expect.objectContaining({ id, status: 'withdrawn' })]);
  });

  it('goes on with the text it has when the service cannot say', async () => {
    door.current.mockRejectedValueOnce(new Error('offline'));
    expect((await gate.approve(OWNER, await waits(), { revision: 1 })).status).toBe(200);
  });

  it('declines the message of a writer who left the list, and waits when the list cannot be read', async () => {
    const id = await waits();
    door.allowed.mockRejectedValueOnce(new Error('offline'));
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 502 });
    expect((await feed()).entries).toHaveLength(1);
    door.allowed.mockResolvedValueOnce(false);
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 409, body: { code: 'writer-removed' } });
    expect((await feed()).decided).toEqual([expect.objectContaining({ id, status: 'declined' })]);
    expect(door.run).not.toHaveBeenCalled();
  });

  it.each([
    ['says no', () => door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' }), 'Not sent: the project is gone.'],
    ['throws', () => door.run.mockRejectedValueOnce(new Error('disk full')), 'Not sent: disk full'],
  ])('keeps the entry with the reason when the door %s', async (_how, fail, reason) => {
    const id = await waits();
    fail();
    expect(await gate.approve(OWNER, id, { revision: 1, text: 'edit' })).toMatchObject({ status: 502, body: { code: 'not-sent', error: reason } });
    expect((await feed()).entries).toEqual([expect.objectContaining({ id, status: 'waiting', revision: 1, lastError: reason })]);
    expect((await told()).join()).not.toContain('approved your message');
  });

  it('needs a project when the message names none', async () => {
    const id = await waits({ target: { issueId: null, conversation: null, projectKey: null, projects: [{ key: 'overdeck', name: 'Overdeck' }] } });
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 400, body: { code: 'choose-project' } });
    expect(await gate.approve(OWNER, id, { revision: 1, projectKey: 'other' })).toMatchObject({ status: 400, body: { code: 'unknown-project' } });
    expect((await gate.approve(OWNER, id, { revision: 1, projectKey: 'overdeck' })).status).toBe(200);
    expect(door.run.mock.calls[0]![1].projectKey).toBe('overdeck');
  });

  it('tells the writer and the owner when the message ran nothing', async () => {
    const id = await waits();
    door.run.mockResolvedValueOnce({ ok: true, nothingStarted: 'Nothing started: PAN-1 is closed.' });
    expect(await gate.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 200, body: { nothingStarted: 'Nothing started: PAN-1 is closed.' } });
    expect((await told()).at(-1)).toBe('Nothing started: PAN-1 is closed.');
    expect((await feed()).decided).toEqual([expect.objectContaining({ status: 'sent', reason: 'Nothing started: PAN-1 is closed.' })]);
  });

  it('remembers "show me the answer first" for the place', async () => {
    await gate.approve(OWNER, await waits({ target: TALK }), { revision: 1, answerFirst: true });
    await waits({ target: TALK });
    await waits({ target: TALK, place: { key: 'C2', label: '#other' }, writer: { id: 'U3', name: null } });
    expect((await feed()).entries.map(({ answerFirst }) => answerFirst)).toEqual([true, false]);
  });

  it('declines with the answer of the owner, once', async () => {
    const id = await waits();
    expect((gate.decline(OWNER, id, { revision: 1, reason: ' Not now. ' })).status).toBe(200);
    expect((gate.decline(OWNER, id, { revision: 1 })).status).toBe(409);
    expect((await told()).at(-1)).toBe('Ed declined your message. They wrote: "Not now."');
    expect((await feed()).decided).toEqual([expect.objectContaining({ status: 'declined', reason: 'Not now.' })]);
    expect(door.run).not.toHaveBeenCalled();
  });

  it('keeps the entry when the service is not connected', async () => {
    const id = await waits();
    const other = makeGate();
    expect(await other.approve(OWNER, id, { revision: 1 })).toMatchObject({ status: 409, body: { code: 'service-off' } });
    expect(getForeignMessage(id)?.status).toBe('waiting');
  });

  it('keeps an answer once when the message was approved with "show me the answer first"', async () => {
    const choose = { ...TALK, conversation: null, projectKey: null, projects: [{ key: 'overdeck', name: 'Overdeck' }] };
    const held = await waits({ target: choose });
    await gate.approve(OWNER, held, { revision: 1, answerFirst: true, projectKey: 'overdeck' });
    const open = await waits({ target: TALK });
    await gate.approve(OWNER, open, { revision: 1, answerFirst: false });

    expect(gate.holdAnswer([open], 'turn:1', 'the answer')).toBe(false);
    expect((await feed()).entries).toEqual([]);
    // One answer may answer both messages.
    expect(gate.holdAnswer([held, open], 'turn:1', 'the answer')).toBe(true);
    expect(gate.holdAnswer([held, open], 'turn:1', 'the answer')).toBe(true);
    const [entry, ...others] = (await feed()).entries;
    expect(others).toEqual([]);
    expect(entry).toMatchObject({ kind: 'answer', text: 'the answer', answers: 'fix PAN-1, try 1', writerName: 'Mia', answerFirst: null, target: { projects: [] } });
    expect((await told()).filter((text) => text === ANSWER_WAITS)).toHaveLength(1);
    expect(door.postAnswer).not.toHaveBeenCalled();

    expect((await gate.approve(OWNER, entry!.id, { revision: 1, text: 'a better answer' })).status).toBe(200);
    expect((await gate.approve(OWNER, entry!.id, { revision: 1 })).status).toBe(409);
    expect(door.postAnswer.mock.calls).toEqual([[{ event: 1 }, 'a better answer']]);
    expect(lines.join('\n')).not.toMatch(/the answer\b|better/);
  });

  describe('the answer of a turn in which something else spoke (PAN-8023)', () => {
    const OWN: AnswerSource = { door: 'slack', payload: { event: 'own' }, writer: { id: 'U1', name: 'Ed' }, place: { key: 'C1', label: '#dev' }, threadKey: 'T1|C1|1', conversation: 'otter' };

    it('waits once for the owner, also without a wish for it, and is posted only when they send it', async () => {
      expect(gate.keepAnswer(OWN, 'id-1', 'On Friday.', { mixed: true })).toBe(true);
      expect(gate.keepAnswer(OWN, 'id-1', 'On Friday.', { mixed: true })).toBe(true);
      const { entries } = await feed();
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ kind: 'answer', mixed: true, text: 'On Friday.', writerName: 'Ed', placeLabel: '#dev', answers: null, answerFirst: null, target: { conversation: 'otter', projects: [] } });
      expect(await told()).toEqual([ANSWER_WAITS]);
      expect(door.postAnswer).not.toHaveBeenCalled();
      expect((await gate.approve(OWNER, entries[0]!.id, { revision: 1 })).status).toBe(200);
      expect(door.postAnswer.mock.calls).toEqual([[{ event: 'own' }, 'On Friday.']]);
      expect(gate.keepAnswer(OWN, 'id-1', 'On Friday.', { mixed: true })).toBe(true);
      expect((await feed()).entries).toEqual([]);
      expect(lines.join('\n')).not.toContain('Friday');
    });

    it('is posted nowhere when they do not send it', async () => {
      gate.keepAnswer(OWN, 'id-1', 'On Friday.', { mixed: true });
      const [entry] = (await feed()).entries;
      expect(gate.decline(OWNER, entry!.id, { revision: 1 }).status).toBe(200);
      // The line that it waits, and no word that it was discarded (PAN-8484).
      expect(await told()).toEqual([ANSWER_WAITS]);
      expect(door.postAnswer).not.toHaveBeenCalled();
    });

    it('to an approved message names that message, whether or not the answer was wanted first', async () => {
      const parent = await waits({ target: TALK, text: 'when is it ready?' });
      await gate.approve(OWNER, parent, { revision: 1, answerFirst: false });
      expect(gate.keepAnswer({ entryId: parent }, 'id-1', 'On Friday.', { mixed: true })).toBe(true);
      expect((await feed()).entries).toEqual([expect.objectContaining({ kind: 'answer', mixed: true, answers: 'when is it ready?', writerName: 'Mia' })]);
    });

    it('is not kept when nobody could send it, or when there is none', async () => {
      expect(gate.keepAnswer({ entryId: 'm-lost' }, 'id-1', 'On Friday.', { mixed: true })).toBe(false);
      expect(gate.keepAnswer({ ...OWN, door: 'jira' }, 'id-1', 'On Friday.', { mixed: true })).toBe(false);
      expect(gate.keepAnswer(OWN, 'id-1', ' \n', { mixed: true })).toBe(false);
      expect((await feed()).entries).toEqual([]);
    });
  });

  it('does not post an answer when nobody knows what the owner chose', () => {
    expect(gate.holdAnswer(['m-lost'], 'turn:1', 'the answer')).toBe(true);
    expect(lines).toEqual(['[to-approve] m-lost answer_not_posted']);
  });

  it('posts a held answer with the edit, and nothing when it is discarded', async () => {
    const parent = await waits();
    const record = getForeignMessage(parent)!;
    for (const id of ['a-1', 'a-2']) insertForeignMessage({ ...record, id, eventKey: id, kind: 'answer', parentId: parent, text: 'the answer' });
    expect((await feed()).entries.find(({ id }) => id === 'a-1')).toMatchObject({ kind: 'answer', answers: 'fix PAN-1, try 1', answerFirst: null });
    await gate.approve(OWNER, 'a-1', { revision: 1, text: 'a better answer' });
    expect(door.postAnswer.mock.calls).toEqual([[{ event: 1 }, 'a better answer']]);
    expect(door.run).not.toHaveBeenCalled();
    const before = await told();
    gate.decline(OWNER, 'a-2', { revision: 1 });
    expect(await told()).toEqual(before);
  });

  describe('the line that an answer waits (PAN-8484)', () => {
    const OWN: AnswerSource = { door: 'slack', payload: { event: 'own' }, writer: { id: 'U1', name: 'Ed' }, place: { key: 'C1', label: '#dev' }, threadKey: 'T1|C1|1', conversation: 'otter' };
    const SHOWN = [{ event: 'own' }, 'answerWaits', ANSWER_WAITS];
    const OVER = [{ event: 'own' }, 'answerOver', ''];
    const status = vi.fn(async (_payload: unknown, _status: string, _text: string): Promise<void> => undefined);

    async function held(): Promise<string> {
      status.mockClear();
      gate.register({ ...door, status });
      expect(gate.keepAnswer(OWN, 'id-1', 'On Friday.', { mixed: true })).toBe(true);
      await gate.idle();
      expect(status.mock.calls).toEqual([SHOWN]);
      return (await feed()).entries[0]!.id;
    }

    it('goes after the answer went out', async () => {
      const id = await held();
      door.postAnswer.mockImplementationOnce(async () => { expect(status.mock.calls).toEqual([SHOWN]); });
      expect((await gate.approve(OWNER, id, { revision: 1 })).status).toBe(200);
      await gate.idle();
      expect(status.mock.calls).toEqual([SHOWN, OVER]);
      expect(await told()).toEqual([]);
    });

    it('stays while the answer could not be sent', async () => {
      const id = await held();
      door.postAnswer.mockRejectedValueOnce(new Error('offline'));
      expect((await gate.approve(OWNER, id, { revision: 1 })).status).not.toBe(200);
      await gate.idle();
      expect(status.mock.calls).toEqual([SHOWN]);
    });

    it.each([
      ['the owner discards it', async (id: string) => void gate.decline(OWNER, id, { revision: 1 })],
      ['nobody decides for 7 days', async () => { vi.setSystemTime(T0 + 7 * 24 * 3_600_000 + 1_000); gate.sweep(); }],
    ])('goes when %s, and nothing is posted', async (_when, end) => {
      await end(await held());
      await gate.idle();
      expect((await feed()).entries).toEqual([]);
      expect(status.mock.calls).toEqual([SHOWN, OVER]);
      expect(await told()).toEqual([]);
      expect(door.postAnswer).not.toHaveBeenCalled();
    });

    it('is not touched by a message that the conversation prepared for the same question', async () => {
      await held();
      expect(gate.keepPrepared({ id: 'p1', tieId: 'tie', door: 'slack', payload: { event: 'own' }, owner: { id: 'U1', name: 'Ed' }, place: { key: 'C1', label: '#dev' }, threadKey: 't', conversation: 'otter', text: 'Later.', to: null, person: null })).toBe('waits');
      const prepared = (await feed()).entries.find(({ text }) => text === 'Later.')!;
      expect(gate.decline(OWNER, prepared.id, { revision: 1 }).status).toBe(200);
      await gate.idle();
      expect(status.mock.calls).toEqual([SHOWN]);
      expect(await told()).toEqual([]);
    });
  });

  it('refuses everybody but the owner, for the list too', async () => {
    const id = await waits();
    for (const credential of [null, { kind: 'internal-token' }, { kind: 'token', tokenId: 't', scopes: ['approve'] }] as (DashboardCredential | null)[]) {
      expect((await gate.list(credential)).status).toBe(403);
      expect((await gate.approve(credential, id, { revision: 1 })).status).toBe(403);
      expect(gate.decline(credential, id, { revision: 1 }).status).toBe(403);
      expect(gate.noticeSeen(credential).status).toBe(403);
    }
    expect(door.run).not.toHaveBeenCalled();
  });
});

describe('the files of a message (PAN-7891)', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from('picture')]);
  const REFS: ChatFileRef[] = [
    { name: 'shot.png', type: 'image/png', size: null, ref: 'F1' },
    { name: 'plan', type: null, size: null, ref: null, why: 'drive' },
    { name: 'notes.txt', type: 'text/plain', size: null, ref: 'F3' },
  ];
  /** Every ref that was asked for. While `hold` is set, a load waits for it. */
  let asked: string[];
  let hold: Promise<void> | null;
  type Payload = { readonly event: number; readonly fileRefs?: ChatFileRef[] };
  const withFiles = () => ({
    ...door,
    files: {
      key: (payload: object) => chatFileKey('slack', 'T1', String((payload as Payload).event)),
      refs: (payload: object) => chatFileRefs(payload as Payload),
      async load(_payload: object, { ref }: ChatFileRef) {
        asked.push(ref!);
        await hold;
        return { bytes: ref === 'F1' ? PNG : Buffer.from('the notes') };
      },
    },
  });
  const said = (text: string, fileRefs: ChatFileRef[] = REFS, quoted?: string): ForeignMessage => {
    const base = message({ text });
    return { ...base, payload: { ...(base.payload as object), fileRefs }, read: async () => ({ ...(await base.read()), context: async () => ({ files: fileRefs.length, quoted }) }) };
  };
  const keep = async (text = 'look at this', fileRefs?: ChatFileRef[]): Promise<string> => (await gate.admit(said(text, fileRefs)) as { waits: string }).waits;
  const kept = (): string[] => {
    try {
      return readdirSync(join(home, 'chat-files'));
    } catch {
      return [];
    }
  };
  const attachments = async () => (await feed()).entries.map((entry) => entry.attachments);

  beforeEach(() => {
    asked = [];
    hold = null;
    gate.register(withFiles());
  });

  it('are loaded after the entry is stored, and nobody waits for them', async () => {
    let release = (): void => undefined;
    hold = new Promise((resolve) => { release = resolve; });
    const seen: Array<string | undefined> = [];
    const id = await keep();
    gate.onChange(() => { void feed().then(({ entries }) => seen.push(entries[0]?.attachments?.state)); });
    expect((await feed()).entries).toEqual([expect.objectContaining({ id, files: 3, attachments: { state: 'loading' } })]);
    expect(await gate.approve(OWNER, id, { revision: 1, withFiles: true })).toEqual({
      status: 409, body: { code: 'files-loading', error: 'Overdeck still loads the files of this message. Try again in a moment.' },
    });
    expect((await feed()).entries[0]).toMatchObject({ status: 'waiting', lastError: null });
    expect(door.run).not.toHaveBeenCalled();

    release();
    await gate.idle();
    expect(await attachments()).toEqual([{
      state: 'ready',
      kept: [{ n: 1, name: 'shot.png', type: 'image/png', size: PNG.length }, { n: 3, name: 'notes.txt', type: 'text/plain', size: 9 }],
      left: [{ name: 'plan', why: 'it is in Google Drive' }],
    }]);
    expect(seen).toEqual(['ready']);
    expect(asked).toEqual(['F1', 'F3']);
    expect(lines.join('\n')).not.toMatch(/shot|notes|plan\b|F1/);
  });

  it('go along only when the yes names them, and are then left to the delivery', async () => {
    const first = await keep('first');
    await gate.idle();
    expect(await gate.approve(OWNER, first, { revision: 1, withFiles: 'yes' })).toMatchObject({ status: 400 });
    expect((await gate.approve(OWNER, first, { revision: 1 })).status).toBe(409);
    expect((await gate.approve(OWNER, first, { revision: 1 })).status).toBe(200);
    expect(door.run.mock.calls[0]![1]).toMatchObject({ text: 'first', withFiles: false });
    await eventually(() => expect(kept()).toEqual([]));

    const second = await keep('second');
    await gate.idle();
    expect((await gate.approve(OWNER, second, { revision: 1, withFiles: true })).status).toBe(200);
    expect(door.run.mock.calls[1]![1]).toMatchObject({ text: 'second', withFiles: true });
    expect(kept()).toHaveLength(1);
  });

  it('stay with an entry that was not sent, and are not loaded again', async () => {
    const id = await keep();
    await gate.idle();
    door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' });
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true })).status).toBe(502);
    expect((await attachments())[0]?.state).toBe('ready');
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true })).status).toBe(200);
    expect(asked).toEqual(['F1', 'F3']);
  });

  it('two messages with the same text keep their own entries when either has files', async () => {
    const plain = await waits({ text: 'look at this' });
    const picture = await keep();
    const other = await keep();
    const again = await waits({ text: 'look at this' });
    expect(new Set([plain, picture, other]).size).toBe(3);
    expect(again).toBe(plain);
    expect((await feed()).entries.map(({ id, repeats, files }) => [id, repeats, files])).toEqual([[plain, 2, 0], [picture, 1, 3], [other, 1, 3]]);
    // The oldest entry with this text has files now, and must not hide the one behind it.
    gate.decline(OWNER, plain, { revision: 1 });
    const newer = await waits({ text: 'look at this' });
    expect(await waits({ text: 'look at this' })).toBe(newer);
  });

  it.each([
    ['is declined', async (id: string) => void gate.decline(OWNER, id, { revision: 1 })],
    ['expires', async () => { vi.setSystemTime(T0 + EXPIRES_AFTER_MS); gate.sweep(); }],
    ['was deleted by its writer', async (id: string) => { door.current.mockResolvedValueOnce('gone'); await gate.approve(OWNER, id, { revision: 1, withFiles: true }); }],
    ['is from somebody who left the list', async (id: string) => { door.allowed.mockResolvedValueOnce(false); await gate.approve(OWNER, id, { revision: 1, withFiles: true }); }],
    ['started nothing', async (id: string) => { door.run.mockResolvedValueOnce({ ok: true, nothingStarted: 'PAN-1 is closed.' }); await gate.approve(OWNER, id, { revision: 1, withFiles: true }); }],
  ])('are deleted when the message %s', async (_how, end) => {
    const id = await keep();
    await gate.idle();
    expect(kept()).toHaveLength(1);
    expect(await gate.file(OWNER, id, 1)).toMatchObject({ file: { name: 'shot.png' } });
    await end(id);
    expect((await feed()).entries).toEqual([]);
    await eventually(() => expect(kept()).toEqual([]));
    expect(await gate.file(OWNER, id, 1)).toMatchObject({ status: 404 });
  });

  it('are not kept when the message is declined while they load', async () => {
    let release = (): void => undefined;
    hold = new Promise((resolve) => { release = resolve; });
    const id = await keep();
    await eventually(() => expect(asked).toEqual(['F1']));
    gate.decline(OWNER, id, { revision: 1 });
    release();
    await gate.idle();
    await eventually(() => expect(kept()).toEqual([]));
    expect(asked).toEqual(['F1']);
  });

  it('are loaded again after a restart in the middle, and taken from the disk when they were complete', async () => {
    let release = (): void => undefined;
    hold = new Promise((resolve) => { release = resolve; });
    await keep();
    const stopped = gate;
    gate = makeGate();
    hold = null;
    gate.register(withFiles());
    expect((await attachments())[0]).toEqual({ state: 'loading' });
    gate.sweep();
    await gate.idle();
    expect((await attachments())[0]?.state).toBe('ready');
    release();
    await stopped.idle();

    asked = [];
    gate = makeGate();
    gate.register(withFiles());
    gate.sweep();
    await gate.idle();
    expect([(await attachments())[0]?.state, asked]).toEqual(['ready', []]);
  });

  it('one that nobody has loaded is loaded by the approval that needs it', async () => {
    const id = await keep();
    await gate.idle();
    gate = makeGate();
    gate.register(withFiles());
    expect(await gate.approve(OWNER, id, { revision: 1, withFiles: true })).toMatchObject({ status: 409, body: { code: 'files-loading' } });
    await gate.idle();
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true })).status).toBe(200);
  });

  const TOO_OLD = 'This message has 3 files, and this page is too old to pass them on. Reload the page or update the app. To send only the text, approve again.';
  const refusal = { status: 409, body: { code: 'files-not-shown', error: TOO_OLD } };
  const ready = async (text?: string, fileRefs?: ChatFileRef[]): Promise<string> => {
    const id = await keep(text, fileRefs);
    await gate.idle();
    return id;
  };
  const textOnly = (id: string, credential: DashboardCredential = OWNER, revision = 1) => gate.approve(credential, id, { revision });

  it('refuse the first yes that names no files, and change nothing; the second sends the text alone', async () => {
    const id = await ready();
    door.tell.mockClear();

    expect(await textOnly(id)).toEqual(refusal);
    expect((await feed()).entries).toEqual([expect.objectContaining({ id, status: 'waiting', lastError: null, attachments: expect.objectContaining({ state: 'ready' }) })]);
    expect(door.allowed).not.toHaveBeenCalled();
    expect(door.current).not.toHaveBeenCalled();
    expect(door.run).not.toHaveBeenCalled();
    expect(await told()).toEqual([]);
    expect(kept()).toHaveLength(1);
    expect(lines).toContain(`[to-approve] ${id} files_not_shown`);

    expect((await textOnly(id)).status).toBe(200);
    expect(door.run.mock.calls[0]![1]).toMatchObject({ text: 'look at this', withFiles: false });
  });

  it('refuse again when the writer changed the message before the second yes', async () => {
    const id = await ready();
    await textOnly(id);
    door.current.mockResolvedValueOnce({ text: 'look at that' });
    expect(await textOnly(id)).toMatchObject({ status: 409, body: { code: 'changed' } });
    expect(await textOnly(id, OWNER, 2)).toEqual(refusal);
    expect(door.run).not.toHaveBeenCalled();
    expect((await textOnly(id, OWNER, 2)).status).toBe(200);
    expect(door.run.mock.calls[0]![1]).toMatchObject({ text: 'look at that', withFiles: false });
  });

  it('send again without a new refusal when the second yes was not sent', async () => {
    const id = await ready();
    await textOnly(id);
    door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' });
    expect((await textOnly(id)).status).toBe(502);
    expect((await textOnly(id)).status).toBe(200);
    expect(door.run).toHaveBeenCalledTimes(2);
  });

  it('refuse a second yes from another sign-in', async () => {
    const id = await ready();
    const phone: DashboardCredential = { kind: 'phone', tokenId: 'p1', scopes: ['approve'] } as DashboardCredential;
    const tab: DashboardCredential = { kind: 'device', deviceId: 'd1', scopes: ['approve'] } as unknown as DashboardCredential;
    expect(await textOnly(id, phone)).toEqual(refusal);
    expect(await textOnly(id, tab)).toEqual(refusal);
    expect(door.run).not.toHaveBeenCalled();
    expect((await textOnly(id, tab)).status).toBe(200);
  });

  it('refuse again after 10 minutes', async () => {
    const [first, second] = [await ready('one'), await ready('two')];
    await textOnly(first);
    await textOnly(second);
    vi.setSystemTime(T0 + TEXT_ONLY_YES_MS);
    expect((await textOnly(first)).status).toBe(200);
    vi.setSystemTime(T0 + TEXT_ONLY_YES_MS + 1);
    expect(await textOnly(second)).toEqual(refusal);
    expect(door.run).toHaveBeenCalledTimes(1);
  });

  it('are not passed over by a yes that fails for another reason', async () => {
    const id = await ready();
    expect(await gate.approve(OWNER, id, { revision: 1, text: ' ' })).toMatchObject({ status: 400 });
    expect(await textOnly(id)).toEqual(refusal);
  });

  it('name the one file of a message with one file', async () => {
    const id = await ready('look', [REFS[0]!]);
    expect(await textOnly(id)).toMatchObject({
      body: { error: 'This message has 1 file, and this page is too old to pass it on. Reload the page or update the app. To send only the text, approve again.' },
    });
  });

  it.each([
    [[REFS[0]!], 'This message has 1 file and no text, and this page is too old to pass it on. Reload the page or update the app.'],
    [REFS, 'This message has 3 files and no text, and this page is too old to pass them on. Reload the page or update the app.'],
  ])('refuse every yes without files for a message without words', async (fileRefs, error) => {
    const id = await ready('', fileRefs);
    for (let i = 0; i < 2; i++) expect(await textOnly(id)).toEqual({ status: 409, body: { code: 'files-not-shown', error } });
    expect(door.run).not.toHaveBeenCalled();
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true })).status).toBe(200);
  });

  it('send the added text of a message without words at the second yes', async () => {
    const id = await ready('', [REFS[0]!]);
    expect(await gate.approve(OWNER, id, { revision: 1, text: 'read the plan' })).toMatchObject({ body: { code: 'files-not-shown', error: expect.stringContaining('approve again') } });
    expect((await gate.approve(OWNER, id, { revision: 1, text: 'read the plan' })).status).toBe(200);
  });

  it('do not stop a yes for a message whose files all stay out, or that has none', async () => {
    const leftOut = await ready('one', [REFS[1]!]);
    expect((await textOnly(leftOut)).status).toBe(200);
    const none = await waits({ text: 'two' });
    expect((await textOnly(none)).status).toBe(200);
  });

  const decidedFiles = async () => (await feed()).decided.map((entry) => entry.files);
  const NONE_PASSED = {
    passedOn: [],
    left: [{ name: 'shot.png', why: 'only the text was approved' }, { name: 'plan', why: 'it is in Google Drive' }, { name: 'notes.txt', why: 'only the text was approved' }],
  };

  it('are named under Decided: passed on and not, written before the delivery starts', async () => {
    const id = await ready();
    let during: unknown;
    door.run.mockImplementationOnce(async () => { during = getForeignMessage(id)?.passedOn; return { ok: true }; });
    await gate.approve(OWNER, id, { revision: 1, withFiles: true });
    expect(during).toEqual({ kept: ['shot.png', 'notes.txt'], left: [{ name: 'plan', why: 'drive' }] });
    expect(await decidedFiles()).toEqual([{ passedOn: ['shot.png', 'notes.txt'], left: [{ name: 'plan', why: 'it is in Google Drive' }] }]);
    expect(lines.join('\n')).not.toMatch(/shot|notes|plan\b|F1/);
  });

  it('are all named as not passed on after a yes for the text alone', async () => {
    const id = await ready();
    await textOnly(id);
    await textOnly(id);
    expect(await decidedFiles()).toEqual([NONE_PASSED]);
  });

  it('are not named for an entry that started nothing', async () => {
    const id = await ready();
    door.run.mockResolvedValueOnce({ ok: true, nothingStarted: 'PAN-1 is closed.' });
    await gate.approve(OWNER, id, { revision: 1, withFiles: true });
    expect((await feed()).decided[0]).not.toHaveProperty('files');
  });

  it('are not named for a try that failed, and the yes that sends says it anew', async () => {
    const id = await ready();
    door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' });
    await gate.approve(OWNER, id, { revision: 1, withFiles: true });
    gate.decline(OWNER, id, { revision: 1 });
    expect((await feed()).decided[0]).not.toHaveProperty('files');

    const other = await ready('two');
    door.run.mockResolvedValueOnce({ ok: false, reason: 'the project is gone.' });
    await gate.approve(OWNER, other, { revision: 1, withFiles: true });
    await textOnly(other);
    await textOnly(other);
    expect((await feed()).decided.find((entry) => entry.id === other)?.files).toEqual(NONE_PASSED);
  });

  it('a message without words whose files all stay out has nothing to send', async () => {
    const id = await keep('', [REFS[1]!]);
    await gate.idle();
    expect(await gate.approve(OWNER, id, { revision: 1, withFiles: true })).toMatchObject({ status: 409, body: { code: 'nothing-to-send' } });
    expect(door.run).not.toHaveBeenCalled();
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true, text: 'read the plan' })).status).toBe(200);
  });

  it('a message without words whose files all stay out still has its quote to send (PAN-8019)', async () => {
    const { waits: id } = await gate.admit(said('', [REFS[1]!], 'the build broke')) as { waits: string };
    await gate.idle();
    expect((await gate.approve(OWNER, id, { revision: 1, withFiles: true })).status).toBe(200);
    expect(door.run).toHaveBeenCalledTimes(1);
  });

  it('an answer that waits has none, and its end does not touch the files of its message', async () => {
    const id = await keep();
    await gate.idle();
    await gate.approve(OWNER, id, { revision: 1, withFiles: true, answerFirst: true });
    gate.holdAnswer([id], 'turn:1', 'the answer');
    const [answer] = (await feed()).entries;
    expect(answer).toMatchObject({ kind: 'answer', files: 0 });
    expect(answer).not.toHaveProperty('attachments');
    gate.decline(OWNER, answer!.id, { revision: 1 });
    await gate.idle();
    expect(kept()).toHaveLength(1);
  });

  it('are absent from the card when the service brings only their number', async () => {
    gate.register(door);
    await waits({ context: async () => ({ files: 2 }) });
    const [entry] = (await feed()).entries;
    expect(entry?.files).toBe(2);
    expect(entry).not.toHaveProperty('attachments');
  });

  it('are given to the owner only', async () => {
    const id = await keep();
    await gate.idle();
    for (const credential of [null, { kind: 'internal-token' }, { kind: 'token', tokenId: 't', scopes: ['approve'] }] as (DashboardCredential | null)[]) {
      expect(await gate.file(credential, id, 1)).toMatchObject({ status: 403 });
    }
    expect(await gate.file(OWNER, id, 1)).toEqual({ file: { name: 'shot.png', type: 'image/png', bytes: PNG } });
    for (const n of [0, 2, 9]) expect(await gate.file(OWNER, id, n)).toMatchObject({ status: 404 });
    expect(await gate.file(OWNER, 'm-none', 1)).toMatchObject({ status: 404 });
  });
});

describe('an answer with files of its own (PAN-8250)', () => {
  const OWN: AnswerSource = { door: 'slack', payload: { event: 'own' }, writer: { id: 'U1', name: 'Ed' }, place: { key: 'C1', label: '#dev' }, threadKey: 'T1|C1|1', conversation: 'otter' };
  const KEY = chatFileKey('slack', 'T1', 'answer:id-1');
  const TWO: Record<string, string> = { 'fix.patch': 'the patch', 'notes.md': 'the notes' };
  /** What the place shows, in order. */
  let place: string[];
  let postFiles: ReturnType<typeof vi.fn<NonNullable<GateDoor<object>['postFiles']>>>;
  let id: string;

  /** The process starts again: nothing but the disk and the database is left. */
  const restart = (): void => {
    gate = makeGate();
    gate.register({ ...door, postFiles });
  };
  const hold = async (contents = TWO, refused: Record<string, 'secret' | 'missing'> = {}, more: { readonly mixed?: true } = {}): Promise<void> => {
    const refs = [...Object.keys(contents), ...Object.keys(refused)].map((name) => ({ name, type: null, size: null, ref: name }));
    const set = await new ChatFiles().load(KEY, refs, async ({ ref }) => (ref! in refused ? { why: refused[ref!]! } : { bytes: Buffer.from(contents[ref!]!) }));
    const kept = set.kept.map(({ name }) => name);
    expect(gate.keepAnswer(OWN, 'id-1', 'Here it is.', { ...more, files: { key: KEY, names: refs.map(({ name }) => name), kept } })).toBe(true);
    await gate.idle();
    id = (await feed()).entries[0]!.id;
  };
  const send = (body: object = { withFiles: true }) => gate.approve(OWNER, id, { revision: 1, ...body });
  const onDisk = (): string[] => readdirSync(join(home, 'chat-files'));
  const lastError = async () => (await feed()).entries[0]?.lastError;

  beforeEach(() => {
    place = [];
    door.postAnswer.mockImplementation(async (_payload, text) => void place.push(text));
    postFiles = vi.fn<NonNullable<GateDoor<object>['postFiles']>>(async (_payload, files, { arrived }) => {
      for (const { name, bytes } of files) {
        place.push(`${name}: ${String(bytes)}`);
        arrived(name);
      }
    });
    gate.register({ ...door, postFiles });
  });

  it('waits once, says so in the thread, and shows its files to the owner', async () => {
    await hold(TWO, { '.env': 'secret' });
    expect(gate.keepAnswer(OWN, 'id-1', 'Here it is.', { files: { key: KEY, names: ['fix.patch'], kept: ['fix.patch'] } })).toBe(true);
    const { entries } = await feed();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'answer', text: 'Here it is.', files: 3, answers: null,
      attachments: { state: 'ready', kept: [{ n: 1, name: 'fix.patch', size: 9 }, { n: 2, name: 'notes.md', size: 9 }], left: [{ name: '.env', why: 'it may hold a key, a password or a sign-in' }] },
    });
    expect(entries[0]).not.toHaveProperty('mixed');
    expect(await told()).toEqual([ANSWER_WAITS]);
    expect(await gate.file(OWNER, id, 2)).toMatchObject({ file: { name: 'notes.md', bytes: Buffer.from('the notes') } });
    expect(lines.join()).not.toMatch(/patch|env|notes/);
    expect(place).toEqual([]);
  });

  it('keeps whom it is for, the secret and where its files were, and the page gets no path (PAN-8410)', async () => {
    const source = { path: '/home/ed/project/fix.patch', sha256: 'abc' };
    await new ChatFiles().load(KEY, [{ name: 'fix.patch', type: null, size: null, ref: 'fix.patch' }], async () => ({ bytes: Buffer.from('the patch'), source }));
    const files = { key: KEY, names: ['fix.patch'], kept: ['fix.patch'], sources: [{ name: 'fix.patch', ...source }] };
    const parent = await waits({ target: TALK });
    await gate.approve(OWNER, parent, { revision: 1 });
    gate.keepAnswer({ entryId: parent }, 'id-1', 'Here it is.', { files, secret: true });
    gate.keepAnswer(OWN, 'id-2', 'Here it is.', { files });
    gate.keepAnswer(OWN, 'id-3', 'Here it is.', { mixed: true, secret: true });
    await gate.idle();
    const { entries } = await feed();
    expect(entries.map((entry) => getForeignMessage(entry.id)?.context.outgoing)).toEqual([{ person: { id: 'U2', name: 'Mia' }, secret: true }, { person: null }, undefined]);
    expect(getForeignMessage(entries[0]!.id)?.context.answerFiles?.sources).toEqual(files.sources);
    expect(entries[0]!.attachments).toMatchObject({ state: 'ready', kept: [{ n: 1, name: 'fix.patch' }] });
    expect(JSON.stringify(entries)).not.toMatch(/home\/ed|sha256/);
  });

  it('of a mixed turn waits with the same line', async () => {
    await hold(TWO, {}, { mixed: true });
    expect((await feed()).entries[0]).toMatchObject({ mixed: true, files: 2 });
    expect(await told()).toEqual([ANSWER_WAITS]);
  });

  it('sends the files first and the text after them, also after a restart, and then deletes them', async () => {
    await hold();
    restart();
    // Nobody has read the set in this process, so the first yes only loads it.
    expect(await send()).toMatchObject({ status: 409, body: { code: 'files-loading' } });
    await gate.idle();
    expect((await send()).status).toBe(200);
    expect(place).toEqual(['fix.patch: the patch', 'notes.md: the notes', 'Here it is.']);
    expect((await feed()).decided[0]).toMatchObject({ status: 'sent', files: { passedOn: ['fix.patch', 'notes.md'], left: [] } });
    await eventually(() => expect(onDisk()).toEqual([]));
  });

  it('is sent by nobody but the owner', async () => {
    await hold();
    for (const credential of [null, { kind: 'internal-token' }, { kind: 'token', tokenId: 't', scopes: ['approve'], agentId: 'otter', agentKind: 'conversation' }] as (DashboardCredential | null)[]) {
      expect(await gate.approve(credential, id, { revision: 1, withFiles: true })).toMatchObject({ status: 403 });
      expect(await gate.approve(credential, id, { revision: 1, withoutFiles: true })).toMatchObject({ status: 403 });
    }
    expect(place).toEqual([]);
  });

  it('sends only the file that did not arrive when Send is pressed again, also after a restart', async () => {
    await hold();
    postFiles.mockImplementationOnce(async (_payload, [first], { arrived }) => {
      place.push(first!.name);
      arrived(first!.name);
      throw new Error('the service is busy');
    });
    expect((await send()).status).toBe(502);
    expect(await lastError()).toBe('Not sent: the service is busy. This file arrived: fix.patch. Try again, or press Send without the files.');
    expect(place).toEqual(['fix.patch']);
    restart();
    gate.sweep();
    await gate.idle();
    expect((await feed()).entries[0]!.attachments).toMatchObject({ kept: [{ n: 2, name: 'notes.md' }], left: [] });
    expect((await send()).status).toBe(200);
    expect(place).toEqual(['fix.patch', 'notes.md: the notes', 'Here it is.']);
    expect((await feed()).decided[0]!.files).toEqual({ passedOn: ['fix.patch', 'notes.md'], left: [] });
  });

  it('sends only the text when the files arrived and the text did not', async () => {
    await hold();
    door.postAnswer.mockRejectedValueOnce(new Error('offline'));
    expect((await send()).status).toBe(502);
    expect(await lastError()).toBe('The files arrived, but the text did not. Press Send to send the text.');
    expect((await send()).status).toBe(200);
    expect(postFiles).toHaveBeenCalledTimes(1);
    expect(place.at(-1)).toBe('Here it is.');
  });

  it('names the files that do not go, in the edited text too', async () => {
    await hold(TWO, { 'gone.md': 'missing' });
    expect((await send({ withoutFiles: true, text: 'Sorry.' })).status).toBe(200);
    expect(place).toEqual(['Sorry.\n\nNot sent with this answer: fix.patch, notes.md.']);
    expect((await feed()).decided[0]!.files).toEqual({
      passedOn: [], left: [{ name: 'gone.md', why: 'there is no such file' }, { name: 'fix.patch', why: 'only the text was approved' }, { name: 'notes.md', why: 'only the text was approved' }],
    });
    await eventually(() => expect(onDisk()).toEqual([]));
  });

  it('names only the file that did not arrive when the rest goes without it', async () => {
    await hold();
    postFiles.mockImplementationOnce(async (_payload, _files, { arrived }) => {
      arrived('notes.md');
      throw new Error('no');
    });
    await send();
    expect((await send({ withoutFiles: true })).status).toBe(200);
    expect(place).toEqual(['Here it is.\n\nNot sent with this answer: fix.patch.']);
  });

  it('a page that does not know the files is refused once, and then sends the text with the line', async () => {
    await hold();
    expect(await send({})).toMatchObject({ status: 409, body: { code: 'files-not-shown' } });
    expect((await send({})).status).toBe(200);
    expect(place).toEqual(['Here it is.\n\nNot sent with this answer: fix.patch, notes.md.']);
  });

  describe('with a download link (PAN-8329)', () => {
    /** The kept set of Google Chat: one file as text, and one as a link. */
    const holdLink = async (): Promise<void> => {
      await new ChatFiles().load(KEY, Object.keys(TWO).map((name) => ({ name, type: null, size: null, ref: name })), async ({ ref }) => ({
        bytes: Buffer.from(TWO[ref!]!), ...(ref === 'notes.md' ? { link: 'text' as const } : {}),
      }));
      await hold();
    };

    it('nothing is uploaded before the yes', async () => {
      await holdLink();
      expect((await feed()).entries[0]!.attachments).toEqual({
        state: 'ready', left: [],
        kept: [{ n: 1, name: 'fix.patch', type: 'application/octet-stream', size: 9 }, { n: 2, name: 'notes.md', type: 'application/octet-stream', size: 9, link: 'text' }],
      });
      await gate.file(OWNER, id, 2);
      expect(postFiles).not.toHaveBeenCalled();
      expect((await send({ withFiles: true, linksShown: true })).status).toBe(200);
      expect(place).toEqual(['fix.patch: the patch', 'notes.md: the notes', 'Here it is.']);
    });

    it('a page that does not know links cannot send one', async () => {
      await holdLink();
      const error = 'This page is too old to show how a file goes out. Reload the page or update the app, or press Send without the files.';
      for (const body of [{ withFiles: true }, { withFiles: true }, { withFiles: true, linksShown: false }]) expect(await send(body)).toEqual({ status: 409, body: { code: 'files-not-shown', error } });
      expect(await send({ withFiles: true, linksShown: 'yes' })).toMatchObject({ status: 400 });
      expect((await feed()).entries[0]).toMatchObject({ status: 'waiting', lastError: null });
      expect([postFiles.mock.calls, place]).toEqual([[], []]);
      expect((await send({ withoutFiles: true })).status).toBe(200);
      expect(place).toEqual(['Here it is.\n\nNot sent with this answer: fix.patch, notes.md.']);
    });

    // The check of the interface "linksShown of a yes": the page's own body, and the same one from an older page.
    it('goes with the body that the page makes for it, and not without its linksShown', async () => {
      await holdLink();
      const bodies: Record<string, unknown>[] = [];
      vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
        if (String(path).endsWith('/approve')) bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return Response.json({ csrfToken: 'csrf-1', status: 'sent' });
      });
      // Its module graph listens to the window as soon as it is loaded.
      vi.stubGlobal('window', Object.assign(new EventTarget(), { location: new URL('http://localhost/') }));
      try {
        const { approveEntry } = await import('../../../frontend/src/lib/toApprove.js');
        await approveEntry((await feed()).entries[0]!);
      } finally {
        vi.unstubAllGlobals();
      }
      const [body] = bodies as [Record<string, unknown>];
      const { linksShown, ...older } = body;
      expect(linksShown).toBe(true);
      expect(await gate.approve(OWNER, id, older)).toMatchObject({ status: 409, body: { code: 'files-not-shown' } });
      expect((await gate.approve(OWNER, id, body)).status).toBe(200);
      expect(place).toHaveLength(3);
    });

    it('that arrived asks for nothing more when the rest goes', async () => {
      await holdLink();
      postFiles.mockImplementationOnce(async (_payload, _files, { arrived }) => {
        arrived('notes.md');
        throw new Error('no');
      });
      expect((await send({ withFiles: true, linksShown: true })).status).toBe(502);
      // The card shows only the file that goes out as text.
      expect((await send({ withFiles: true })).status).toBe(200);
      expect(place).toEqual(['fix.patch: the patch', 'Here it is.']);
    });
  });

  it('goes with one yes and without a new line when all files were refused', async () => {
    await hold({}, { '.env': 'secret' });
    expect((await send({})).status).toBe(200);
    expect(place).toEqual(['Here it is.']);
    expect(postFiles).not.toHaveBeenCalled();
  });

  it('sends nothing when the bytes of a file are gone, and names no refused file when the whole set is gone', async () => {
    await hold(TWO, { '.env': 'secret' });
    rmSync(join(home, 'chat-files', KEY, '2'));
    expect((await send()).status).toBe(502);
    expect(await lastError()).toBe('Not sent: notes.md is not on this computer any more. Try again, or press Send without the files.');
    expect(place).toEqual([]);
    rmSync(join(home, 'chat-files', KEY), { recursive: true });
    restart();
    gate.sweep();
    await gate.idle();
    expect((await feed()).entries[0]!.attachments).toMatchObject({ kept: [], left: [{ name: 'fix.patch' }, { name: 'notes.md' }, { name: '.env' }] });
    expect((await send()).status).toBe(200);
    expect(place).toEqual(['Here it is.\n\nNot sent with this answer: fix.patch, notes.md.']);
  });

  it('stops after 2 minutes, before another dashboard may think that the send was cut off', async () => {
    await hold();
    postFiles.mockImplementationOnce((_payload, _files, { signal }) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }));
    const sending = send();
    // The bytes are read from the disk first.
    await eventually(() => expect(postFiles).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(FILES_SEND_MS);
    expect((await sending).status).toBe(502);
    expect(await lastError()).toBe('Not sent: the files took longer than 2 minutes. Try again, or press Send without the files.');
    expect(FILES_SEND_MS + 30_000).toBeLessThan(DELIVERY_OVERDUE_MS);
  });

  it('remembers for 7 days that a place takes no files, until one arrives there', async () => {
    await hold();
    expect(gate.refusesFiles('slack', 'C1')).toBe(false);
    postFiles.mockRejectedValueOnce(new AnswerFilesRefused('No files in this space.', true));
    expect((await send()).status).toBe(502);
    expect(await lastError()).toBe('Not sent: No files in this space. Try again, or press Send without the files.');
    restart();
    expect([gate.refusesFiles('slack', 'C1'), gate.refusesFiles('slack', 'C2'), gate.refusesFiles('google-chat', 'C1')]).toEqual([true, false, false]);
    vi.setSystemTime(T0 + FILES_REFUSED_MS);
    expect(gate.refusesFiles('slack', 'C1')).toBe(false);
    vi.setSystemTime(T0 + 1);
    gate.sweep();
    await gate.idle();
    expect((await send()).status).toBe(200);
    expect(gate.refusesFiles('slack', 'C1')).toBe(false);
  });

  it('does not remember a refusal that is not about the place', async () => {
    await hold();
    postFiles.mockRejectedValueOnce(new AnswerFilesRefused('Press Install Slack again.', false));
    await send();
    expect(gate.refusesFiles('slack', 'C1')).toBe(false);
  });

  it.each(['declined', 'expired'])('deletes the files when the answer is %s', async (end) => {
    await hold();
    if (end === 'declined') gate.decline(OWNER, id, { revision: 1 });
    else {
      vi.setSystemTime(T0 + EXPIRES_AFTER_MS);
      gate.sweep();
    }
    expect((await feed()).decided[0]!.status).toBe(end);
    await eventually(() => expect(onDisk()).toEqual([]));
    expect(place).toEqual([]);
  });

  it('refuses a decision that says both, and one about a message', async () => {
    await hold();
    expect(await send({ withFiles: true, withoutFiles: true })).toMatchObject({ status: 400 });
    expect(await send({ withoutFiles: 'yes' })).toMatchObject({ status: 400 });
    const message = await waits();
    expect(await gate.approve(OWNER, message, { revision: 1, withoutFiles: true })).toMatchObject({ status: 400 });
  });
});

describe('a message that a conversation prepared (PAN-8348)', () => {
  let place: string[];
  let ids: number;

  const restart = (): void => {
    gate = makeGate();
    gate.register({
      ...door,
      postFiles: async (_payload, files, { arrived }) => {
        for (const { name, bytes } of files) {
          place.push(`${name}: ${String(bytes)}`);
          arrived(name);
        }
      },
    });
  };
  const prepare = async (text: string, { files, ...more }: { tieId?: string; files?: Record<string, string>; to?: PreparedMessage['to']; person?: PreparedMessage['person']; secret?: true } = {}) => {
    const id = `p${++ids}`;
    const key = chatFileKey('slack', 'T1', `prepared:${id}`);
    const names = Object.keys(files ?? {});
    if (files !== undefined) await new ChatFiles().load(key, names.map((name) => ({ name, type: null, size: null, ref: name })), async ({ ref }) => ({ bytes: Buffer.from(files[ref!]!) }));
    const result = gate.keepPrepared({
      id, tieId: 'tie-1', door: 'slack', payload: { prepared: id }, owner: { id: 'U1', name: 'Ed' }, place: { key: 'C1', label: '#launch' }, threadKey: 'T1|C1|', conversation: 'otter', text, to: null, person: null,
      ...(files === undefined ? {} : { files: { key, names, kept: names } }), ...more,
    });
    await gate.idle();
    return result;
  };
  const only = async () => {
    const { entries } = await feed();
    expect(entries).toHaveLength(1);
    return entries[0]!;
  };
  const send = async (body: object = {}, credential: DashboardCredential | null = OWNER) => gate.approve(credential, (await only()).id, { revision: 1, ...body });
  const onDisk = (): string[] => readdirSync(join(home, 'chat-files'));

  beforeEach(() => {
    place = [];
    ids = 0;
    door.postAnswer.mockImplementation(async (_payload, text) => void place.push(text));
    restart();
  });

  it('a prepared message waits and tells the place nothing', async () => {
    expect(await prepare('The budget.', { files: { 'budget.csv': 'a,b' }, to: { writer: 'Mia', at: '2026-12-28T11:00:00.000Z' } })).toBe('waits');
    const entry = await only();
    expect(entry).toMatchObject({
      kind: 'answer', status: 'waiting', text: 'The budget.', writerId: 'U1', placeLabel: '#launch', files: 1, answers: null, answerFirst: null, target: { conversation: 'otter' },
      attachments: { state: 'ready', kept: [{ n: 1, name: 'budget.csv' }], left: [] },
    });
    expect(entry.prepared).toEqual({ to: { writer: 'Mia', at: '2026-12-28T11:00:00.000Z' } });
    expect(entry).not.toHaveProperty('automatic');
    expect([await told(), place]).toEqual([[], []]);
    expect(lines.join()).not.toMatch(/budget|launch|Ed/);

    expect((await send({ withFiles: true })).status).toBe(200);
    expect(place).toEqual(['budget.csv: a,b', 'The budget.']);
    expect((await feed()).decided[0]).toMatchObject({ status: 'sent', prepared: true });
  });

  it('keeps whom it is for, and whether a secret was found (PAN-8410)', async () => {
    await prepare('The budget.', { person: { id: 'U2', name: 'Mia' }, secret: true });
    await prepare('The plan.', { tieId: 'tie-2' });
    expect((await feed()).entries.map(({ id }) => getForeignMessage(id)?.context.outgoing)).toEqual([{ person: { id: 'U2', name: 'Mia' }, secret: true }, { person: null }]);
  });

  it('keeps nothing without words, and nothing while the service is off', async () => {
    expect(await prepare(' \n')).toBe('empty');
    gate = makeGate();
    expect(await prepare('The budget.')).toBe('off');
    expect((await feed()).entries).toEqual([]);
  });

  it('a newer prepared message replaces the waiting one and deletes its files', async () => {
    await prepare('For another place.', { tieId: 'tie-2' });
    await prepare('One.', { files: { 'one.csv': '1' } });
    expect(await prepare('Two.', { files: { 'two.csv': '2' } })).toBe('replaced');
    const { entries, decided } = await feed();
    expect(entries.map(({ text, prepared }) => [text, prepared])).toEqual([
      ['For another place.', { to: null }], ['Two.', { to: null, replaced: { trouble: null } }],
    ]);
    expect(decided).toEqual([expect.objectContaining({ text: 'One.', status: 'withdrawn', prepared: true })]);
    await eventually(() => expect(onDisk()).toHaveLength(1));
    expect([await told(), place]).toEqual([[], []]);
  });

  it('says why the replaced one was not sent, also when that one was replaced too', async () => {
    await prepare('One.');
    door.postAnswer.mockRejectedValueOnce(new Error('offline'));
    expect((await send()).status).toBe(502);
    await prepare('Two.');
    expect((await only()).prepared).toEqual({ to: null, replaced: { trouble: 'Not sent: offline' } });
    await prepare('Three.');
    expect(await only()).toMatchObject({ text: 'Three.', lastError: null, prepared: { replaced: { trouble: 'Not sent: offline' } } });
  });

  it('a prepared message that is being sent is not replaced', async () => {
    await prepare('One.');
    let finish: () => void = () => {};
    door.postAnswer.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    const sending = send();
    await eventually(() => expect(door.postAnswer).toHaveBeenCalled());
    expect(await prepare('Two.')).toBe('being-sent');
    expect(await only()).toMatchObject({ text: 'One.', status: 'sending' });
    finish();
    expect((await sending).status).toBe(200);
    expect(await prepare('Two.')).toBe('waits');
  });

  it('replaces one that a restart left half sent, after 3 minutes', async () => {
    await prepare('One.');
    claimForeignMessage((await only()).id, 1, { editedText: null, answerFirst: false, nowMs: Date.now() });
    restart();
    expect(await prepare('Two.')).toBe('being-sent');
    vi.setSystemTime(T0 + DELIVERY_OVERDUE_MS + 1);
    expect(await prepare('Two.')).toBe('replaced');
    expect((await only()).prepared?.replaced?.trouble).toContain('it may have arrived');
  });

  it('a rule for the writer never sends a prepared message', async () => {
    const own = await waits({ writer: { id: 'U1', name: 'Ed' }, owner: { id: null, name: null }, target: TALK });
    expect(gate.switchOn(OWNER, own, { seconds: 5 }).status).toBe(200);
    await prepare('The budget.');
    for (let second = 0; second < 10; second += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      await gate.tick();
    }
    const { entries, decided } = await feed();
    expect(decided).toEqual([expect.objectContaining({ id: own, automaticAfter: 5 })]);
    expect(entries).toEqual([expect.objectContaining({ text: 'The budget.', status: 'waiting' })]);
    // Nobody can be sure whom it is for, so it has no switch either (PAN-8410).
    expect(await gate.switchOn(OWNER, entries[0]!.id, { seconds: 5 })).toMatchObject({ status: 400, body: { code: 'no-person' } });
    expect(place).toEqual([]);
  });

  it.each(['declined', 'expired'])('declining or ending a prepared message posts nothing: %s', async (end) => {
    await prepare('The budget.', { files: { 'budget.csv': 'a,b' } });
    if (end === 'declined') gate.decline(OWNER, (await only()).id, { revision: 1, reason: 'Not yet.' });
    else {
      vi.setSystemTime(T0 + EXPIRES_AFTER_MS);
      gate.sweep();
    }
    expect((await feed()).decided[0]!.status).toBe(end);
    expect([await told(), place]).toEqual([[], []]);
    await eventually(() => expect(onDisk()).toEqual([]));
  });

  it('an agent token cannot approve a prepared message', async () => {
    await prepare('The budget.');
    for (const credential of [null, { kind: 'internal-token' }, { kind: 'token', tokenId: 't', scopes: ['approve'], agentId: 'otter', agentKind: 'conversation' }] as (DashboardCredential | null)[]) {
      expect(await send({}, credential)).toMatchObject({ status: 403 });
    }
    expect(place).toEqual([]);
  });

  it('says "message" in the line for files that do not go', async () => {
    await prepare('The budget.', { files: { 'budget.csv': 'a,b' } });
    expect((await send({ withoutFiles: true })).status).toBe(200);
    expect(place).toEqual(['The budget.\n\nNot sent with this message: budget.csv.']);
  });
});

describe('time and restarts', () => {
  it('opens an entry again that another dashboard left half sent, after 3 minutes', async () => {
    const id = await waits();
    claimForeignMessage(id, 1, { editedText: null, answerFirst: false, nowMs: Date.now() });
    const other = makeGate();
    vi.setSystemTime(T0 + DELIVERY_OVERDUE_MS);
    expect((await other.feed()).entries[0]).toMatchObject({ status: 'sending' });
    vi.setSystemTime(T0 + DELIVERY_OVERDUE_MS + 1);
    const [entry] = (await other.feed()).entries;
    expect(entry?.status).toBe('waiting');
    expect(entry?.lastError).toContain('it may have arrived');
  });

  it('does not open an entry again that it is still sending', async () => {
    const id = await waits();
    let finish: (value: { ok: true }) => void = () => {};
    door.run.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const approval = gate.approve(OWNER, id, { revision: 1 });
    await eventually(() => expect(door.run).toHaveBeenCalled());
    vi.setSystemTime(T0 + 2 * DELIVERY_OVERDUE_MS);
    expect((await feed()).entries[0]).toMatchObject({ status: 'sending' });
    finish({ ok: true });
    expect((await approval).status).toBe(200);
  });

  it('ends what waited 7 days, tells the writer, and deletes it 30 days later', async () => {
    const id = await waits();
    vi.setSystemTime(T0 + EXPIRES_AFTER_MS - 1);
    gate.sweep();
    expect(getForeignMessage(id)?.status).toBe('waiting');
    vi.setSystemTime(T0 + EXPIRES_AFTER_MS);
    gate.sweep();
    expect(getForeignMessage(id)?.status).toBe('expired');
    expect((await told()).at(-1)).toBe('Ed did not answer within 7 days, so nothing ran. Send it again if you still need it.');
    vi.setSystemTime(T0 + EXPIRES_AFTER_MS + KEPT_AFTER_END_MS + 1);
    gate.sweep();
    expect(getForeignMessage(id)).toBeNull();
  });

  it('sweeps by its timer with no page open, and tells the pages of a change', async () => {
    const { approvalGate } = await import('../approval-gate.js');
    const off = approvalGate.register(door);
    const stop = startApprovalGate();
    const admission = await approvalGate.admit(message()) as { waits: string };
    expect(wake).toHaveBeenCalledWith('toApprove');
    vi.setSystemTime(T0 + EXPIRES_AFTER_MS);
    await vi.advanceTimersByTimeAsync(APPROVAL_SWEEP_MS);
    expect(getForeignMessage(admission.waits)?.status).toBe('expired');
    stop();
    off();
  });

  it('shows the notice until it was read once', async () => {
    expect(await feed()).toMatchObject({ othersCanWrite: true, noticeSeen: false });
    gate.noticeSeen(OWNER);
    expect(await feed()).toMatchObject({ noticeSeen: true });
  });
});

describe('the comment a message came from (PAN-7937)', () => {
  /** The payload of a test message is the number of its event, which stands for the comment. */
  const withComments = () => ({ ...door, comments: (payload: object) => [{ key: `github:${(payload as { event: number }).event}`, issueId: 'PAN-1' }] });
  const stateOf = (event: number) => foreignCommentStates([`github:${event}`]).get(`github:${event}`)?.kind;

  it('remembers the comment of a kept, a repeated and a refused message', async () => {
    gate.register(withComments());
    await waits({ text: 'again' });
    await waits({ text: 'again' });
    expect([1, 2].map(stateOf)).toEqual(['held', 'held']);

    for (let i = 1; i < WAITING_PER_WRITER; i += 1) await waits();
    const refused = message();
    expect(await gate.admit(refused)).toEqual({ refused: 'writer_limit' });
    expect(stateOf(events)).toBe('held');

    // It comes again when there is room.
    gate.decline(OWNER, (await feed()).entries[0]!.id, { revision: 1 });
    const admission = await gate.admit(refused) as { waits: string };
    expect((await gate.approve(OWNER, admission.waits, { revision: 1 })).status).toBe(200);
    expect(stateOf(events)).toBe('approved');
  });

  it('remembers the comment that found the list full', async () => {
    gate.register(withComments());
    for (let i = 0; i < WAITING_MAX; i += 1) await waits({ writer: { id: `W${i}`, name: null } });
    expect(await gate.admit(message())).toEqual({ refused: 'list_full' });
    expect(stateOf(events)).toBe('held');
  });

  it('remembers nothing of the owner and of a message that no model reads', async () => {
    gate.register(withComments());
    await gate.admit(message({ writer: { id: 'U1', name: 'Ed' } }));
    await gate.admit(message({ noModel: true }));
    expect([1, 2].map(stateOf)).toEqual([undefined, undefined]);
  });

  it('adds waiting and ended entries in the sweep, before it deletes them', async () => {
    const ids = [await waits(), await waits(), await waits()];
    endForeignMessage(ids[1]!, 1, 'waiting', { status: 'sent', nowMs: T0 });
    endForeignMessage(ids[2]!, 1, 'waiting', { status: 'declined', nowMs: T0 - KEPT_AFTER_END_MS - 1 });
    expect([1, 2, 3].map(stateOf)).toEqual([undefined, undefined, undefined]);
    gate.register(withComments());
    gate.sweep();
    expect(getForeignMessage(ids[2]!)).toBeNull();
    expect([1, 2, 3].map(stateOf)).toEqual(['held', 'approved', 'held']);
  });
});
