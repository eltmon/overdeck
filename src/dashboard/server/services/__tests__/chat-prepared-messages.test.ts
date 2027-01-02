/** PAN-8348: what a conversation may prepare, for which place, and why not. Real files and a real store; the gate is a fake. */
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PASSED_OWNER, passedByApproval } from '../../../../../tests/helpers/passed.js';
import type { ApprovalGate } from '../approval-gate.js';
import type { PreparedMessage } from '../approval-kept-answers.js';
import { AnswerFiles } from '../chat-answer-files.js';
import { ChatFiles } from '../chat-files.js';
import { type MessageToPrepare, PreparedMessages } from '../chat-prepared-messages.js';
import { ChatTies, ChatTieStore, type TiePlace } from '../chat-ties.js';
import { GOOGLE_CHAT_NAME } from '../google-chat-request.js';
import { safeAnswer, SLACK_NAME } from '../slack-request.js';

const LAUNCH: TiePlace = { provider: 'slack', installationId: 'T1', place: 'C1' };
const TEAM: TiePlace = { provider: 'google-chat', installationId: '42', place: 'AAAA' };
const HINT = '\n\nTo answer, mention Overdeck.';

let dir: string;
let next: number;
let ties: ChatTies;
let prepared: PreparedMessages;
let kept: PreparedMessage[];
let outcome: ReturnType<ApprovalGate['keepPrepared']>;
let isEnabled: boolean;
let showFirst: boolean;
/** What sending at once answers. */
let sends: Awaited<ReturnType<ApprovalGate['sendPrepared']>>;
let refusing: boolean;
let install: object | null;
/** The conversation that a name means now, after a `/clear` or a handoff; null for one that is gone. */
let successor: Record<string, string | null>;

const prepare = (more: Partial<MessageToPrepare> = {}, conversation = 'otter') =>
  prepared.prepare(conversation, { text: 'The budget is ready.', files: [], replyTo: null, place: null, ...more });
const connect = async (place: TiePlace, placeLabel: string, conversation = 'otter') => (await ties.connect({ ...place, placeLabel, conversation })).tie;
const sets = (): Promise<string[]> => readdir(join(dir, 'chat-files')).catch(() => []);
/** The conversation has read a message of the place; its id. */
const read = async (place: TiePlace, conversation = 'otter'): Promise<string> => {
  await ties.enqueue(place, { thread: '1.1', eventId: `e${(next += 1)}`, requester: 'olive', name: 'Olive', text: 'and the budget?', files: 0, passed: PASSED_OWNER });
  const { message } = (await ties.messages()).at(-1)!;
  await ties.change(message, { state: 'sending', conversation, sentAt: 1 });
  return message.id;
};

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'prepared-')));
  await mkdir(join(dir, 'project'));
  next = 0;
  kept = [];
  outcome = 'waits';
  isEnabled = true;
  showFirst = true;
  sends = null;
  refusing = false;
  install = { installer: { id: 'olive', name: 'Olive' }, allowlist: [{ id: 'mia', name: 'Mia' }] };
  successor = {};
  const files = new ChatFiles({ root: () => join(dir, 'chat-files') });
  ties = new ChatTies({
    store: new ChatTieStore(() => join(dir, 'chat-ties.json')), installs: { get: async () => install as never }, files, queued: () => undefined, now: () => 1_000, newId: () => `id-${(next += 1)}`,
  });
  prepared = new PreparedMessages({
    ties,
    files,
    answerFiles: new AnswerFiles({ ties, files, folders: async () => ({ cwd: join(dir, 'project'), folders: [join(dir, 'project')] }), placeRefuses: () => refusing }),
    resolve(name) {
      const now = successor[name] === undefined ? name : successor[name];
      return now === null ? { kind: 'gone' } : { kind: 'ok', conversation: { name: now } as never };
    },
    port: ({ provider }) => ({ name: provider === 'slack' ? SLACK_NAME : GOOGLE_CHAT_NAME, safeAnswer, enabled: async () => isEnabled }),
    hintFor: async ({ id }) => ((await ties.needsHint(id)) ? HINT : ''),
    keepPrepared(message) {
      if (outcome === 'waits' || outcome === 'replaced') kept.push(message);
      return outcome;
    },
    showFirst: () => showFirst,
    async sendPrepared(message) {
      if (sends === null) kept.push(message);
      return sends;
    },
    now: () => 2_000,
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a message of the place that a prepared one answers (PAN-8503)', () => {
  const state = async (): Promise<unknown> => (await ties.messages()).map(({ message }) => [message.state, message.sentByHand]);

  it.each(['sent', 'waits'] as const)('is noted as answered when the prepared message %s', async (how) => {
    showFirst = how === 'waits';
    await connect(LAUNCH, '#launch');
    const id = await read(LAUNCH);
    expect(await prepare({ replyTo: id })).toMatchObject({ ok: true });
    expect(await state()).toEqual([['sending', true]]);
  });

  it('is over when it was owed, and its thread is still known', async () => {
    await connect(LAUNCH, '#launch');
    const id = await read(LAUNCH);
    await ties.change({ id, state: 'sending' }, { state: 'owed' });
    await ties.notify('otter', 'Send it.', id);
    expect(await prepare({ replyTo: id })).toMatchObject({ ok: true });
    expect(await state()).toEqual([]);
    expect(await ties.notices()).toEqual([]);
    expect(await prepare({ replyTo: id })).toMatchObject({ ok: true, thread: 'reply' });
  });

  it('stays owed when nothing was kept', async () => {
    await connect(LAUNCH, '#launch');
    const id = await read(LAUNCH);
    await ties.change({ id, state: 'sending' }, { state: 'owed' });
    outcome = 'being-sent';
    expect(await prepare({ replyTo: id })).toMatchObject({ ok: false });
    expect(await state()).toEqual([['owed', undefined]]);
  });
});

