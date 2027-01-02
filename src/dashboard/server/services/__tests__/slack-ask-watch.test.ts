/**
 * PAN-6602 WI-4: one pass finds what Slack-started work waits for, sends it to the owner, whoever started
 * it (PAN-7881), and closes what was answered elsewhere. The stores and `SlackAsks` are real; Slack, the allowlist
 * and the subjects are fakes. The clock moves by hand.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { noteGivenAnswer, resetGivenAnswers } from '../../../../lib/given-answers.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';
import { CHAT_ASK_SETTLE_MS } from '../chat-thread-relay.js';
import { createSlackAskSources } from '../slack-ask-sources.js';
import type { PendingAsk } from '../slack-ask-sources.js';
import type { TiedWork } from '../chat-ties.js';
import { SlackAskStore, type SlackAskRecord } from '../slack-ask-store.js';
import { SlackAskWatch, SlackNotReached, SLACK_ASK_MAX_ATTEMPTS } from '../slack-ask-watch.js';
import { SlackAsks } from '../slack-asks.js';
import { QUESTION_OVERDUE_MS, WAITS_FOR_OPERATOR } from '../question-places.js';
import { closedAskMessage } from '../slack-request.js';
import { slackRecordKey, type SlackThreadRecord } from '../slack-threads.js';
import { SLACK_HOST, SlackApiError, type SlackDirectMessage } from '../slack-web-api.js';

const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);
const ALICE = 'U0ALICE';
const BOB = 'U0BOB';
const TURN = { sentAt: NOW, baselineMessageId: null, attempts: 0 };
const OPTIONS = [{ label: 'Postgres', description: '' }];
const QUESTION: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [{ question: 'Which confidential database?', header: '', multiSelect: false, options: OPTIONS }] };
const PROMPT: PendingAsk = { kind: 'permission', ref: 'sha256:ab', tool: 'Bash command', details: 'npm run confidential', cut: false };
/** Asked without stopping. */
const LATER: PendingAsk = { ...QUESTION, ref: 'agent-question:q-1' };
const CHANNEL: PendingAsk = { ...PROMPT, ref: 'perm-1' };
const REFUSED = new SlackApiError('refused', 'Slack refused the request');
const BUSY = new SlackApiError('rate_limited', 'Slack asked to slow down');
const OFFLINE = new SlackApiError('unavailable', 'Slack could not be reached', { cause: new NetworkPausedError(SLACK_HOST, 'offline', 0) });

let dir: string;
let path: string;
let store: SlackAskStore;
let asks: SlackAsks;
let watch: SlackAskWatch;
let clock: number;
/** Who connected Slack; null when it is not connected any more. */
let owner: string | null | Error;
/** By subject name; a missing one waits for nothing. */
let waiting: Record<string, PendingAsk[] | Error>;
let directs: Array<{ user: string; message: SlackDirectMessage }>;
let lines: Array<{ channel: string; threadTs: string; text: string }>;
let edits: SlackDirectMessage[];
let failure: { direct: Error | null; line: Error | null; edit: Error | null };
let calls: number;
let logs: string[];
let reads: string[];
let duringRead: () => Promise<void>;
let tied: TiedWork[] | Error;
/** The setting. */
let showsQuestions: boolean | Error;

const thread = (overrides: Partial<SlackThreadRecord>, channel = 'C1', threadTs = '1700000000.000100'): SlackThreadRecord => ({
  key: slackRecordKey('T1', channel, threadTs)!, installationId: 'T1', channel, threadTs, requestedBy: ALICE, projectKey: 'myn',
  starting: null, choice: null, issue: null, conversation: null, createdAt: NOW, updatedAt: NOW, ...overrides,
});
const run = (user: string | null = ALICE, at = NOW) => ({ issueId: 'PAN-1', runId: 'r1', startedBy: user === null ? null : { user, at }, lastState: null, postedKeys: [] });
const chat = (startedBy: string | null = ALICE) => ({ name: 'otter', startedBy, turn: TURN });
const pass = async (records: SlackThreadRecord[], count = 1): Promise<void> => {
  for (let i = 0; i < count; i += 1) {
    clock += 10_000;
    await watch.pass(records);
  }
};
/** Passes on both sides of the moment when what was asked first is overdue. */
const overdue = async (records: SlackThreadRecord[]): Promise<void> => {
  clock = NOW + QUESTION_OVERDUE_MS - 10_000;
  await pass(records);
  expect(lines).toEqual([]);
  clock += 10_000;
  await pass(records, 2);
};
const all = (): Promise<SlackAskRecord[]> => store.all();
const states = async (): Promise<string[]> => (await all()).map((ask) => ask.state);

