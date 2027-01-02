/**
 * PAN-7719 WI-3: where the questions and permission requests of Google Chat work go, and how their cards
 * end. The ask store, the posting client, the watch and the Worker's frame decoder are real; the
 * directory with Google behind it, the allowlist and the subjects are fakes. The clock moves by hand.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DirectoryToMachineFrame, IntegrationChatCall, IntegrationChatCard, IntegrationChatResult, MachineToDirectoryFrame } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { chatCallOf } from '../../../../../services/connect/src/integrations/google-chat-call.ts';
import { noteGivenAnswer, resetGivenAnswers } from '../../../../lib/given-answers.js';
import { createChatAskSources, type AskAnswer, type PendingAsk } from '../chat-ask-sources.js';
import { emptyChatRecord } from '../chat-threads.js';
import type { TiedWork } from '../chat-ties.js';
import { createGoogleChatApi } from '../google-chat-api.js';
import { parseCardAnswer } from '../google-chat-ask-card.js';
import { createGoogleChatAsks, GoogleChatAskStore, type GoogleChatAskEvent, type GoogleChatAskRecord, type GoogleChatAsks, type GoogleChatAskWatch } from '../google-chat-asks.js';
import { QUESTION_OVERDUE_MS, WAITS_FOR_OPERATOR } from '../question-places.js';
import { GOOGLE_CHAT_TEXT } from '../google-chat-request.js';
import { directRecordKey, spaceRecordKey, type GoogleChatThreadRecord } from '../google-chat-threads.js';
import type { IntegrationDirectoryPort } from '../integration-requests.js';

const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const ALICE = '42';
const BOB = '77';
const DM = `DM${BOB}`;
const SECRETS = /confidential|Postgres|my own words/;
const option = (label: string) => ({ label, description: '' });
const asked = (text: string) => ({ question: text, header: '', multiSelect: false, options: [option('Postgres'), option('SQLite')] });
const QUESTION: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [asked('Which confidential database?')] };
const TWO: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [asked('Which confidential database?'), asked('Which confidential port?')] };
const PERMISSION: PendingAsk = { kind: 'permission', ref: 'sha256:ab', tool: 'Bash command', details: 'npm run confidential', cut: false };

interface Message {
  readonly space: string;
  readonly thread: string | null;
  readonly viewer: string | null;
  readonly postId: string;
  readonly text: string;
  readonly card: IntegrationChatCard | null;
}

let dir: string;
let store: GoogleChatAskStore;
let asks: GoogleChatAsks;
let watch: GoogleChatAskWatch;
let clock: number;
let ids: number;
/** By subject name; a missing one waits for nothing. */
let waiting: Record<string, PendingAsk[]>;
/** Who connected Google Chat; null when it is not connected any more. */
let owner: string | null;
let answered: Array<{ subject: string; answer: AskAnswer }>;
/** What Google shows now, by space and post id. */
let shown: Map<string, Message>;
/** Every call that reached the Worker. */
let calls: IntegrationChatCall[];
/** Every text or card that everybody in the space could read at some time. */
let publicTexts: string[];
/** The person's direct messages with the app; null when there are none. */
let direct: string | null;
/** Answers a call in place of Google; null lets it pass. */
let refuse: (call: IntegrationChatCall) => Extract<IntegrationChatResult, { ok: false }> | null;
/** Google does the call, but the answer never comes back. */
let loseAnswer: boolean;
let online: boolean;
let tied: TiedWork[];
let showsQuestions: boolean;
let logs: string[];

const no = (error: Extract<IntegrationChatResult, { ok: false }>['error']): Extract<IntegrationChatResult, { ok: false }> => ({ ok: false, error, retryAfterSeconds: error === 'try_later' ? 60 : null });

