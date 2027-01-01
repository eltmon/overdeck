/** PAN-7885: prompts of guests at the real gate, with the real records and a fake hub. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SharedSubmitReason, ToApproveFeed } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));
vi.mock('../../../../lib/overdeck/conversations.js', async (original) => ({
  ...(await original<object>()),
  getConversationByName: (name: string) => (name === 'otter' ? { title: 'Fix the login' } : null),
}));

const { closeOverdeckDatabase, getOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { listForeignMessagePeople } = await import('../../../../lib/overdeck/foreign-message-records.js');
const { approvalGate: gate } = await import('../approval-gate.js');
const { endPromptsWithoutShare, endSharedPrompts, guestPromptGate, sharedSessionDoor } = await import('../shared-session-door.js');
const { sharedPromptRefusal } = await import('@overdeck/contracts');

const PAGE = { kind: 'root-session' } as never;
const ED = { githubId: 1, login: 'ed', avatarUrl: 'https://a/1' };
const MIA = { githubId: 7, login: 'mia', avatarUrl: 'https://a/7' };
const BEN = { githubId: 8, login: 'ben', avatarUrl: 'https://a/8' };
const T0 = Date.parse('2027-01-01T09:00:00.000Z');
const WAITS = "Your message waits for ed's approval. No model has read it.";

const fakeHub = () => ({
  standingOf: vi.fn((): boolean | null => true),
  enqueueApproved: vi.fn((_prompt: unknown, text: string, _note: string | null, _onFailed?: (reason: SharedSubmitReason) => void) => {
    const reason = sharedPromptRefusal(text);
    return reason === null ? { ok: true as const, position: 1 } : { ok: false as const, reason };
  }),
  tellWriter: vi.fn(),
});

const oldHome = process.env.OVERDECK_HOME;
let home: string;
let hub: ReturnType<typeof fakeHub>;
let hubs: Record<string, ReturnType<typeof fakeHub>>;
let unregister: () => void;
let presses: number;

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  closeOverdeckDatabase();
  home = mkdtempSync(join(tmpdir(), 'pan-7885-door-'));
  process.env.OVERDECK_HOME = home;
  hub = fakeHub();
  hubs = { BCDFGHJK: hub };
  presses = 0;
  unregister = gate.register(sharedSessionDoor((code) => (hubs[code] ?? null) as never));
});

afterEach(async () => {
  await gate.idle();
  unregister();
  vi.useRealTimers();
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

interface Press { text?: string; writer?: typeof MIA; source?: 'contributor' | 'controller'; draft?: typeof MIA & { text: string }; code?: string; conversation?: string; holds?: () => boolean }
const press = ({ text = 'Run the tests', writer = MIA, source = 'contributor', draft, code = 'BCDFGHJK', conversation = 'otter', holds = () => true }: Press = {}) => {
  presses += 1;
  return guestPromptGate(code, conversation).admit({ clientId: `c${presses}`, source, writer, draft: draft ?? null }, text, ED, holds);
};
const feed = async (): Promise<ToApproveFeed> => (await gate.list(PAGE)).body as ToApproveFeed;
const waiting = async () => {
  const [entry] = (await feed()).entries;
  if (!entry) throw new Error('nothing waits');
  return entry;
};
const approve = async (body: Record<string, unknown> = {}) => {
  const { id, revision } = await waiting();
  return gate.approve(PAGE, id, { revision, ...body });
};
const told = async () => {
  await gate.idle();
  return hub.tellWriter.mock.calls.map(([prompt, status]) => ({ clientId: prompt.clientId, ...status }));
};

describe('who waits', () => {
  it.each(['contributor', 'controller'] as const)('keeps the prompt of a %s, with who, from where and the full text', async (source) => {
    const text = `Run the tests\n${'x'.repeat(300)}`;
    expect(await press({ source, text })).toBe('waits');
    expect((await feed()).entries).toEqual([expect.objectContaining({
      service: 'shared-session', writerId: '7', writerName: 'mia', placeLabel: 'Fix the login', text, files: 0, answerFirst: null,
      target: expect.objectContaining({ conversation: 'otter', issueId: null, projects: [] }),
    })]);
    expect(hub.enqueueApproved).not.toHaveBeenCalled();
    expect(await told()).toEqual([{ clientId: 'c1', state: 'waits', text: WAITS, excerpt: text.slice(0, 200) }]);
  });

  it('lets the data owner through by GitHub id, also under another login, and keeps nothing', async () => {
    expect(await press({ writer: { ...ED, login: 'ed-laptop' }, source: 'controller' })).toBe('passed');
    expect((await feed()).entries).toEqual([]);
    expect(await press({ writer: { ...MIA, login: 'ed' } })).toBe('waits');
  });

  it('names the author of a suggestion, and the one who pressed Send as the writer', async () => {
    await press({ source: 'controller', draft: { ...BEN, text: 'my idea' }, text: 'my better idea' });
    expect(await waiting()).toMatchObject({ writerName: 'mia', placeLabel: 'Fix the login · suggested by @ben', text: 'my better idea' });
  });

  it('calls a conversation without a title by its name', async () => {
    await press({ conversation: 'badger' });
    expect(await waiting()).toMatchObject({ placeLabel: 'badger' });
  });

  it('makes one entry for each press, and one for a press that comes twice', async () => {
    await press();
    await press();
    expect((await feed()).entries).toHaveLength(2);
    presses -= 1;
    expect(await press()).toBe('waits');
    expect((await feed()).entries).toHaveLength(2);
  });

  it('refuses the sixth prompt of a guest, and one of a share that has ended', async () => {
    for (let n = 0; n < 5; n++) expect(await press()).toBe('waits');
    expect(await press()).toBe('refused');
    expect((await told()).at(-1)).toMatchObject({ clientId: 'c6', state: 'ended', text: expect.stringContaining('5 messages waiting') });
    expect(await press({ writer: BEN, holds: () => false })).toBe('refused');
    expect((await feed()).entries).toHaveLength(5);
  });
});

it('is registered as soon as there is a manager of shares', async () => {
  unregister();
  await expect(press()).rejects.toThrow('the shared-session door is not registered');
  const { getShareManager, setShareManagerForTests } = await import('../share-host.js');
  setShareManagerForTests(null);
  expect(getShareManager().hubOf('BCDFGHJK')).toBeNull();
  expect(await press()).toBe('waits');
  expect((await approve()).body).toMatchObject({ error: expect.stringContaining('could not read who may write') });
  setShareManagerForTests(null);
});

describe('what the owner decides', () => {
  it('queues exactly the text that the owner saw, and tells the guest', async () => {
    await press();
    expect((await approve()).status).toBe(200);
    expect(hub.enqueueApproved).toHaveBeenCalledExactlyOnceWith(
      { clientId: 'c1', source: 'contributor', writer: MIA, draft: null, shortCode: 'BCDFGHJK', conversation: 'otter', excerpt: 'Run the tests' }, 'Run the tests', null, expect.any(Function),
    );
    expect((await told()).at(-1)).toMatchObject({ state: 'approved', text: 'Ed approved your message. Overdeck works on it now.' });
  });

  it('tells the guest the reason of a refusal', async () => {
    await press();
    const { id, revision } = await waiting();
    expect(gate.decline(PAGE, id, { revision, reason: 'Not today' }).status).toBe(200);
    expect((await told()).at(-1)).toMatchObject({ state: 'ended', text: 'Ed declined your message. They wrote: "Not today"' });
    expect(hub.enqueueApproved).not.toHaveBeenCalled();
  });

  it('does not send an edit that became a command: the prompt waits again and the card says why', async () => {
    await press();
    expect(await approve({ text: '/clear' })).toMatchObject({ status: 502, body: { error: expect.stringContaining('cannot be empty, start with /') } });
    expect(await waiting()).toMatchObject({ status: 'waiting', text: 'Run the tests', lastError: expect.stringContaining('start with /') });
    expect((await approve({ text: 'Run two tests' })).status).toBe(200);
    expect(hub.enqueueApproved).toHaveBeenLastCalledWith(expect.anything(), 'Run two tests', null, expect.any(Function));
  });

  it('keeps the entry when the queue is full', async () => {
    await press();
    hub.enqueueApproved.mockReturnValueOnce({ ok: false, reason: 'queue_full' } as never);
    expect((await approve()).body).toMatchObject({ error: 'Not sent: 20 prompts wait for the agent already. Try again later.' });
    expect(await waiting()).toMatchObject({ status: 'waiting' });
  });

  it('puts a line in front after a countdown, which names the guest', async () => {
    await press();
    await gate.tick();
    expect(gate.switchOn(PAGE, (await waiting()).id, { seconds: 5 })).toMatchObject({ status: 200 });
    for (let second = 0; second < 6; second++) {
      await vi.advanceTimersByTimeAsync(1_000);
      await gate.tick();
    }
    expect(hub.enqueueApproved).toHaveBeenCalledExactlyOnceWith(
      expect.anything(), 'Run the tests',
      'This prompt is from a guest of the shared session: GitHub user 7 ("mia"), let through automatically by a rule of the owner, who may not have read it.',
      expect.any(Function),
    );
    expect((await told()).map(({ state }) => state)).toEqual(['waits', 'waits', 'approved']);
  });

  it.each([
    ['the share has no live hub', () => { hubs = {}; }],
    ['the hub has no snapshot yet', () => { hub.standingOf.mockReturnValue(null); }],
  ])('keeps the entry and says why while %s', async (_case, lose) => {
    await press();
    lose();
    expect(await approve()).toMatchObject({ status: 502, body: { error: 'Not sent: Overdeck could not read who may write now. Try again.' } });
    expect(await waiting()).toMatchObject({ status: 'waiting', lastError: expect.stringContaining('could not read who may write') });
    expect(hub.enqueueApproved).not.toHaveBeenCalled();
  });

  it('ends the entry of a guest who is no contributor any more', async () => {
    await press();
    hub.standingOf.mockReturnValue(false);
    expect((await approve()).status).toBe(409);
    expect(hub.standingOf).toHaveBeenCalledWith(7, 'contributor');
    expect(hub.enqueueApproved).not.toHaveBeenCalled();
    expect((await feed()).decided).toEqual([expect.objectContaining({ status: 'declined' })]);
  });
});

describe('what a guest reads again after a reconnect', () => {
  const statuses = (githubId = MIA.githubId, code = 'BCDFGHJK') => guestPromptGate(code, 'otter').statuses(githubId);

  it('has all that wait, oldest first, and the last one that ended, of this guest in this share', async () => {
    const decide = async (text: string, how: 'approve' | 'decline') => {
      const entry = (await feed()).entries.find((candidate) => candidate.text === text);
      if (!entry) throw new Error('nothing waits');
      await vi.advanceTimersByTimeAsync(1_000);
      if (how === 'approve') await gate.approve(PAGE, entry.id, { revision: entry.revision });
      else gate.decline(PAGE, entry.id, { revision: entry.revision });
      await gate.idle();
    };
    hubs['LMNPQRST'] = fakeHub();
    for (const text of ['one', 'two', 'three', 'four']) {
      await press({ text });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await press({ text: 'of ben', writer: BEN });
    await press({ text: 'elsewhere', code: 'LMNPQRST' });
    await decide('two', 'decline');
    expect(statuses()).toEqual([
      { clientId: 'c1', excerpt: 'one', state: 'waits', text: WAITS },
      { clientId: 'c3', excerpt: 'three', state: 'waits', text: WAITS },
      { clientId: 'c4', excerpt: 'four', state: 'waits', text: WAITS },
      { clientId: 'c2', excerpt: 'two', state: 'ended', text: 'Ed declined your message.' },
    ]);
    await decide('one', 'approve');
    expect(statuses().map(({ clientId, state }) => `${clientId} ${state}`)).toEqual(['c3 waits', 'c4 waits', 'c1 approved']);
    expect(statuses(BEN.githubId).map(({ excerpt }) => excerpt)).toEqual(['of ben']);
    expect(statuses(MIA.githubId, 'LMNPQRST').map(({ excerpt }) => excerpt)).toEqual(['elsewhere']);
    expect(statuses(ED.githubId)).toEqual([]);
  });
});

describe('an approved prompt that is not delivered (PAN-8439)', () => {
  const NOT_TAKEN = 'The prompt was not delivered, because the conversation did not take it.';
  const statuses = () => guestPromptGate('BCDFGHJK', 'otter').statuses(MIA.githubId);
  /** What the hub calls when the delivery of the nth approved prompt fails. */
  const failed = (reason: SharedSubmitReason, nth = 0) => hub.enqueueApproved.mock.calls[nth]?.[3]?.(reason);

  it.each([
    ['delivery_refused', NOT_TAKEN],
    ['delivery_unknown', 'The prompt may not have reached the agent, because its delivery broke off.'],
    ['grant_revoked', 'The prompt was not delivered, because its writer may not send prompts any more.'],
  ] as const)('stores for %s the sentence that the writer and the owner read', async (reason, text) => {
    await press();
    await approve();
    await gate.idle();
    failed(reason);
    expect(statuses()).toEqual([{ clientId: 'c1', excerpt: 'Run the tests', state: 'ended', text }]);
    expect((await feed()).decided).toEqual([expect.objectContaining({ status: 'sent', reason: text })]);
  });

  it('is the last one that ended, also when another prompt was approved after it', async () => {
    await press({ text: 'one' });
    await approve();
    await vi.advanceTimersByTimeAsync(1_000);
    await press({ text: 'two' });
    await approve();
    await vi.advanceTimersByTimeAsync(1_000);
    failed('delivery_refused');
    expect(statuses()).toEqual([{ clientId: 'c1', excerpt: 'one', state: 'ended', text: NOT_TAKEN }]);
  });

  it('tells a controller, with what they wrote and not the edit of the owner, and leaves a contributor to the ack', async () => {
    await press({ source: 'controller', draft: { ...BEN, text: 'my idea' }, text: 'my better idea' });
    await approve({ text: 'the words of ed' });
    await gate.idle();
    hub.tellWriter.mockClear();
    failed('delivery_unknown');
    expect(hub.tellWriter.mock.calls).toEqual([[
      expect.objectContaining({ clientId: 'c1', writer: MIA }),
      { state: 'ended', text: 'The prompt may not have reached the agent, because its delivery broke off.', excerpt: 'my better idea' },
    ]]);

    await press();
    await approve();
    await gate.idle();
    hub.tellWriter.mockClear();
    failed('delivery_refused', 1);
    expect(hub.tellWriter).not.toHaveBeenCalled();
  });

  it('tells the controller although the sentence cannot be stored, and logs no person, code or text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await press({ source: 'controller' });
    await approve();
    await gate.idle();
    hub.tellWriter.mockClear();
    getOverdeckDatabase().exec('ALTER TABLE foreign_messages RENAME TO foreign_messages_gone');
    failed('delivery_refused');
    expect(warn.mock.calls).toEqual([['[to-approve] the failed delivery of a shared prompt could not be stored']]);
    expect(hub.tellWriter).toHaveBeenCalledExactlyOnceWith(expect.anything(), { state: 'ended', text: NOT_TAKEN, excerpt: 'Run the tests' });
  });

  it('says nothing more of a prompt whose entry was deleted in the meantime', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await press({ source: 'controller' });
    await approve();
    await gate.idle();
    hub.tellWriter.mockClear();
    getOverdeckDatabase().exec('DELETE FROM foreign_messages');
    failed('delivery_refused');
    expect(warn).not.toHaveBeenCalled();
    expect(hub.tellWriter).toHaveBeenCalledTimes(1);
  });

  it('says what is left of a countdown when the guest connects again', async () => {
    await press();
    await gate.tick();
    expect(gate.switchOn(PAGE, (await waiting()).id, { seconds: 30 })).toMatchObject({ status: 200 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(statuses()).toEqual([expect.objectContaining({ state: 'waits', text: 'Your message goes on in 1 second unless ed stops it. No model has read it.' })]);
  });
});