function open(): void {
  store = new SlackAskStore(() => path);
  const installs = {
    get: async () => {
      if (owner instanceof Error) throw owner;
      return owner === null ? null : ({ installer: { id: owner, name: 'Alice' }, allowlist: [{ id: BOB, name: 'Bob' }] } as never);
    },
  };
  const api = {
    openDirect: async (_team: string, user: string) => `D-${user}`,
    postDirect: async (_team: string, channel: string, message: SlackDirectMessage) => {
      calls += 1;
      if (failure.direct) throw failure.direct;
      directs.push({ user: channel.slice(2), message });
      return `17000001${10 + directs.length}.000100`;
    },
    updateDirect: async (_team: string, _at: unknown, message: SlackDirectMessage) => {
      calls += 1;
      if (failure.edit) throw failure.edit;
      edits.push(message);
    },
    post: async (_team: string, message: { channel: string; threadTs: string } & ({ text: string } | { markdown: string })) => {
      calls += 1;
      if (failure.line) throw failure.line;
      lines.push({ channel: message.channel, threadTs: message.threadTs, text: 'text' in message ? message.text : message.markdown });
    },
    postEphemeral: async () => undefined,
  };
  const sources = {
    read: async ({ name }: { name: string }) => {
      reads.push(name);
      const found = waiting[name] ?? [];
      await duringRead();
      if (found instanceof Error) throw found;
      return found;
    },
    answer: async () => ({ kind: 'delivered' as const }),
    // The real lookup of an answer that was given somewhere else; its reads are not needed for a note.
    given: createSlackAskSources({} as never).given,
  };
  const log = (line: string): void => void logs.push(line);
  asks = new SlackAsks({ store, api, installs, sources, now: () => clock, log });
  watch = new SlackAskWatch({ store, asks, api, installs, sources, now: () => clock, newId: () => `ask-${(ids += 1)}`, log, showsQuestions: () => { if (showsQuestions instanceof Error) throw showsQuestions; return showsQuestions; }, tied: async () => { if (tied instanceof Error) throw tied; return tied; } });
}
let ids = 0;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slack-ask-watch-'));
  path = join(dir, 'slack-asks.json');
  [directs, lines, edits, logs, reads, waiting] = [[], [], [], [], [], {}];
  owner = ALICE;
  failure = { direct: null, line: null, edit: null };
  [clock, calls, ids] = [NOW, 0, 0];
  duringRead = async () => undefined;
  tied = [];
  showsQuestions = false;
  resetGivenAnswers();
  open();
});
afterEach(async () => {
  await asks.idle();
  for (const line of logs) expect(line).toMatch(/^\[slack-ask\] ask-\d+ [a-z_]+$/);
  expect(await readFile(path, 'utf8').catch(() => '')).not.toMatch(/confidential|Postgres/);
  await rm(dir, { recursive: true, force: true });
});