function google(call: IntegrationChatCall): IntegrationChatResult {
  if (call.op === 'direct') return { ok: true, answer: { op: 'direct', space: direct } };
  if (call.op !== 'post' && call.op !== 'update') throw new Error(`unexpected ${call.op}`);
  const key = `${call.space}/${call.postId}`;
  const card = call.message.kind === 'card' ? call.message.card : null;
  const text = call.message.kind === 'text' ? call.message.text : call.message.card.title;
  const before = shown.get(key);
  if (call.op === 'update') {
    if (before === undefined) return no('unknown_message');
    shown.set(key, { ...before, text, card });
  } else if (before === undefined) {
    // A new message without a thread opens one.
    shown.set(key, { space: call.space, thread: call.thread ?? `new-${shown.size}`, viewer: call.viewer, postId: call.postId, text, card });
  }
  const now = shown.get(key)!;
  if (now.viewer === null && !now.space.startsWith('DM')) publicTexts.push(JSON.stringify(call.message));
  return { ok: true, answer: call.op === 'update' ? { op: 'update' } : { op: 'post', thread: now.thread } };
}

function open(): void {
  const handlers = new Map<string, Set<(frame: never) => void>>();
  const directory: IntegrationDirectoryPort = {
    isOnline: () => online,
    send(frame: MachineToDirectoryFrame) {
      const { requestId, call: raw } = frame as Extract<MachineToDirectoryFrame, { type: 'integration-chat' }>;
      const call = chatCallOf(raw);
      if (call === null) throw new Error(`the Worker refuses the frame: ${JSON.stringify(raw)}`);
      calls.push(call);
      const result = refuse(call) ?? google(call);
      const answer: DirectoryToMachineFrame = loseAnswer
        ? { type: 'error', code: 'upstream_unavailable', message: 'no', requestId }
        : { type: 'integration-chat-result', requestId, ...result };
      queueMicrotask(() => [...(handlers.get(answer.type) ?? [])].forEach((handler) => handler(answer as never)));
      return true;
    },
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set.add(handler as (frame: never) => void));
      return () => set.delete(handler as (frame: never) => void);
    },
  };
  store = new GoogleChatAskStore(() => join(dir, 'asks.json'));
  ({ asks, watch } = createGoogleChatAsks({
    api: createGoogleChatApi({ directory, sleep: async () => undefined, now: () => clock }),
    store,
    installs: { get: async () => (owner === null ? null : ({ installer: { id: owner, name: 'Alice Example' }, allowlist: [] } as never)) },
    sources: {
      read: async ({ name }) => waiting[name] ?? [],
      answer: async ({ name }, _ask, answer) => {
        answered.push({ subject: name, answer });
        waiting[name] = [];
        return { kind: 'delivered' };
      },
      // The real lookup of an answer that was given somewhere else; its reads are not needed for a note.
      given: createChatAskSources('Google Chat', {} as never).given,
    },
    tied: async () => tied,
    showsQuestions: () => showsQuestions,
    now: () => clock,
    newId: () => `ask-${(ids += 1)}`,
    log: (line) => logs.push(line),
  }));
}

const run = (user: string | null = BOB) => ({ issueId: 'PAN-1', runId: 'r1', startedBy: user === null ? null : { user, at: NOW }, lastState: null, postedKeys: [] });
const work = (overrides: Partial<GoogleChatThreadRecord> = {}): GoogleChatThreadRecord => {
  const key = spaceRecordKey(ALICE, 'AAAA', 't1')!;
  return { ...emptyChatRecord({ key, installationId: ALICE, requester: BOB }, NOW), space: 'AAAA', direct: false, threads: ['t1'], askedAt: NOW, issue: run(), ...overrides };
};
const directWork = (): GoogleChatThreadRecord => work({ key: directRecordKey(ALICE, DM, 'm1'), space: DM, direct: true, threads: ['t7'] });
const pass = async (records: GoogleChatThreadRecord[], count = 1): Promise<void> => {
  for (let i = 0; i < count; i += 1) {
    clock += 10_000;
    await watch.pass(records);
  }
};
/** The next passes meet what was asked 4 hours ago. */
const later = async (records: GoogleChatThreadRecord[]): Promise<void> => {
  clock += QUESTION_OVERDUE_MS;
  await pass(records, 2);
};
const messages = (): Message[] => [...shown.values()];
const places = (): string[] => messages().map(({ space, thread, viewer, text }) => `${viewer ?? 'all'}@${space}/${thread}: ${text}`);
const one = async (): Promise<GoogleChatAskRecord> => {
  const all = await store.all();
  expect(all).toHaveLength(1);
  return all[0]!;
};
const click = async (value: string, more: Partial<GoogleChatAskEvent> = {}): Promise<string> => {
  const event = { installationId: ALICE, requester: BOB, eventId: `act:${(ids += 1)}`, space: DM, thread: 't-click', direct: true, ...more };
  const outcome = await asks.click(event, parseCardAnswer(value)!);
  await asks.idle();
  return outcome;
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'google-chat-asks-'));
  [clock, ids, waiting, owner, answered, shown, calls, publicTexts, logs] = [NOW, 0, {}, BOB, [], new Map(), [], [], []];
  [direct, refuse, loseAnswer, online, tied, showsQuestions] = [DM, () => null, false, true, [], false];
  resetGivenAnswers();
  open();
});
afterEach(async () => {
  await asks.idle();
  for (const line of logs) expect(line).toMatch(/^\[google-chat-ask\] ask-\d+ [a-z_]+$/);
  expect(publicTexts.join('\n')).not.toMatch(SECRETS);
  expect(await readFile(join(dir, 'asks.json'), 'utf8').catch(() => '')).not.toMatch(SECRETS);
  await rm(dir, { recursive: true, force: true });
});