describe('the place', () => {
  it('refuses a conversation without one, and one whose place belongs to another conversation', async () => {
    const refusal = {
      ok: false, status: 409, code: 'no-connected-place',
      error: 'This conversation is not connected to a Slack channel or a Google Chat space, so it cannot prepare a message for one. Your operator can connect it.',
    };
    expect(await prepare()).toEqual(refusal);
    await connect(LAUNCH, '#launch', 'badger');
    expect(await prepare()).toEqual(refusal);
    successor = { badger: null };
    expect(await prepare({}, 'badger')).toEqual(refusal);
    expect(kept).toEqual([]);
  });

  it('is the only one, also after the conversation got a new name', async () => {
    const tie = await connect(LAUNCH, '#launch');
    successor = { otter: 'otter-2' };
    expect(await prepare()).toMatchObject({ code: 'no-connected-place' });
    expect(await prepare({}, 'otter-2')).toEqual({ ok: true, place: '#launch', service: 'Slack', thread: 'new', replaced: false, kept: [], left: [], folders: null });
    expect(kept).toEqual([expect.objectContaining({
      tieId: tie.id, door: 'slack', owner: { id: 'olive', name: 'Olive' }, place: { key: 'C1', label: '#launch' }, conversation: 'otter-2', to: null,
      payload: expect.objectContaining({ actorId: 'olive', replyTo: { kind: 'slack-thread', channel: 'C1', threadTs: null } }),
    })]);
  });

  it('has to be named when there are several, by its id or its name', async () => {
    await connect(LAUNCH, '#launch');
    await connect(TEAM, 'Team');
    const places = 'Name one of these in place: "#launch" (C1), "Team" (AAAA).';
    expect(await prepare()).toEqual({ ok: false, status: 409, code: 'choose-place', error: `This conversation is connected to several places. ${places}` });
    expect(await prepare({ place: 'sales' })).toEqual({ ok: false, status: 409, code: 'choose-place', error: `This is not the name or the id of one connected place. ${places}` });
    for (const place of ['#launch', 'Launch', 'C1', 'team', 'AAAA']) expect(await prepare({ place }), place).toMatchObject({ ok: true });
    expect(kept.map(({ door }) => door)).toEqual(['slack', 'slack', 'slack', 'google-chat', 'google-chat']);
  });

  it('is never another one than the one that was named', async () => {
    await connect(LAUNCH, '#launch');
    expect(await prepare({ place: '#sales' })).toMatchObject({ code: 'choose-place' });
    await connect({ ...LAUNCH, place: 'C2' }, '#Launch');
    expect(await prepare({ place: '#launch' })).toMatchObject({ code: 'choose-place' });
    expect(await prepare({ place: 'C2' })).toMatchObject({ ok: true, place: '#Launch' });
  });
});