describe('what is sent', () => {
  it.each([
    ['a question of an agent', 'agent-pan-1', QUESTION, { issue: run() }, 'PAN-1 has a question.'],
    ['a permission of a planner', 'planning-pan-1', PROMPT, { issue: run() }, 'PAN-1 asks for permission'],
    ['a question of a conversation', 'otter', QUESTION, { conversation: chat() }, 'Your conversation has a question.'],
    ['a permission of a conversation', 'otter', PROMPT, { conversation: chat() }, 'Your conversation asks for permission'],
  ])('%s becomes one DM, and its thread hears one sentence when it is overdue', async (_label, name, ask, record, headline) => {
    waiting[name] = [ask];
    await pass([thread(record)], 3);
    await overdue([thread(record)]);
    expect(directs.map(({ user }) => user)).toEqual([ALICE]);
    expect(directs[0]!.message.headline).toContain(headline);
    expect(directs[0]!.message.buttons.length).toBeGreaterThan(0);
    expect(lines).toEqual([{ channel: 'C1', threadTs: '1700000000.000100', text: WAITS_FOR_OPERATOR }]);
    expect(await states()).toEqual(['open']);
  });

  it('the thread hears of one ask of a subject, and of another subject too', async () => {
    waiting['agent-pan-1'] = [QUESTION, CHANNEL];
    const record = thread({ issue: run(), conversation: chat() });
    await pass([record]);
    waiting['agent-pan-1'] = [{ ...QUESTION, ref: 'toolu_2' }];
    waiting['otter'] = [QUESTION];
    await pass([record], 3);
    expect(directs).toHaveLength(4);
    await overdue([record]);
    expect(lines).toHaveLength(2);
  });

  it('a joined agent gets no DM', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    waiting['otter'] = [QUESTION];
    await pass([thread({ issue: run(null), conversation: chat(null) })], 2);
    expect([directs, lines, await all()]).toEqual([[], [], []]);
  });

  it('a DM task gets no thread line', async () => {
    waiting['otter'] = [QUESTION];
    const records = [thread({ conversation: chat() }, 'D7')];
    await pass(records, 2);
    showsQuestions = true;
    clock += QUESTION_OVERDUE_MS;
    await pass(records, 2);
    expect(directs).toHaveLength(1);
    expect(lines).toEqual([]);
  });

  it('the thread of the newest of two starts of one agent gets the line', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    const records = [thread({ issue: run(ALICE, NOW + 5) }), thread({ issue: run(ALICE, NOW) }, 'C2')];
    await pass(records, 2);
    await overdue(records);
    expect(directs).toHaveLength(1);
    expect(lines.map(({ channel }) => channel)).toEqual(['C1']);
  });

  it('what the work of somebody else asks goes to the owner, and their thread or direct message says so (PAN-7881)', async () => {
    waiting = { 'agent-pan-1': [QUESTION, CHANNEL], otter: [PROMPT] };
    const records = [thread({ issue: run(BOB) }), thread({ conversation: chat(BOB) }, 'D7')];
    await pass(records, 3);
    expect(directs.map(({ user }) => user)).toEqual([ALICE, ALICE, ALICE]);
    await overdue(records);
    expect(lines.map(({ channel, text }) => [channel, text])).toEqual([['C1', WAITS_FOR_OPERATOR], ['D7', WAITS_FOR_OPERATOR]]);
  });

  it('a change of owner shows no question: the ask is closed there, and the owner gets it (PAN-7881)', async () => {
    owner = BOB;
    waiting['agent-pan-1'] = [QUESTION];
    const records = [thread({ issue: run(BOB) })];
    await pass(records);
    expect(directs.map(({ user }) => user)).toEqual([BOB]);
    owner = ALICE;
    await pass(records, 3);
    expect(edits).toEqual([closedAskMessage('PAN-1', 'elsewhere')]);
    expect(directs.map(({ user }) => user)).toEqual([BOB, ALICE]);
    expect((await all()).map(({ person, state }) => [person, state])).toEqual([[BOB, 'closed'], [ALICE, 'open']]);
    clock += QUESTION_OVERDUE_MS;
    await pass(records, 2);
    expect(lines).toHaveLength(1);
  });

  it('a person can answer the DM that was sent', async () => {
    waiting['otter'] = [QUESTION];
    await pass([thread({ conversation: chat() })]);
    const [ask] = await all();
    expect(await asks.reply({ installationId: 'T1', channel: ask!.dm!.channel, threadTs: ask!.dm!.ts, requester: ALICE, text: 'Postgres' })).toBe('ask_taken');
    await asks.idle();
    expect(await states()).toEqual(['closed']);
    // The transcript still shows the question for a moment.
    await pass([thread({ conversation: chat() })], 3);
    expect(directs).toHaveLength(1);
  });
});

