/**
 * PAN-6602 WI-3: a click or a typed reply reaches the door of its ask only after every check of FR-4.
 * The store is real; Slack, the allowlist and the doors are fakes.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AskAnswer, AskResult, PendingAsk } from '../slack-ask-sources.js';
import { SlackAskStore, type SlackAskRecord } from '../slack-ask-store.js';
import { SlackAsks, type SlackAskEvent } from '../slack-asks.js';
import { closedAskMessage, parseAskValue, SLACK_TEXT } from '../slack-request.js';
import { SlackApiError, type SlackDirectMessage } from '../slack-web-api.js';

const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);
const SINCE = '2026-12-27T09:00:00.000Z';
const ALICE = 'U0ALICE';
const BOB = 'U0BOB';
const DM = { channel: 'D1', ts: '1700000001.000100' };
const COMMAND = 'npm run the-confidential-command';

const option = (label: string) => ({ label, description: '' });
const question = (text: string, labels: string[]) => ({ question: text, header: '', multiSelect: false, options: labels.map(option) });
const PERMISSION: PendingAsk = { kind: 'permission', ref: 'sha256:ab', tool: 'Bash command', details: COMMAND, cut: false };
const ONE: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [question('Which database?', ['Postgres', 'SQLite'])] };
const THREE: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [question('First?', ['a', 'b']), question('Second?', ['c', 'd']), question('Third?', ['e', 'f'])] };

let dir: string;
let path: string;
let store: SlackAskStore;
let asks: SlackAsks;
let pending: PendingAsk[] | Error;
let result: AskResult | ((answer: AskAnswer) => AskResult);
let answered: Array<{ subject: string; ref: string; answer: AskAnswer }>;
let allowlist: string[] | Error | null;
let updates: SlackDirectMessage[];
let updateFailure: Error | null;
let told: Array<{ text: string; threadTs: string }>;
let whispers: Array<{ user: string; text: string }>;
let logs: string[];
let gate: Promise<void> | null;

const record = (ask: PendingAsk, overrides: Partial<SlackAskRecord> = {}): SlackAskRecord => ({
  id: 'ask-1', installationId: 'T1', person: ALICE, thread: { key: 'T1|C1-1700000000_000100', channel: 'C1', threadTs: '1700000000.000100' },
  subject: { kind: 'agent', name: 'agent-pan-1', issueId: 'PAN-1' }, kind: ask.kind, ref: ask.ref, state: 'open', dm: DM,
  confirmSince: null, line: null, edit: null, createdAt: NOW, closedAt: null, ...overrides,
});
const event = (overrides: Partial<SlackAskEvent> = {}): SlackAskEvent => ({
  installationId: 'T1', channel: DM.channel, threadTs: DM.ts, requester: ALICE, text: '', ...overrides,
});
const opened = async (ask: PendingAsk, overrides: Partial<SlackAskRecord> = {}): Promise<void> => {
  pending = [ask];
  await store.update('ask-1', () => record(ask, overrides), NOW);
  if (ask.kind === 'question') asks.shown('ask-1', 0);
};
const click = async (value: string, overrides: Partial<SlackAskEvent> = {}): Promise<string> => {
  const outcome = await asks.click(event(overrides), parseAskValue(value)!);
  await asks.idle();
  return outcome;
};
const type = async (text: string, overrides: Partial<SlackAskEvent> = {}): Promise<string | null> => {
  const outcome = await asks.reply(event({ text, ...overrides }));
  await asks.idle();
  return outcome;
};
const stored = async (): Promise<SlackAskRecord> => (await store.get('ask-1'))!;
const texts = (): string[] => told.map((post) => post.text);

function open(): SlackAsks {
  return new SlackAsks({
    store,
    api: {
      post: async (_team, message) => void told.push({ text: 'text' in message ? message.text : message.markdown, threadTs: message.threadTs }),
      postEphemeral: async (_team, { user, text }) => void whispers.push({ user, text }),
      updateDirect: async (_team, at, message) => {
        expect(at).toEqual(DM);
        if (updateFailure) throw updateFailure;
        updates.push(message);
      },
    },
    installs: {
      get: async (_provider, _team, options) => {
        expect(options).toEqual({ fresh: true });
        if (allowlist instanceof Error) throw allowlist;
        return allowlist === null ? null : ({ installer: { id: 'U0ADMIN', name: 'Admin' }, allowlist: allowlist.map((id) => ({ id, name: id })) } as never);
      },
    },
    sources: {
      read: async () => {
        await gate;
        if (pending instanceof Error) throw pending;
        return pending;
      },
      given: async () => null,
      answer: async (subject, ask, answer) => {
        answered.push({ subject: subject.name, ref: ask.ref, answer });
        return typeof result === 'function' ? result(answer) : result;
      },
    },
    now: () => NOW,
    log: (line) => logs.push(line),
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slack-asks-'));
  path = join(dir, 'slack-asks.json');
  store = new SlackAskStore(() => path);
  [answered, updates, told, whispers, logs] = [[], [], [], [], []];
  result = { kind: 'delivered' };
  allowlist = [ALICE];
  updateFailure = null;
  gate = null;
  asks = open();
});
afterEach(async () => {
  await asks.idle();
  for (const line of logs) expect(line).toMatch(/^\[slack-ask\] ask-1 [a-z_]+$/);
  expect(await readFile(path, 'utf8').catch(() => '')).not.toMatch(/confidential|Postgres|Which|my own words/);
  await rm(dir, { recursive: true, force: true });
});

describe('a click on a permission', () => {
  it('Allow unblocks once, and the message loses its buttons', async () => {
    await opened(PERMISSION);
    await click('perm:ask-1:allow');
    expect(answered).toEqual([{ subject: 'agent-pan-1', ref: 'sha256:ab', answer: { behavior: 'allow', confirmedSince: null } }]);
    expect(updates).toEqual([closedAskMessage('PAN-1', 'allowed', { pending: PERMISSION, given: { behavior: 'allow' } })]);
    expect(await stored()).toMatchObject({ state: 'closed', closedAt: NOW, edit: null });
    expect(told).toEqual([]);
    expect(asks.isWorking('ask-1')).toBe(false);
  });

  it('Deny is passed on as a denial', async () => {
    await opened(PERMISSION);
    await click('perm:ask-1:deny');
    expect(answered.map((sent) => sent.answer)).toEqual([{ behavior: 'deny', confirmedSince: null }]);
    expect(updates).toEqual([closedAskMessage('PAN-1', 'denied', { pending: PERMISSION, given: { behavior: 'deny' } })]);
  });

  it('second click delivers nothing, while the first is under way and after it', async () => {
    await opened(PERMISSION);
    let go = (): void => undefined;
    gate = new Promise((resolve) => { go = resolve; });
    await asks.click(event(), parseAskValue('perm:ask-1:allow')!);
    expect(asks.isWorking('ask-1')).toBe(true);
    expect((await stored()).state).toBe('answering');
    await asks.click(event(), parseAskValue('perm:ask-1:allow')!);
    go();
    await asks.idle();
    await click('perm:ask-1:deny');
    expect(answered).toHaveLength(1);
    expect(texts()).toEqual([SLACK_TEXT.askBusy, SLACK_TEXT.askClosed]);
  });

  it.each([
    ['another person', { requester: BOB }, SLACK_TEXT.askNotYours],
    ["another message's ts", { threadTs: '1700000002.000100' }, SLACK_TEXT.askClosed],
    ['another workspace', { installationId: 'T2' }, SLACK_TEXT.askClosed],
  ])('%s delivers nothing and hears why', async (_label, overrides, text) => {
    await opened(PERMISSION);
    await click('perm:ask-1:allow', overrides);
    expect(answered).toEqual([]);
    expect(texts()).toEqual([text]);
    expect((await stored()).state).toBe('open');
  });

  it('a click in a channel is answered where only that person sees it', async () => {
    await opened(PERMISSION);
    await click('perm:ask-1:allow', { channel: 'C9' });
    expect(whispers).toEqual([{ user: ALICE, text: SLACK_TEXT.askClosed }]);
    expect([answered, told]).toEqual([[], []]);
  });

  it('an unknown ask and a button of the other kind are already answered', async () => {
    await click('perm:ask-1:allow');
    await opened(PERMISSION);
    await click('ask:ask-1:0:0');
    expect(answered).toEqual([]);
    expect(texts()).toEqual([SLACK_TEXT.askClosed, SLACK_TEXT.askClosed]);
  });

  it.each([
    ['removed from the allowlist', [BOB], SLACK_TEXT.askNotAllowed],
    ['the install is gone', null, SLACK_TEXT.askNotAllowed],
    ['the allowlist cannot be read', new Error('offline'), SLACK_TEXT.askFailed],
  ])('%s: nothing is delivered and the ask stays open', async (_label, list, text) => {
    await opened(PERMISSION);
    allowlist = list;
    await click('perm:ask-1:allow');
    expect(answered).toEqual([]);
    expect(texts()).toEqual([text]);
    expect((await stored()).state).toBe('open');
  });

  it('the person who installed the app is always allowed', async () => {
    await opened(PERMISSION, { person: 'U0ADMIN' });
    allowlist = [];
    await click('perm:ask-1:allow', { requester: 'U0ADMIN' });
    expect(answered).toHaveLength(1);
  });

  it('changed prompt: the old one is closed and the new one gets nothing', async () => {
    await opened(PERMISSION);
    pending = [{ ...PERMISSION, ref: 'sha256:cd' }];
    await click('perm:ask-1:allow');
    expect(answered).toEqual([]);
    expect(updates).toEqual([closedAskMessage('PAN-1', 'elsewhere')]);
    expect(texts()).toEqual([SLACK_TEXT.askClosed]);

    await opened(PERMISSION);
    result = { kind: 'gone' };
    await click('perm:ask-1:allow');
    expect((await stored()).state).toBe('closed');
    expect(texts()).toEqual([SLACK_TEXT.askClosed, SLACK_TEXT.askClosed]);
  });

  it('an answer that was lost closes the ask and says so in the message', async () => {
    await opened(PERMISSION);
    result = { kind: 'lost' };
    await click('perm:ask-1:allow');
    expect(updates).toEqual([closedAskMessage('PAN-1', 'lost', { pending: PERMISSION, given: null })]);
    expect((await stored()).state).toBe('closed');
  });

  it.each([
    ['a failed door', () => { result = { kind: 'failed' }; }],
    ['a failed read', () => { pending = new Error('unreadable'); }],
  ])('%s opens the ask again', async (_label, arrange) => {
    await opened(PERMISSION);
    arrange();
    await click('perm:ask-1:allow');
    expect(texts()).toEqual([SLACK_TEXT.askFailed]);
    expect(await stored()).toMatchObject({ state: 'open', closedAt: null });
    pending = [PERMISSION];
    result = { kind: 'delivered' };
    await click('perm:ask-1:allow');
    expect((await stored()).state).toBe('closed');
  });

  it('throws when the claim cannot be written, so the event comes again', async () => {
    await opened(PERMISSION);
    store.update = async () => { throw new Error('disk full'); };
    await expect(asks.click(event(), parseAskValue('perm:ask-1:allow')!)).rejects.toThrow('disk full');
    expect(asks.isWorking('ask-1')).toBe(false);
    expect(answered).toEqual([]);
  });
});

describe('a late permission', () => {
  beforeEach(async () => {
    await opened(PERMISSION);
    result = (answer) => ('behavior' in answer && answer.confirmedSince === SINCE ? { kind: 'delivered' } : { kind: 'late', since: SINCE });
  });

  it('a double click on a late Allow does not confirm', async () => {
    await click('perm:ask-1:allow');
    await click('perm:ask-1:allow');
    expect(answered.map((sent) => sent.answer)).toEqual([{ behavior: 'allow', confirmedSince: null }, { behavior: 'allow', confirmedSince: null }]);
    expect(updates.at(-1)!.headline).toContain('It has waited 3 hours');
    expect(updates.at(-1)!.buttons.map((button) => button.label)).toEqual(['Allow anyway', 'Deny']);
    expect(await stored()).toMatchObject({ state: 'open', confirmSince: SINCE });
  });

  it('Allow anyway sends since', async () => {
    await click('perm:ask-1:allow');
    await click(updates.at(-1)!.buttons[0]!.value);
    expect(answered.at(-1)!.answer).toEqual({ behavior: 'allow', confirmedSince: SINCE });
    expect(updates.at(-1)).toEqual(closedAskMessage('PAN-1', 'allowed', { pending: PERMISSION, given: { behavior: 'allow' } }));
  });
});

describe('a question', () => {
  it('is answered with the label of the clicked option', async () => {
    await opened(ONE);
    await click('ask:ask-1:0:1');
    expect(answered).toEqual([{ subject: 'agent-pan-1', ref: 'toolu_1', answer: { answers: ['SQLite'] } }]);
    expect(updates).toEqual([closedAskMessage('PAN-1', 'answered', { pending: ONE, given: { answers: ['SQLite'] } })]);
  });

  it('takes a typed reply: an option by its name, and anything else as the person wrote it', async () => {
    await opened(ONE);
    await type('<@U0BOT> sqlite ');
    await opened(ONE);
    await type('in my own words: a &lt; b');
    expect(answered.map((sent) => sent.answer)).toEqual([{ answers: ['SQLite'] }, { answers: ['in my own words: a < b'] }]);
  });

  it('three questions in turn are delivered together', async () => {
    await opened(THREE);
    await click('ask:ask-1:0:1');
    expect(updates.at(-1)!.headline).toContain('Question 2 of 3.');
    expect(updates.at(-1)!.details).toContain('Second?');
    await type('neither');
    expect(answered).toEqual([]);
    expect((await stored()).state).toBe('open');
    await click('ask:ask-1:2:0');
    expect(answered.map((sent) => sent.answer)).toEqual([{ answers: ['b', 'neither', 'e'] }]);
    expect((await stored()).state).toBe('closed');
  });

  it('a click on an earlier question, or on no option, shows the current one again', async () => {
    await opened(THREE);
    await click('ask:ask-1:0:0');
    await click('ask:ask-1:0:1');
    await click('ask:ask-1:1:9');
    expect(updates.map((message) => message.details!.split('\n')[0])).toEqual(['Second?', 'Second?', 'Second?']);
    expect(answered).toEqual([]);
  });

  it('after a restart the set starts again, and a reply to the old question answers nothing', async () => {
    await opened(THREE);
    await click('ask:ask-1:0:0');
    asks = open();
    await type('meant for the second question');
    expect(updates.at(-1)!.details).toContain('First?');
    expect(texts()).toEqual([SLACK_TEXT.askAgain]);
    await click('ask:ask-1:0:0');
    await click('ask:ask-1:1:0');
    await click('ask:ask-1:2:0');
    expect(answered.map((sent) => sent.answer)).toEqual([{ answers: ['a', 'c', 'e'] }]);
  });

  it('a failed door keeps the earlier answers', async () => {
    await opened(THREE);
    await click('ask:ask-1:0:0');
    await click('ask:ask-1:1:0');
    result = { kind: 'failed' };
    await click('ask:ask-1:2:0');
    result = { kind: 'delivered' };
    await click('ask:ask-1:2:1');
    expect(answered.at(-1)!.answer).toEqual({ answers: ['a', 'c', 'f'] });
  });
});

describe('a typed reply', () => {
  it('a typed yes does not allow', async () => {
    await opened(PERMISSION);
    expect(await type('yes')).not.toBeNull();
    expect(answered).toEqual([]);
    expect(texts()).toEqual([SLACK_TEXT.askUseButtons]);
    expect((await stored()).state).toBe('open');
  });

  it('without text is asked for again', async () => {
    await opened(ONE);
    await type(' <@U0BOT> ');
    expect(answered).toEqual([]);
    expect(texts()).toEqual([SLACK_TEXT.askEmpty]);
  });

  it('to a closed ask hears so, and one in another thread is not for an ask', async () => {
    await opened(ONE, { state: 'closed', closedAt: NOW });
    expect(await type('hello')).not.toBeNull();
    expect(texts()).toEqual([SLACK_TEXT.askClosed]);
    expect(await type('hello', { threadTs: '1700000009.000100' })).toBeNull();
    expect(await type('hello', { installationId: 'T2' })).toBeNull();
    expect(told).toHaveLength(1);
  });

  it('of another person answers nothing', async () => {
    await opened(ONE);
    await type('Postgres', { requester: BOB });
    expect(answered).toEqual([]);
    expect(texts()).toEqual([SLACK_TEXT.askNotYours]);
  });
});

describe('the last change of the message', () => {
  const SHOWN = { headline: 'PAN-1: answered.', details: 'Which database?\nYou answered: SQLite', buttons: [] };

  it('the answer of the chat is in the message', async () => {
    await opened(ONE);
    await click('ask:ask-1:0:1');
    expect(updates).toEqual([SHOWN]);
  });

  it('a set shows every question with its answer', async () => {
    await opened(THREE);
    await click('ask:ask-1:0:0');
    await click('ask:ask-1:1:1');
    await type('neither');
    await click('ask:ask-1:2:0');
    expect(updates.at(-1)!.details).toBe('First?\nYou answered: a\n\nSecond?\nYou answered: d\n\nThird?\nYou answered: neither');
  });

  it('a last change that waits shows the same text on the next try', async () => {
    await opened(ONE);
    updateFailure = new SlackApiError('unavailable', 'no answer');
    await click('ask:ask-1:0:1');
    updateFailure = null;
    await asks.finishEdit(await stored());
    expect(updates).toEqual([SHOWN]);
    expect((await stored()).edit).toBeNull();
  });

  it('after a restart in between, the fixed line', async () => {
    await opened(ONE);
    updateFailure = new SlackApiError('unavailable', 'no answer');
    await click('ask:ask-1:0:1');
    updateFailure = null;
    asks = open();
    await asks.finishEdit(await stored());
    expect(updates).toEqual([{ headline: 'PAN-1: answered.', details: null, buttons: [] }]);
  });

  it.each([
    ['waits for the relay when Slack is not reached', new SlackApiError('unavailable', 'no answer'), { outcome: 'allowed', attempts: 0 }],
    ['is over when Slack refuses it', new SlackApiError('refused', 'no'), null],
  ])('%s', async (_label, failure, edit) => {
    await opened(PERMISSION);
    updateFailure = failure;
    await click('perm:ask-1:allow');
    expect(answered).toHaveLength(1);
    expect(await stored()).toMatchObject({ state: 'closed', edit });
  });
});