describe('the end of a share', () => {
  it('ends its entries with their words and the rules for its guests, and leaves another share alone', async () => {
    await press();
    gate.switchOn(PAGE, (await waiting()).id, { seconds: 60 });
    hubs['LMNPQRST'] = fakeHub();
    await press({ code: 'LMNPQRST', writer: BEN });
    endSharedPrompts('BCDFGHJK');
    const { entries, decided } = await feed();
    expect(entries.map(({ writerName }) => writerName)).toEqual(['ben']);
    expect(decided).toEqual([expect.objectContaining({ service: 'shared-session', status: 'disconnected', text: '', writerName: 'mia' })]);
    expect(listForeignMessagePeople()).toEqual([]);
  });

  it('ends at the start what belongs to no share, also a rule without an entry', async () => {
    await press();
    gate.switchOn(PAGE, (await waiting()).id, { seconds: 60 });
    hubs['LMNPQRST'] = fakeHub();
    // Entries of one millisecond have no order.
    await vi.advanceTimersByTimeAsync(1_000);
    await press({ code: 'LMNPQRST', writer: BEN });
    endPromptsWithoutShare(new Set(['BCDFGHJK', 'LMNPQRST']));
    expect((await feed()).entries).toHaveLength(2);
    expect((await approve()).status).toBe(200);
    endPromptsWithoutShare(new Set(['LMNPQRST']));
    expect(listForeignMessagePeople()).toEqual([]);
    expect((await feed()).entries.map(({ writerName }) => writerName)).toEqual(['ben']);
    endPromptsWithoutShare(new Set());
    expect((await feed()).entries).toEqual([]);
  });
});