describe('what cannot be sent', () => {
  it('with Slack disconnected nobody gets a text, and the thread one line, also for several asks', async () => {
    owner = null;
    waiting['agent-pan-1'] = [QUESTION, CHANNEL, PROMPT];
    await pass([thread({ issue: run() })], 4);
    await overdue([thread({ issue: run() })]);
    expect(directs).toEqual([]);
    expect(lines.map(({ text }) => text)).toEqual([WAITS_FOR_OPERATOR]);
    expect(await states()).toEqual(['closed', 'closed', 'closed']);
  });

  it('a DM that Slack refuses closes the ask, and the same prompt is not tried again until it was gone', async () => {
    failure.direct = REFUSED;
    waiting['agent-pan-1'] = [PROMPT];
    await pass([thread({ issue: run() })], 3);
    expect(calls).toBe(1);
    await overdue([thread({ issue: run() })]);
    expect(calls).toBe(2);
    expect(lines.map(({ text }) => text)).toEqual([WAITS_FOR_OPERATOR]);
    failure.direct = null;
    waiting['agent-pan-1'] = [];
    await pass([thread({ issue: run() })]);
    waiting['agent-pan-1'] = [PROMPT];
    await pass([thread({ issue: run() })]);
    expect(directs).toHaveLength(1);
  });

  it('waits when nobody can tell who the owner is or Slack is busy, and is not given up when Slack is not reached', async () => {
    waiting['otter'] = [QUESTION];
    const records = [thread({ conversation: chat() })];
    owner = new Error('offline');
    await pass(records, 2);
    owner = ALICE;
    failure.direct = BUSY;
    await pass(records, 2);
    failure.direct = OFFLINE;
    for (let i = 0; i < SLACK_ASK_MAX_ATTEMPTS + 5; i += 1) await expect(watch.pass(records)).rejects.toThrow(SlackNotReached);
    expect(await states()).toEqual(['sending']);
    failure.direct = null;
    await pass(records);
    expect(directs).toHaveLength(1);
  });

  it('is unreachable after 20 transient failures', async () => {
    waiting['otter'] = [QUESTION];
    failure.direct = BUSY;
    await pass([thread({ conversation: chat() })], SLACK_ASK_MAX_ATTEMPTS + 5);
    expect(calls).toBe(SLACK_ASK_MAX_ATTEMPTS);
    await overdue([thread({ conversation: chat() })]);
    expect(lines.map(({ text }) => text)).toEqual([WAITS_FOR_OPERATOR]);
  });

  it('a thread line waits for Slack, and is given up after a refusal', async () => {
    waiting['otter'] = [QUESTION];
    failure.line = BUSY;
    await pass([thread({ conversation: chat() })]);
    clock += QUESTION_OVERDUE_MS;
    await pass([thread({ conversation: chat() })], 2);
    expect((await all())[0]!.line).toBe('asked');
    failure.line = REFUSED;
    await pass([thread({ conversation: chat() })], 3);
    expect(calls).toBe(4);
    expect((await all())[0]!.line).toBeNull();
  });
});