describe('where a card goes', () => {
  it('a question goes to the direct messages, and the thread gets one sentence when it is overdue', async () => {
    waiting = { 'agent-pan-1': [QUESTION, PERMISSION] };
    await pass([work()], 3);
    expect(publicTexts).toEqual([]);
    await later([work()]);
    expect(places()).toEqual([
      `all@${DM}/new-0: PAN-1 has a question`,
      `all@${DM}/new-1: PAN-1 asks for permission`,
      `all@AAAA/t1: ${WAITS_FOR_OPERATOR}`,
    ]);
    expect(messages()[0]!.card!.text).toContain('Which confidential database?');
    expect((await store.all()).map(({ state, dm, thread }) => ({ state, dm, thread: thread.thread }))).toEqual([
      { state: 'open', dm: { space: DM, thread: 'new-0', viewer: null }, thread: 't1' },
      { state: 'open', dm: { space: DM, thread: 'new-1', viewer: null }, thread: 't1' },
    ]);
  });

  it('without direct messages the card is private in the thread', async () => {
    direct = null;
    waiting = { 'agent-pan-1': [QUESTION] };
    await pass([work()], 2);
    await later([work()]);
    expect(places()).toEqual([`${BOB}@AAAA/t1: PAN-1 has a question`, `all@AAAA/t1: ${WAITS_FOR_OPERATOR}`]);
    expect((await one()).dm).toEqual({ space: 'AAAA', thread: 't1', viewer: BOB });
  });

  it('a refused direct message becomes a private one, a busy one waits', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    refuse = (call) => (call.op === 'post' && call.space === DM ? no('try_later') : null);
    await pass([work()], 2);
    expect(places()).toEqual([]);
    expect(await one()).toMatchObject({ state: 'sending', dm: null });
    refuse = (call) => (call.op === 'post' && call.space === DM ? no('refused') : null);
    await pass([work()]);
    await later([work()]);
    expect(places()).toEqual([`${BOB}@AAAA/t1: PAN-1 has a question`, `all@AAAA/t1: ${WAITS_FOR_OPERATOR}`]);
  });

  it('work from a direct message gets no line', async () => {
    waiting = { 'agent-pan-1': [PERMISSION] };
    await pass([directWork()], 2);
    await later([directWork()]);
    // A new message, also when the work has a thread, and nobody is looked up.
    expect(places()).toEqual([`all@${DM}/new-0: PAN-1 asks for permission`]);
    expect(calls.map(({ op }) => op)).toEqual(['post']);
  });

  it('a joined agent sends no card', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    await pass([work({ issue: run(null) })], 2);
    expect(calls).toEqual([]);
    expect(await store.all()).toEqual([]);
  });

  it('what the work of somebody else asks goes to the owner (PAN-7881)', async () => {
    owner = ALICE;
    waiting = { 'agent-pan-1': [QUESTION] };
    await pass([work()], 2);
    await later([work()]);
    expect(calls[0]).toMatchObject({ op: 'direct', person: ALICE });
    expect(places()).toEqual([`all@${DM}/new-0: PAN-1 has a question`, 'all@AAAA/t1: ' + WAITS_FOR_OPERATOR]);
  });

  it('a card for the owner is never in the direct message of the person who started the work (PAN-7881)', async () => {
    owner = ALICE;
    waiting = { 'agent-pan-1': [QUESTION] };
    const theirs = work({ key: directRecordKey(ALICE, 'DM77', 'm1'), space: 'DM77', direct: true, threads: ['t7'] });
    await pass([theirs], 2);
    await later([theirs]);
    expect(places()).toEqual([`all@${DM}/new-0: PAN-1 has a question`, 'all@DM77/t7: ' + WAITS_FOR_OPERATOR]);
    direct = null;
    waiting = { 'agent-pan-1': [{ ...QUESTION, ref: 'toolu_9' }] };
    shown.clear();
    await pass([theirs], 2);
    expect(places()).toEqual([]);
    expect((await store.all()).at(-1)).toMatchObject({ state: 'closed', dm: null });
  });

  it('without a connection to Google Chat nobody gets a card', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    owner = null;
    await pass([work()], 2);
    expect(places()).toEqual([]);
    await later([work()]);
    expect(places()).toEqual([`all@AAAA/t1: ${WAITS_FOR_OPERATOR}`]);
    expect(await one()).toMatchObject({ state: 'closed', dm: null });
  });

  it('a person whom no message reaches is mentioned to nobody by name', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    refuse = (call) => (call.op === 'direct' || (call.op === 'post' && call.viewer !== null) ? no('not_allowed') : null);
    await pass([work()], 2);
    expect(places()).toEqual([]);
    await later([work()]);
    expect(places()).toEqual([`all@AAAA/t1: ${WAITS_FOR_OPERATOR}`]);
  });
});