describe('with messages of Overdeck going out at once (PAN-8465)', () => {
  beforeEach(() => { showFirst = false; });

  it('sends it, says so, and keeps none for the operator', async () => {
    await connect(LAUNCH, '#launch');
    const result = await prepare();
    expect(result).toEqual({ ok: true, place: '#launch', service: 'Slack', thread: 'new', replaced: false, sent: true, kept: [], left: [], folders: null });
    expect(kept).toHaveLength(1);
  });

  it('answers with the reason when it did not go out, and keeps no file', async () => {
    await connect(LAUNCH, '#launch');
    await writeFile(join(dir, 'project', 'budget.csv'), 'a,b');
    sends = { why: 'The check for keys and passwords found something, so nothing was sent.' };
    expect(await prepare({ files: ['budget.csv'] })).toEqual({ ok: false, status: 409, code: 'not-sent', error: sends.why });
  });

  it('says that the chat is off, and keeps no file', async () => {
    await connect(LAUNCH, '#launch');
    await writeFile(join(dir, 'project', 'budget.csv'), 'a,b');
    sends = 'off';
    expect(await prepare({ files: ['budget.csv'] })).toMatchObject({ code: 'chat-off' });
    expect(await sets()).toEqual([]);
  });
});

describe('the thread', () => {
  it('is the one of the earlier message, which also decides the place', async () => {
    await connect(LAUNCH, '#launch');
    await connect(TEAM, 'Team');
    const id = await read(TEAM);
    expect(await prepare({ replyTo: id, place: '#launch' })).toMatchObject({ ok: true, place: 'Team', thread: 'reply' });
    expect(kept[0]).toMatchObject({
      to: { writer: null, at: '1970-01-01T00:00:01.000Z' }, threadKey: '42|AAAA|1.1', payload: { replyTo: { kind: 'google-chat-thread', space: 'AAAA', thread: '1.1' } },
    });
    expect((kept[0]!.payload as { replyTo: object }).replyTo).not.toHaveProperty('opensThread');
  });

  it('is refused for an unknown message and for one of another conversation', async () => {
    await connect(LAUNCH, '#launch');
    await connect(TEAM, 'Team', 'badger');
    const id = await read(TEAM, 'badger');
    for (const replyTo of ['id-99', id]) {
      expect(await prepare({ replyTo })).toEqual({ ok: false, status: 404, code: 'unknown-message', error: 'No earlier chat message with this id is known. Leave reply_to out to start a new message.' });
    }
    expect(await prepare({ replyTo: id }, 'badger')).toMatchObject({ ok: true });
  });
});

describe('whom it is for (PAN-8410)', () => {
  it('a reply names the person, a new message and a reply to the owner name nobody', async () => {
    await connect(TEAM, 'Team');
    const ownersId = await read(TEAM);
    await ties.enqueue(TEAM, { thread: '2.2', eventId: 'by-mia', requester: 'mia', name: 'Mia', text: 'and the budget?', files: 0, passed: passedByApproval('m-1') });
    const { message } = (await ties.messages()).at(-1)!;
    await ties.change(message, { state: 'sending', conversation: 'otter', sentAt: 1 });
    for (const replyTo of [message.id, ownersId, null]) await prepare({ replyTo });
    expect(kept.map(({ person }) => person)).toEqual([{ id: 'mia', name: 'Mia' }, null, null]);
    // The page gets `to`, which has no id.
    expect(kept[0]!.to).toEqual({ writer: 'Mia', at: '1970-01-01T00:00:01.000Z' });
  });

  it('a reply to a message from before the update names nobody', async () => {
    const tie = await connect(TEAM, 'Team');
    vi.spyOn(ties, 'earlier').mockResolvedValue({ tie, message: { id: 'old', thread: '2.2', writer: 'Mia', at: 1_000 } });
    expect(await prepare({ replyTo: 'old' })).toMatchObject({ ok: true, thread: 'reply' });
    expect(kept[0]).toMatchObject({ person: null, to: { writer: 'Mia' } });
  });
});