describe('what was answered elsewhere', () => {
  // The note store reads the wall clock, so it gets the clock of this test.
  afterEach(() => vi.useRealTimers());

  const answeredElsewhere = async (note: (() => void) | null): Promise<void> => {
    waiting['agent-pan-1'] = [QUESTION];
    const records = [thread({ issue: run() })];
    await pass(records);
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    note?.();
    waiting['agent-pan-1'] = [];
    await pass(records, 2);
  };

  it('answered in the dashboard: the message names the answer', async () => {
    await answeredElsewhere(() => noteGivenAnswer('agent-pan-1', 'toolu_1', { answers: ['Postgres'] }));
    expect(edits).toEqual([{ headline: 'PAN-1: answered.', details: 'Which confidential database?\nAnswered in Overdeck: Postgres', buttons: [] }]);
  });

  it('without a note it keeps the question and claims no answer', async () => {
    // A note from before the ask was made is not its answer.
    await answeredElsewhere(() => noteGivenAnswer('agent-pan-1', 'toolu_1', { answers: ['Postgres'] }, NOW - 1));
    expect(edits).toEqual([{ headline: 'PAN-1: closed.', details: 'Answered in Overdeck, or no longer needed.\n\nWhich confidential database?', buttons: [] }]);
  });

  it('answered elsewhere after two passes: the DM loses its buttons', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    const records = [thread({ issue: run() })];
    await pass(records);
    waiting['agent-pan-1'] = [];
    await pass(records);
    expect(await states()).toEqual(['open']);
    // Also when the thread has no live work any more.
    await pass([]);
    expect(await states()).toEqual(['closed']);
    expect(edits).toEqual([closedAskMessage('PAN-1', 'elsewhere', { pending: QUESTION, given: null })]);
  });

  it('denied in the dashboard: the message says so, with the command', async () => {
    const prompt: PendingAsk = { ...PROMPT, signature: 'the prompt on the screen' };
    waiting['agent-pan-1'] = [prompt];
    const records = [thread({ issue: run() })];
    await pass(records);
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    noteGivenAnswer('agent-pan-1', 'the prompt on the screen', { behavior: 'deny' });
    waiting['agent-pan-1'] = [];
    await pass(records, 2);
    expect(edits).toEqual([{ headline: 'PAN-1: denied.', details: 'Denied in Overdeck.\n\nBash command.\n\nnpm run confidential', buttons: [] }]);
  });

  it('a failed read closes nothing, and the two misses must be in a row', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    const records = [thread({ issue: run() })];
    await pass(records);
    waiting['agent-pan-1'] = new Error('unreadable');
    await pass(records, 5);
    waiting['agent-pan-1'] = [];
    await pass(records);
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records);
    waiting['agent-pan-1'] = [];
    await pass(records);
    expect(await states()).toEqual(['open']);
    expect(edits).toEqual([]);
  });

  it('the same command twice gives two asks', async () => {
    waiting['agent-pan-1'] = [PROMPT];
    const records = [thread({ issue: run() })];
    await pass(records);
    await asks.close('ask-1', 'open', 'allowed');
    await pass(records, 2);
    expect(directs).toHaveLength(2);
    expect(await states()).toEqual(['closed', 'open']);
  });

  it('a prompt that is answered during the read is not sent again', async () => {
    waiting['agent-pan-1'] = [PROMPT];
    const records = [thread({ issue: run() })];
    await pass(records);
    duringRead = async () => {
      duringRead = async () => undefined;
      waiting['agent-pan-1'] = [];
      await asks.close('ask-1', 'open', 'allowed');
    };
    await pass(records, 3);
    expect(directs).toHaveLength(1);
  });

  it('makes the last change of a message later when Slack was not reached, 20 times at most', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    await pass([thread({ issue: run() })]);
    failure.edit = BUSY;
    await asks.close('ask-1', 'open', 'answered');
    waiting['agent-pan-1'] = [];
    await pass([], 2);
    expect((await all())[0]!.edit).toEqual({ outcome: 'answered', attempts: 2 });
    failure.edit = null;
    await pass([]);
    expect(edits).toEqual([closedAskMessage('PAN-1', 'answered', { pending: QUESTION, given: null })]);
    expect((await all())[0]!.edit).toBeNull();

    await store.update('ask-1', (ask) => ({ ...ask!, edit: { outcome: 'answered', attempts: SLACK_ASK_MAX_ATTEMPTS - 1 } }), clock);
    failure.edit = BUSY;
    await pass([]);
    expect((await all())[0]!.edit).toBeNull();
  });
});

describe('after a restart', () => {
  const stored = (state: 'sending' | 'answering'): Promise<SlackAskRecord | null> =>
    store.update('ask-9', () => ({
      id: 'ask-9', installationId: 'T1', person: ALICE, thread: { key: slackRecordKey('T1', 'C1', '1700000000.000100')!, channel: 'C1', threadTs: '1700000000.000100' },
      subject: { kind: 'conversation', name: 'otter', issueId: null }, kind: 'question', ref: 'toolu_1', state, dm: state === 'sending' ? null : { channel: 'D1', ts: '1.1' },
      confirmSince: null, line: null, edit: null, createdAt: NOW, closedAt: null,
    }), NOW);

  it('resends after a crash in `sending`', async () => {
    await stored('sending');
    open();
    waiting['otter'] = [QUESTION];
    await pass([thread({ conversation: chat() })], 2);
    expect(directs).toHaveLength(1);
    expect(await states()).toEqual(['open']);
  });

  it('opens an ask again that was being answered, but not one this process works on', async () => {
    await stored('answering');
    open();
    waiting['otter'] = [QUESTION];
    await pass([]);
    expect(await states()).toEqual(['open']);
    await stored('answering');
    asks.isWorking = () => true;
    await pass([], 3);
    expect(await states()).toEqual(['answering']);
    expect(edits).toEqual([]);
  });
});