describe('a try that is cut off', () => {
  it('a crash after the post repeats the postId', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    loseAnswer = true;
    await pass([work({ key: directRecordKey(ALICE, DM, 'm1'), space: DM, direct: true })]);
    expect(await one()).toMatchObject({ state: 'sending', dm: null });
    loseAnswer = false;
    open();
    await pass([directWork()], 2);
    const posts = calls.filter((call) => call.op === 'post');
    expect(posts).toHaveLength(2);
    expect(new Set(posts.map(({ postId }) => postId)).size).toBe(1);
    expect(messages()).toHaveLength(1);
    expect(await one()).toMatchObject({ state: 'open', dm: { space: DM, thread: 'new-0' } });
  });

  it('without a connection the pass ends and no try is counted', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    online = false;
    for (let i = 0; i < 25; i += 1) await expect(pass([work()])).rejects.toThrow();
    online = true;
    await pass([work()]);
    expect(await one()).toMatchObject({ state: 'open' });
  });
});

describe('the end of an ask', () => {
  it('answered in Overdeck: the card loses its buttons after two passes', async () => {
    waiting = { 'agent-pan-1': [PERMISSION] };
    await pass([work()]);
    waiting = {};
    await pass([work()]);
    expect(messages()[0]!.card!.buttons).toHaveLength(2);
    await pass([work()]);
    expect(messages()[0]!.card).toEqual({ title: 'PAN-1', text: 'Answered in Overdeck, or no longer needed.\n\nBash command.\n\nnpm run confidential', buttons: [], input: null });
    expect(await one()).toMatchObject({ state: 'closed', edit: null });
  });

  it('a busy update of a closed card is tried again', async () => {
    waiting = { 'agent-pan-1': [PERMISSION] };
    await pass([work()]);
    waiting = {};
    refuse = (call) => (call.op === 'update' ? no('try_later') : null);
    await pass([work()], 2);
    expect(await one()).toMatchObject({ state: 'closed', edit: { outcome: 'elsewhere' } });
    refuse = () => null;
    await pass([work()]);
    expect(messages()[0]!.card!.buttons).toEqual([]);
    expect((await one()).edit).toBeNull();
  });

  it('a refused update on close ends the ask, and on the next question tells askFailed', async () => {
    waiting = { 'agent-pan-1': [PERMISSION] };
    await pass([work()]);
    waiting = {};
    refuse = (call) => (call.op === 'update' ? no('refused') : null);
    await pass([work()], 2);
    expect(await one()).toMatchObject({ state: 'closed', edit: null });
    const before = calls.length;
    await pass([work()], 3);
    expect(calls).toHaveLength(before);

    waiting = { 'agent-pan-1': [TWO] };
    await pass([work()]);
    const { id } = (await store.all()).at(-1)!;
    await click(`ask:${id}:0:1`);
    expect(answered).toEqual([]);
    expect(messages().at(-1)).toMatchObject({ space: DM, thread: 't-click', text: GOOGLE_CHAT_TEXT.askFailed });
  });
});