describe('what goes along', () => {
  const put = (name: string, content: string): Promise<void> => writeFile(join(dir, 'project', name), content);

  beforeEach(async () => {
    await connect(TEAM, 'Team');
  });

  it('keeps and refuses the same files as the tool for an answer', async () => {
    // Built here: the push protection of GitHub would take it for a real one.
    const token = ['ghp', 'a1B2'.repeat(9)].join('_');
    await put('budget.csv', 'a,b');
    await put('.env', 'A=1');
    await put('token.txt', `use ${token}`);
    await put('shot.png', 'picture');
    await writeFile(join(dir, 'plan.md'), 'the plan');
    expect(await prepare({ files: ['budget.csv', '.env', 'token.txt', 'shot.png', '../plan.md'] })).toMatchObject({
      ok: true, kept: [{ name: 'budget.csv', size: 3 }, { name: 'shot.png', size: 7 }], folders: [join(dir, 'project')],
      left: [{ name: '.env', why: 'secret' }, { name: 'token.txt', why: 'secret' }, { name: 'plan.md', why: 'outside' }],
    });
    expect(kept[0]!.files).toMatchObject({ names: ['budget.csv', 'shot.png', '.env', 'token.txt', 'plan.md'], kept: ['budget.csv', 'shot.png'] });
    expect(kept[0]!.text).not.toMatch(/\.env|token\.txt|plan\.md/);
    expect(kept[0]!.secret).toBe(true);
  });

  it('takes a secret and a call to everybody out of the text', async () => {
    const token = ['ghp', 'a1B2'.repeat(9)].join('_');
    await prepare({ text: `<!channel> use ${token}` });
    expect(kept[0]!.text).not.toContain(token);
    expect(kept[0]!.text).not.toContain('<!channel>');
    expect(kept[0]!.secret).toBe(true);
    await prepare();
    expect(kept[1]).not.toHaveProperty('secret');
  });

  it('refuses a call that has nothing to send, and keeps no file of it', async () => {
    await put('.env', 'A=1');
    expect(await prepare({ text: ' ', files: ['.env', 'gone.md'] })).toEqual({
      ok: false, status: 409, code: 'nothing-to-send', error: 'There is no text, and none of the files can be sent: .env (it may hold a key, a password or a sign-in), gone.md (there is no such file).',
    });
    expect(await prepare({ text: null })).toMatchObject({ code: 'nothing-to-send' });
    expect([kept, await sets()]).toEqual([[], []]);
  });

  it('refuses files for a place that takes none', async () => {
    refusing = true;
    await put('budget.csv', 'a,b');
    expect(await prepare({ files: ['budget.csv'] })).toEqual({ ok: false, status: 409, code: 'no-files-here', error: 'Google Chat refused files in this place, so this message cannot have any.' });
    expect(await prepare()).toMatchObject({ ok: true });
  });

  it.each([['being-sent', 'being-sent'], ['off', 'chat-off'], ['empty', 'nothing-to-send']] as const)('keeps no file when the gate answers %s', async (answer, code) => {
    await put('budget.csv', 'a,b');
    outcome = answer;
    expect(await prepare({ files: ['budget.csv'] })).toMatchObject({ ok: false, status: 409, code });
    expect(await sets()).toEqual([]);
  });

  it('keeps no file when something fails, and the next call goes on', async () => {
    await put('budget.csv', 'a,b');
    vi.spyOn(ties, 'needsHint').mockRejectedValueOnce(new Error('the disk is full'));
    await expect(prepare({ files: ['budget.csv'] })).rejects.toThrow('the disk is full');
    expect(await sets()).toEqual([]);
    expect(await prepare({ files: ['budget.csv'] })).toMatchObject({ ok: true });
    expect(await sets()).toHaveLength(1);
  });

  it('says how to answer, and counts that once for a message and what takes its place', async () => {
    await prepare();
    outcome = 'replaced';
    expect(await prepare()).toMatchObject({ replaced: true });
    expect(kept.map(({ text }) => text)).toEqual(Array.from({ length: 2 }, () => `The budget is ready.${HINT}`));
    expect((await ties.all())[0]!.hinted).toBe(1);
  });
});

it('refuses while the service is switched off, or nobody can say who the owner is', async () => {
  await connect(LAUNCH, '#launch');
  isEnabled = false;
  expect(await prepare()).toMatchObject({ ok: false, status: 409, code: 'chat-off' });
  isEnabled = true;
  install = null;
  expect(await prepare()).toMatchObject({ ok: false, status: 409, code: 'chat-off' });
  expect(kept).toEqual([]);
});