describe('what the relay asks', () => {
  it('knows whether a conversation waits, and when its last ask closed', async () => {
    expect(await watch.waitOf('otter')).toBe('clear');
    expect(await watch.lastClosedAt('otter')).toBeNull();
    waiting['otter'] = [QUESTION];
    expect(await watch.waitOf('otter')).toBe('pending');
    await pass([thread({ conversation: chat() })]);
    waiting['otter'] = [];
    expect(await watch.waitOf('otter')).toBe('open');
    waiting['otter'] = new Error('unreadable');
    expect(await watch.waitOf('otter')).toBe('open');
    await asks.close('ask-1', 'open', 'answered');
    expect(await watch.waitOf('otter')).toBe('unread');
    expect(await watch.lastClosedAt('otter')).toBe(clock);
  });

  it('a question that holds no turn is `asked`, until its answer can be in the transcript (PAN-8481)', async () => {
    waiting['otter'] = [LATER];
    expect(await watch.waitOf('otter')).toBe('asked');
    await pass([thread({ conversation: chat() })]);
    waiting['otter'] = [LATER, QUESTION];
    expect(await watch.waitOf('otter')).toBe('pending');
    waiting['otter'] = [];
    expect(await watch.waitOf('otter')).toBe('asked');
    await asks.close('ask-1', 'open', 'answered');
    expect(await watch.waitOf('otter')).toBe('asked');
    expect(await watch.lastClosedAt('otter')).toBeNull();
    clock += CHAT_ASK_SETTLE_MS;
    expect(await watch.waitOf('otter')).toBe('clear');
  });
});

describe('a conversation that a channel is connected to (PAN-8481)', () => {
  const work = (more: Partial<TiedWork> = {}): TiedWork => ({ conversation: 'otter', installationId: 'T1', place: 'C9', tieId: 'tie-1', messageId: null, thread: null, ...more });
  const MESSAGE = { messageId: 'm-1', thread: '1700000000.000900' };

  it.each([['without stopping', LATER], ['and waits', QUESTION]])('its question, asked %s, reaches the owner with its options, and the channel gets nothing', async (_label, ask) => {
    tied = [work(MESSAGE)];
    waiting['otter'] = [ask];
    await pass([], 3);
    expect(directs.map(({ user }) => user)).toEqual([ALICE]);
    expect(directs[0]!.message.headline).toContain('Your conversation has a question.');
    expect(directs[0]!.message.buttons.map(({ label }) => label)).toEqual(['Postgres']);
    expect(lines).toEqual([]);
    expect((await all()).map(({ thread: at, startedByOther }) => [at, startedByOther])).toEqual([[{ key: 'tie-message|m-1', channel: 'C9', threadTs: '1700000000.000900' }, undefined]]);
  });

  it('asks also while it works on no message, and survives a restart', async () => {
    tied = [work()];
    waiting['otter'] = [LATER];
    await pass([]);
    open();
    await pass([], 2);
    expect(directs).toHaveLength(1);
    expect((await all())[0]!.thread).toEqual({ key: 'tie|tie-1', channel: 'C9', threadTs: null });
  });

  it('asks for a permission only while it works on a message of the channel', async () => {
    tied = [work()];
    waiting['otter'] = [PROMPT];
    await pass([], 2);
    expect(directs).toEqual([]);
    tied = [work(MESSAGE)];
    await pass([], 2);
    expect(directs).toHaveLength(1);
    expect(lines).toEqual([]);
  });

  it('a thread with the same conversation stands before the channel, and of two channels the one that it works for', async () => {
    tied = [work(), work({ ...MESSAGE, tieId: 'tie-2', place: 'C8' })];
    waiting['otter'] = [LATER];
    await pass([thread({ conversation: chat() })]);
    waiting['otter'] = [{ ...LATER, ref: 'agent-question:q-2' }];
    await pass([]);
    expect((await all()).map(({ thread: at }) => at.channel)).toEqual(['C1', 'C8']);
  });

  it('only the owner can answer it, in the direct message', async () => {
    tied = [work(MESSAGE)];
    waiting['otter'] = [LATER];
    await pass([]);
    const [ask] = await all();
    const at = { installationId: 'T1', channel: ask!.dm!.channel, threadTs: ask!.dm!.ts, text: 'Postgres' };
    expect(await asks.reply({ ...at, requester: BOB })).toBe('ask_not_yours');
    expect(await asks.reply({ ...at, requester: ALICE })).toBe('ask_taken');
    await asks.idle();
    expect(await states()).toEqual(['closed']);
  });

  it('asks nobody when Slack is not connected, and ties that cannot be read hold up no thread', async () => {
    tied = [work(MESSAGE)];
    waiting['otter'] = [LATER];
    owner = null;
    await pass([], 2);
    expect([await all(), lines]).toEqual([[], []]);
    owner = ALICE;
    tied = new Error('unreadable');
    await pass([thread({ conversation: chat() })]);
    expect(directs).toHaveLength(1);
  });
});