describe('the closed card', () => {
  const card = (text: string): IntegrationChatCard => ({ title: 'PAN-1', text, buttons: [], input: null });
  const SHOWN = card('Which confidential database?\nYou answered: Postgres');
  const answerFirst = async (ask: PendingAsk = QUESTION): Promise<string> => {
    waiting = { 'agent-pan-1': [ask] };
    await pass([work()], 2);
    const { id } = (await store.all())[0]!;
    await click(`ask:${id}:0:0`);
    return id;
  };

  it('the answer of the chat is in the message', async () => {
    await answerFirst();
    expect(messages()[0]!.card).toEqual(SHOWN);
  });

  it('a set shows every question with its answer', async () => {
    const id = await answerFirst(TWO);
    await click(`ask:${id}:1:1`);
    expect(messages()[0]!.card).toEqual(card('Which confidential database?\nYou answered: Postgres\n\nWhich confidential port?\nYou answered: SQLite'));
  });

  it('a last change that waits shows the same text on the next try', async () => {
    refuse = (call) => (call.op === 'update' ? no('try_later') : null);
    await answerFirst();
    expect((await one()).edit).toMatchObject({ outcome: 'answered' });
    refuse = () => null;
    await pass([work()]);
    expect(messages()[0]!.card).toEqual(SHOWN);
    expect((await one()).edit).toBeNull();
  });

  it('after a restart in between, the fixed line', async () => {
    refuse = (call) => (call.op === 'update' ? no('try_later') : null);
    await answerFirst();
    refuse = () => null;
    open();
    await pass([work()]);
    expect(messages()[0]!.card).toEqual(card('Answered.'));
  });

  // The note store reads the wall clock, so it gets the clock of this test.
  afterEach(() => vi.useRealTimers());

  const answeredElsewhere = async (note: (() => void) | null): Promise<void> => {
    waiting = { 'agent-pan-1': [QUESTION] };
    await pass([work()], 2);
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    note?.();
    waiting = {};
    await pass([work()], 2);
  };

  it('answered in the dashboard: the message names the answer', async () => {
    await answeredElsewhere(() => noteGivenAnswer('agent-pan-1', 'toolu_1', { answers: ['Postgres'] }));
    expect(messages()[0]!.card).toEqual(card('Which confidential database?\nAnswered in Overdeck: Postgres'));
  });

  it('without a note it keeps the question and claims no answer', async () => {
    await answeredElsewhere(null);
    expect(messages()[0]!.card).toEqual(card('Answered in Overdeck, or no longer needed.\n\nWhich confidential database?'));
  });

  it('a change of owner shows no question', async () => {
    waiting = { 'agent-pan-1': [QUESTION] };
    await pass([work()], 2);
    owner = ALICE;
    await pass([work()]);
    expect(messages()[0]!.card).toEqual(card('Answered in Overdeck, or no longer needed.'));
  });
});

