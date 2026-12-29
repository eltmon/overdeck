/** PAN-7881: what waits for the owner, and what one decision does. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MessageTarget, ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { wake } = vi.hoisted(() => ({ wake: vi.fn() }));
vi.mock('../needs-you-state.js', () => ({ wakeNeedsYouWatch: wake }));
vi.mock('../approval-gate-facts.js', () => ({ NOT_WAITING_YET: new Set(['linear']), describeTarget: vi.fn((target: object) => target), othersCanWrite: vi.fn(() => false) }));

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { claimForeignMessage, getForeignMessage, insertForeignMessage } from '../../../../lib/overdeck/foreign-message-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { type ApprovalGate, DELIVERY_OVERDUE_MS, EXPIRES_AFTER_MS, type ForeignMessage, type GateDoor, isPassed, KEPT_AFTER_END_MS, makeApprovalGate, WAITING_MAX, WAITING_PER_WRITER, type WrittenMessage } from '../approval-gate.js';
import { APPROVAL_SWEEP_MS, startApprovalGate } from '../approval-gate-boot.js';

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
    now: Date.now, newId: () => `m-${prefix}-${++ids}`, describeTarget: (target) => target as never, othersCanWrite: () => true, log: (line) => { lines.push(line); },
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

describe('who waits', () => {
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
    expect((await told()).at(-1)).toBe('Ed approved your message. Overdeck works on it now.');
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
    expect((await told()).filter((text) => text === 'The answer waits for Ed.')).toHaveLength(1);
    expect(door.postAnswer).not.toHaveBeenCalled();

    expect((await gate.approve(OWNER, entry!.id, { revision: 1, text: 'a better answer' })).status).toBe(200);
    expect((await gate.approve(OWNER, entry!.id, { revision: 1 })).status).toBe(409);
    expect(door.postAnswer.mock.calls).toEqual([[{ event: 1 }, 'a better answer']]);
    expect(lines.join('\n')).not.toMatch(/the answer\b|better/);
  });

  it('does not post an answer when nobody knows what the owner chose', () => {
    expect(gate.holdAnswer(['m-lost'], 'turn:1', 'the answer')).toBe(true);
    expect(lines).toEqual(['[to-approve] m-lost answer_not_posted']);
  });

  it('posts a held answer with the edit, or says that it is not shared', async () => {
    const parent = await waits();
    const record = getForeignMessage(parent)!;
    for (const id of ['a-1', 'a-2']) insertForeignMessage({ ...record, id, eventKey: id, kind: 'answer', parentId: parent, text: 'the answer' });
    expect((await feed()).entries.find(({ id }) => id === 'a-1')).toMatchObject({ kind: 'answer', answers: 'fix PAN-1, try 1', answerFirst: null });
    await gate.approve(OWNER, 'a-1', { revision: 1, text: 'a better answer' });
    expect(door.postAnswer.mock.calls).toEqual([[{ event: 1 }, 'a better answer']]);
    expect(door.run).not.toHaveBeenCalled();
    gate.decline(OWNER, 'a-2', { revision: 1 });
    expect((await told()).at(-1)).toBe('Ed does not share an answer.');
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