describe('what others read in the thread (PAN-8481)', () => {
  const records = [thread({ issue: run() })];

  it('nothing when the question was answered before it was overdue', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records, 2);
    clock = NOW + QUESTION_OVERDUE_MS - 60_000;
    waiting['agent-pan-1'] = [];
    await pass(records, 2);
    clock += QUESTION_OVERDUE_MS;
    await pass(records, 3);
    expect(lines).toEqual([]);
    expect((await all())[0]).toMatchObject({ state: 'closed', line: null });
  });

  it('nothing of a question that could not be sent and was answered in Overdeck', async () => {
    owner = null;
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records, 2);
    waiting['agent-pan-1'] = [];
    await pass([]);
    clock += QUESTION_OVERDUE_MS;
    await pass(records, 2);
    expect(lines).toEqual([]);
  });

  it('exactly one sentence, without the question or the command, also after a restart', async () => {
    waiting['agent-pan-1'] = [QUESTION, PROMPT];
    await pass(records);
    open();
    clock = NOW + QUESTION_OVERDUE_MS + 60_000;
    await pass(records);
    open();
    await pass(records, 3);
    expect(lines).toEqual([{ channel: 'C1', threadTs: '1700000000.000100', text: WAITS_FOR_OPERATOR }]);
  });

  it('the sentence waits while nobody can read whether the question is still open', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records);
    clock += QUESTION_OVERDUE_MS;
    waiting['agent-pan-1'] = new Error('unreadable');
    await pass(records, 2);
    expect(lines).toEqual([]);
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records);
    expect(lines).toHaveLength(1);
  });

  it('a later question of the same work is not announced again, and one after a quick answer is', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records);
    waiting['agent-pan-1'] = [{ ...QUESTION, ref: 'toolu_2' }];
    await pass(records, 2);
    clock += QUESTION_OVERDUE_MS;
    await pass(records);
    expect(lines).toHaveLength(1);
    waiting['agent-pan-1'] = [{ ...QUESTION, ref: 'toolu_3' }];
    await pass(records);
    clock += QUESTION_OVERDUE_MS;
    await pass(records);
    expect(lines).toHaveLength(1);
  });

  it('a line that waits since before the update keeps to the 4 hours', async () => {
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records);
    await store.update('ask-1', (ask) => ({ ...ask!, line: 'asked' }), clock);
    open();
    await overdue(records);
    expect(lines).toHaveLength(1);
  });

  it('the thread of a connected channel gets the sentence for a message, and none without one', async () => {
    tied = [{ conversation: 'otter', installationId: 'T1', place: 'C9', tieId: 'tie-1', messageId: 'm-1', thread: '1700000000.000900' }, { conversation: 'badger', installationId: 'T1', place: 'C8', tieId: 'tie-2', messageId: null, thread: null }];
    waiting = { otter: [QUESTION], badger: [QUESTION] };
    await pass([]);
    await overdue([]);
    expect(directs).toHaveLength(2);
    expect(lines).toEqual([{ channel: 'C9', threadTs: '1700000000.000900', text: WAITS_FOR_OPERATOR }]);
  });

  it('with the setting, each question stands there once with its options, and never a command', async () => {
    showsQuestions = true;
    waiting['agent-pan-1'] = [{ ...QUESTION, questions: [{ question: 'Which confidential database, <!channel>?', header: '', multiSelect: false, options: [...OPTIONS, { label: 'SQLite', description: 'One file' }] }] }, PROMPT];
    await pass(records, 3);
    expect(lines.map(({ text }) => text)).toEqual(['Which confidential database, <\u200b!channel>?\n\n- Postgres\n- SQLite: One file\n\nOnly Alice can answer this.']);
    clock += QUESTION_OVERDUE_MS;
    await pass(records, 2);
    // The permission request is overdue, and its thread hears only that.
    expect(lines.slice(1).map(({ text }) => text)).toEqual([WAITS_FOR_OPERATOR]);
    waiting['agent-pan-1'] = [{ ...QUESTION, ref: 'toolu_2' }];
    await pass(records, 2);
    expect(lines).toHaveLength(3);
    expect(lines[2]!.text).toContain('Only Alice can answer this.');
  });

  it('a setting that cannot be read shows nothing', async () => {
    showsQuestions = new Error('config.yaml');
    waiting['agent-pan-1'] = [QUESTION];
    await pass(records, 2);
    expect(lines).toEqual([]);
  });
});