describe('what others can see', () => {
  it('no public post, record file or log line holds the question, the command or the answer', async () => {
    direct = null;
    waiting = { 'agent-pan-1': [QUESTION, PERMISSION] };
    await pass([work()], 2);
    await later([work()]);
    const [question, permission] = await store.all();
    const inSpace = { space: 'AAAA', thread: 't1', direct: false };
    await click(`ask:${question!.id}:0:send\n`, inSpace);
    await click(`perm:${permission!.id}:allow`, { ...inSpace, requester: ALICE });
    await click(`ask:${question!.id}:0:send\nmy own words`, inSpace);
    waiting = { 'agent-pan-1': [PERMISSION] };
    await click(`perm:${permission!.id}:allow`, inSpace);
    expect(answered.map(({ answer }) => answer)).toEqual([{ answers: ['my own words'] }, { behavior: 'allow', confirmedSince: null }]);
    expect((await store.all()).map(({ state }) => state)).toEqual(['closed', 'closed']);

    // The starter saw both on private cards, and everybody else one line.
    expect(JSON.stringify(calls)).toMatch(SECRETS);
    expect(publicTexts).toEqual([JSON.stringify({ kind: 'text', text: WAITS_FOR_OPERATOR })]);
    expect(messages().filter(({ viewer }) => viewer === null)).toHaveLength(1);
    expect(messages().filter(({ card }) => card !== null).map(({ card }) => card!.buttons)).toEqual([[], []]);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toMatch(SECRETS);
    const file = await readFile(join(dir, 'asks.json'), 'utf8');
    expect(file).toContain('toolu_1');
    expect(file).not.toMatch(SECRETS);
  });
});

describe('a question that was asked without stopping (PAN-8481)', () => {
  const LATER: PendingAsk = { ...QUESTION, ref: 'agent-question:q-1' };
  const connected: TiedWork = { conversation: 'otter', installationId: ALICE, place: 'AAAA', tieId: 'tie-1', messageId: 'm-1', thread: 't1' };

  it('of a connected conversation goes to the direct messages of the owner, and the space gets nothing', async () => {
    tied = [connected];
    waiting = { otter: [LATER] };
    await pass([], 3);
    expect(places()).toEqual([`all@${DM}/new-0: Your conversation has a question`]);
    expect(messages()[0]!.card!.text).toContain('Which confidential database?');
    expect(publicTexts).toEqual([]);
    expect((await one()).thread).toEqual({ key: 'tie-message|m-1', space: 'AAAA', thread: 't1', direct: false });
    const { id } = await one();
    expect(await click(`ask:${id}:0:1`, { requester: ALICE })).toBe('ask_not_yours');
    expect(answered).toEqual([]);
    expect(await click(`ask:${id}:0:1`)).toBe('ask_taken');
    expect(answered).toEqual([{ subject: 'otter', answer: { answers: ['SQLite'] } }]);
    expect((await one()).state).toBe('closed');
  });

  it('without direct messages its card is for the owner alone', async () => {
    direct = null;
    tied = [connected];
    waiting = { otter: [LATER] };
    await pass([], 2);
    expect(places()).toEqual([`${BOB}@AAAA/t1: Your conversation has a question`]);
    expect(publicTexts).toEqual([]);
  });

  it('of an owner who is alone with the app stands in that direct message, with its options', async () => {
    waiting = { otter: [LATER] };
    await pass([{ ...directWork(), issue: null, conversation: { name: 'otter', startedBy: BOB, turn: null } }], 2);
    expect(places()).toEqual([`all@${DM}/new-0: Your conversation has a question`]);
    expect(JSON.stringify(messages()[0]!.card)).toMatch(/Postgres.*SQLite/);
  });

  it('that was answered in Overdeck shows as closed', async () => {
    tied = [connected];
    waiting = { otter: [LATER] };
    await pass([]);
    waiting = {};
    await pass([], 2);
    expect((await one()).state).toBe('closed');
    expect(messages()[0]!.card).toMatchObject({ buttons: [] });
  });
});

describe('with the setting on (PAN-8481)', () => {
  it('a question stands in the space once, for the owner to answer, and a command never', async () => {
    showsQuestions = true;
    waiting = { 'agent-pan-1': [{ ...QUESTION, questions: [{ ...asked('Which color, <users/all>?'), options: [option('Blue'), option('Green')] }] }, PERMISSION] };
    await pass([work()], 3);
    const text = 'Which color, <\u200busers/all>?\n\n- Blue\n- Green\n\nOnly Alice Example can answer this.';
    expect(publicTexts).toEqual([JSON.stringify({ kind: 'text', text })]);
  });
});
