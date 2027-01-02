/**
 * PAN-6601 WI-7: the thread relay with a real record store in a temporary folder and fakes for
 * Slack, the conversations and the derived state. Ticks run on fake timers.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DerivedIssueState } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { noteUnreachable, resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';
import { ReactionRightMissing } from '../chat-reactions.js';
import { NO_ANSWER_RESPONSE, STILL_WORKING_RESPONSE, type RelayMessage } from '../delegation-conversations.js';
import type { ConversationActivity } from '../linear-conversation-activity.js';
import type { PendingAsk } from '../slack-ask-sources.js';
import { SlackAskStore } from '../slack-ask-store.js';
import { SlackAskWatch, SlackNotReached, type SlackAskWait } from '../slack-ask-watch.js';
import { SlackAsks } from '../slack-asks.js';
import { SLACK_TEXT } from '../slack-request.js';
import { SLACK_ASK_SETTLE_MS, SLACK_RELAY_MAX_ATTEMPTS, SLACK_RELAY_TICK_MS, slackReactionPort, startSlackThreadRelay, type SlackThreadRelay } from '../slack-thread-relay.js';
import { slackRecordKey, SlackThreadStore, type SlackThreadRecord } from '../slack-threads.js';
import { SLACK_HOST, SlackApiError, type SlackPost } from '../slack-web-api.js';

const SENT_AT = Date.UTC(2026, 11, 27, 12, 0, 0);
const ROOT = '1700000000.000100';
const KEY = slackRecordKey('T1', 'C1', ROOT)!;
const ENDED: ConversationActivity = { kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm2' };
const TURN = { sentAt: SENT_AT, baselineMessageId: 'm1', attempts: 0 };
const PR = { url: 'https://github.com/eltmon/overdeck/pull/9', number: 9 } as NonNullable<DerivedIssueState['pr']>;
const RUN = { issueId: 'PAN-123', runId: 'run-1', startedBy: null, lastState: null, postedKeys: [] };
const ANSWER = 'The build fails since the last merge.';

let dir: string;
let store: SlackThreadStore;
let relay: SlackThreadRelay;
let posts: SlackPost[];
let tries: number;
let failWith: Error | null;
let beforePost: () => Promise<void>;
let logs: string[];
let enabled: boolean;
let live: Set<string>;
let activity: ConversationActivity;
let messages: RelayMessage[];
let derived: DerivedIssueState | null;
let clock: number;
let waits: SlackAskWait | (() => SlackAskWait);
let askClosedAt: number | null;
let watched: number;
let watchFailure: Error | null;
/** What the gate was offered, and whether it keeps it. */
let offered: unknown[][];
let keeps: boolean;

const put = (overrides: Partial<SlackThreadRecord>, threadTs = ROOT): Promise<SlackThreadRecord | null> => {
  const key = slackRecordKey('T1', 'C1', threadTs)!;
  const value: SlackThreadRecord = {
    key, installationId: 'T1', channel: 'C1', threadTs, requestedBy: 'U1', projectKey: 'myn',
    starting: null, choice: null, issue: null, conversation: null, createdAt: SENT_AT, updatedAt: SENT_AT, ...overrides,
  };
  return store.update(key, () => value, SENT_AT);
};
const record = async (): Promise<SlackThreadRecord> => (await store.get(KEY))!;
const texts = (): string[] => posts.map((post) => ('text' in post ? post.text : post.markdown));
const state = (value: DerivedIssueState['state'], more: Partial<DerivedIssueState> = {}): DerivedIssueState => ({ issueId: 'PAN-123', state: value, ...more });
const passes = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i += 1) await relay.reconcileNow();
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'slack-relay-'));
  store = new SlackThreadStore(() => join(dir, 'slack-threads.json'));
  posts = [];
  tries = 0;
  failWith = null;
  beforePost = async () => undefined;
  logs = [];
  enabled = true;
  live = new Set();
  activity = ENDED;
  messages = [{ role: 'assistant', text: ANSWER, createdAt: new Date(SENT_AT + 30_000).toISOString() }];
  derived = null;
  clock = SENT_AT + 60_000;
  waits = 'clear';
  askClosedAt = null;
  watched = 0;
  watchFailure = null;
  [offered, keeps] = [[], true];
  relay = startSlackThreadRelay({
    store,
    api: {
      post: async (_team, message) => {
        tries += 1;
        await beforePost();
        if (failWith) throw failWith;
        posts.push(message);
      },
    },
    isStarting: (key) => live.has(key),
    asks: {
      pass: async () => {
        watched += 1;
        if (watchFailure) throw watchFailure;
      },
      waitOf: async () => (typeof waits === 'function' ? waits() : waits),
      lastClosedAt: async () => askClosedAt,
    },
    holdAnswer: (...answer) => {
      offered.push(answer);
      return keeps;
    },
    enabled: async () => enabled,
    derivedState: () => derived,
    activity: async () => activity,
    recentMessages: async () => messages,
    now: () => clock,
    log: (line) => logs.push(line),
  });
});
afterEach(async () => {
  relay.stop();
  vi.useRealTimers();
  resetBreakersForTests();
  for (const line of logs) expect(line).toMatch(/^\[slack-relay\] (?:C1-\d+_\d+|-) [a-z_]+$/);
  await rm(dir, { recursive: true, force: true });
});

describe('the answer of a conversation', () => {
  const waiting = (turn = TURN) => put({ conversation: { name: 'otter', startedBy: 'U1', turn } });

  it('is posted once when the turn ends', async () => {
    await waiting();
    await passes(3);
    expect(posts).toEqual([{ channel: 'C1', threadTs: ROOT, markdown: ANSWER }]);
    expect((await record()).conversation).toEqual({ name: 'otter', startedBy: 'U1', turn: null });
    expect(logs).toEqual(['[slack-relay] C1-1700000000_000100 answered']);
  });

  it('is kept when the owner wants to see it first, and offered as it would be posted (PAN-7881)', async () => {
    messages = [{ ...messages[0]!, text: 'hello <!channel>' }];
    await waiting({ ...TURN, entryIds: ['m-1'] } as typeof TURN);
    await passes(3);
    expect(offered).toEqual([[['m-1'], `turn:${SENT_AT}`, 'hello <\u200b!channel>']]);
    expect(posts).toEqual([]);
    expect((await record()).conversation?.turn).toBeNull();
    expect(logs).toEqual(['[slack-relay] C1-1700000000_000100 answer_held']);
  });

  it('is posted at once when the owner does not want to see it, and when the owner asked (PAN-7881)', async () => {
    keeps = false;
    await waiting({ ...TURN, entryIds: ['m-1'] } as typeof TURN);
    await passes(2);
    expect(offered).toHaveLength(1);
    await waiting();
    await passes(2);
    expect(offered).toHaveLength(1);
    expect(texts()).toEqual([ANSWER, ANSWER]);
  });

  it('is never kept when it is a fixed text (PAN-7881)', async () => {
    messages = [];
    await waiting({ ...TURN, entryIds: ['m-1'] } as typeof TURN);
    await passes(1);
    expect([offered, texts()]).toEqual([[], [NO_ANSWER_RESPONSE]]);
  });

  it('is posted without mentions', async () => {
    messages = [{ ...messages[0]!, text: 'hello <!channel>' }];
    await waiting();
    await passes(1);
    expect(texts()).toEqual(['hello <\u200b!channel>']);
  });

  it('waits while the conversation works', async () => {
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm2' };
    await waiting();
    await passes(2);
    expect(posts).toEqual([]);
    expect((await record()).conversation?.turn).toEqual(TURN);
  });

  it('is a fixed text when there is none, when it takes too long, and when the conversation is gone', async () => {
    messages = [];
    await waiting();
    await passes(1);
    clock = SENT_AT + 31 * 60_000;
    await waiting();
    await passes(1);
    clock = SENT_AT + 60_000;
    activity = { kind: 'missing' };
    await waiting();
    await passes(2);
    expect(texts()).toEqual([NO_ANSWER_RESPONSE, STILL_WORKING_RESPONSE, SLACK_TEXT.ended]);
    expect((await record()).conversation).toBeNull();
  });

  it('is kept for the next pass after a transient failure, and given up after 20', async () => {
    await waiting();
    failWith = new SlackApiError('rate_limited', 'Slack asked to slow down');
    await passes(1);
    expect((await record()).conversation?.turn).toEqual({ ...TURN, attempts: 1 });
    failWith = null;
    await passes(1);
    expect(texts()).toEqual([ANSWER]);

    tries = 0;
    await waiting();
    failWith = new SlackApiError('unavailable', 'Slack answered HTTP 503');
    await passes(SLACK_RELAY_MAX_ATTEMPTS + 5);
    expect(tries).toBe(SLACK_RELAY_MAX_ATTEMPTS);
    expect((await record()).conversation?.turn).toBeNull();
  });

  it('is over after a refusal', async () => {
    await waiting();
    failWith = new SlackApiError('refused', 'Slack refused the request');
    await passes(2);
    expect(tries).toBe(1);
    expect((await record()).conversation?.turn).toBeNull();
  });

  it('is never given up because Slack could not be reached, which also ends the pass', async () => {
    await waiting();
    await put({ conversation: { name: 'second', startedBy: null, turn: TURN } }, '1700000001.000100');
    failWith = new SlackApiError('unavailable', 'Slack could not be reached', { cause: new NetworkPausedError(SLACK_HOST, 'offline', 0) });
    await passes(30);
    expect(tries).toBe(30);
    expect((await record()).conversation?.turn).toEqual(TURN);
    failWith = null;
    await passes(1);
    expect(texts()).toEqual([ANSWER, ANSWER]);
  });

  it('leaves a turn alone that a new message replaced during the post', async () => {
    await waiting();
    const newer = { sentAt: clock, baselineMessageId: 'm2', attempts: 0 };
    beforePost = async () => {
      beforePost = async () => undefined;
      await waiting(newer);
    };
    await passes(1);
    expect((await record()).conversation?.turn).toEqual(newer);
  });
});

describe('a conversation that waits for a person (PAN-6602)', () => {
  const QUESTION = 'Which database should I use?';
  const waiting = () => put({ conversation: { name: 'otter', startedBy: 'U1', turn: TURN } });
  const message = (text: string, at: number): RelayMessage => ({ role: 'assistant', text, createdAt: new Date(at).toISOString() });

  it('a question is not posted as the answer, and the real reply is', async () => {
    messages = [message(QUESTION, clock - 1_000)];
    waits = 'pending';
    await waiting();
    await passes(3);
    waits = 'open';
    await passes(1);
    expect(posts).toEqual([]);

    // Answered. The transcript does not show the answer yet, then the agent works, then it replies.
    waits = 'clear';
    clock += 60_000;
    askClosedAt = clock;
    await passes(1);
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm3' };
    clock += 30_000;
    await passes(1);
    expect(posts).toEqual([]);
    activity = { ...ENDED, lastMessageId: 'm4' };
    messages = [...messages, message(ANSWER, clock)];
    await passes(2);
    expect(texts()).toEqual([ANSWER]);
  });

  it.each(['pending', 'open'] as const)('posts nothing while its ask is %s, also after 30 minutes', async (wait) => {
    messages = [message(QUESTION, clock)];
    waits = wait;
    await waiting();
    await passes(2);
    clock = SENT_AT + 45 * 60_000;
    await passes(2);
    expect(posts).toEqual([]);
    expect((await record()).conversation?.turn).not.toBeNull();
  });

  it('a question is not posted when the turn then ends without a written answer', async () => {
    messages = [message(QUESTION, clock - 1_000)];
    waits = 'pending';
    await waiting();
    await passes(1);
    waits = 'clear';
    clock += 60_000;
    activity = { ...ENDED, lastMessageId: 'm3' };
    await passes(1);
    expect(texts()).toEqual([NO_ANSWER_RESPONSE]);
  });

  it('right after an ask closed, the last message is not taken for the answer', async () => {
    messages = [message(QUESTION, clock)];
    askClosedAt = clock;
    clock += SLACK_ASK_SETTLE_MS - 1;
    await waiting();
    await passes(1);
    expect(posts).toEqual([]);
    clock += 1;
    await passes(1);
    expect(posts).toHaveLength(1);
  });

  it('the wait does not count toward 30 minutes', async () => {
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm2' };
    waits = 'open';
    clock = SENT_AT + 45 * 60_000;
    await waiting();
    await passes(1);
    waits = 'clear';
    askClosedAt = clock;
    clock += 29 * 60_000;
    await passes(1);
    expect(posts).toEqual([]);
    clock += 2 * 60_000;
    await passes(1);
    expect(texts()).toEqual([STILL_WORKING_RESPONSE]);
  });

  it('posts only the 30-minute text when it cannot tell whether the conversation waits', async () => {
    waits = 'unread';
    await waiting();
    await passes(2);
    expect(posts).toEqual([]);
    clock = SENT_AT + 31 * 60_000;
    await passes(1);
    expect(texts()).toEqual([STILL_WORKING_RESPONSE]);
  });

  // The real watch: an ask that cannot be sent is closed at the start of the wait, not at its end.
  it.each([
    ['cannot be asked, because Slack was disconnected', 'U1', [SLACK_TEXT.askUnreachable, ANSWER]],
    ['is not known', null, [ANSWER]],
  ])('posts the real reply after a wait of 45 minutes when the person who started it %s', async (_label, startedBy, expected) => {
    relay.stop();
    const ask: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [{ question: QUESTION, header: '', multiSelect: false, options: [] }] };
    let pending: PendingAsk[] = [];
    const post = async (_team: string, body: SlackPost): Promise<void> => void posts.push(body);
    const shared = {
      store: new SlackAskStore(() => join(dir, 'slack-asks.json')),
      api: { post, postEphemeral: async () => undefined, updateDirect: async () => undefined, openDirect: async () => 'D1', postDirect: async () => '1.1' },
      installs: { get: async () => null },
      sources: { read: async () => pending, answer: async () => ({ kind: 'delivered' as const }), given: async () => null },
      now: () => clock,
      log: () => undefined,
    };
    let ids = 0;
    const watch = new SlackAskWatch({ ...shared, asks: new SlackAsks(shared), newId: () => `ask-${(ids += 1)}` });
    relay = startSlackThreadRelay({
      store, api: { post }, isStarting: () => false, asks: watch, enabled: async () => true, derivedState: () => null,
      activity: async () => activity, recentMessages: async () => messages, now: () => clock, log: () => undefined,
    });
    const run = async (from: number, to: number): Promise<void> => {
      for (let minute = from; minute <= to; minute += 1) {
        clock = SENT_AT + minute * 60_000;
        await relay.reconcileNow();
      }
    };

    await put({ conversation: { name: 'otter', startedBy, turn: TURN } });
    pending = [ask];
    messages = [message(QUESTION, SENT_AT + 55_000)];
    await run(1, 45);
    // Answered in Overdeck. The conversation then works for 28 minutes.
    pending = [];
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm3' };
    await run(46, 73);
    activity = { ...ENDED, lastMessageId: 'm4' };
    messages = [...messages, message(ANSWER, clock)];
    await run(74, 76);
    expect(texts()).toEqual(expected);
  });

  // PAN-8481: a question that the conversation asked without stopping.
  const aside = (text: string, at: number): RelayMessage => ({ ...message(text, at), aside: true });

  it('the answer is posted while a question is open that does not stop the conversation', async () => {
    messages = [aside(QUESTION, clock - 2_000), message(ANSWER, clock - 1_000)];
    waits = 'asked';
    await waiting();
    await passes(2);
    expect(texts()).toEqual([ANSWER]);
  });

  it('a turn that holds only such a question is held, also after 30 minutes, and the later answer is posted once', async () => {
    messages = [aside(QUESTION, clock - 1_000)];
    waits = 'asked';
    await waiting();
    await passes(2);
    clock += 45 * 60_000;
    await passes(2);
    expect(posts).toEqual([]);
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm3' };
    clock += 45 * 60_000;
    await passes(2);
    expect(posts).toEqual([]);
    activity = { ...ENDED, lastMessageId: 'm4' };
    messages = [...messages, message(ANSWER, clock + 60_000)];
    clock += 60_000;
    await passes(2);
    expect(texts()).toEqual([ANSWER]);
  });

  it('a turn that ends with a note for the operator alone has no answer', async () => {
    messages = [aside('I start with the second one.', clock - 1_000)];
    await waiting();
    await passes(1);
    expect(texts()).toEqual([NO_ANSWER_RESPONSE]);
  });

  it('looks at the asks before the threads, and an unreachable Slack ends the pass there', async () => {
    await waiting();
    watchFailure = new SlackNotReached();
    await passes(1);
    expect([watched, tries]).toEqual([1, 0]);
    watchFailure = new Error('disk full');
    await passes(1);
    expect(texts()).toEqual([ANSWER]);
  });
});

describe('an issue run', () => {
  it('posts the pull request once, then the merge once, and ends', async () => {
    await put({ issue: RUN });
    derived = state('working');
    await passes(2);
    expect(posts).toEqual([]);
    derived = state('in-review', { pr: PR });
    await passes(3);
    expect(texts()).toEqual([SLACK_TEXT.pr('PAN-123', PR.url)]);
    expect((await record()).issue).toEqual({ ...RUN, lastState: 'in-review', postedKeys: ['pr:9'] });
    derived = state('merged', { pr: { ...PR, merged: true } });
    await passes(3);
    expect(texts().slice(1)).toEqual([SLACK_TEXT.merged('PAN-123', PR.url)]);
    expect((await record()).issue).toBeNull();
  });

  it('posts that the issue was closed, and calls a closed issue with a merged pull request merged', async () => {
    await put({ issue: { ...RUN, lastState: 'working' } });
    derived = state('closed');
    await passes(2);
    await put({ issue: { ...RUN, lastState: 'in-review' } });
    derived = state('closed', { pr: { ...PR, merged: true } });
    await passes(2);
    expect(texts()).toEqual([SLACK_TEXT.issueClosed('PAN-123'), SLACK_TEXT.merged('PAN-123', PR.url)]);
  });

  it.each(['merged', 'closed'] as const)('ignores a %s state that is the first one it sees', async (first) => {
    await put({ issue: RUN });
    derived = state(first, { pr: { ...PR, merged: true } });
    await passes(3);
    expect(posts).toEqual([]);
    expect((await record()).issue).toEqual(RUN);
  });

  it('says once that no agent came up after planning', async () => {
    await put({ issue: RUN });
    derived = state('planned', { attention: 'work-not-started' });
    await passes(3);
    expect(texts()).toEqual([SLACK_TEXT.notStarted('PAN-123')]);
    expect((await record()).issue).toMatchObject({ lastState: 'planned', postedKeys: ['failed'] });
  });

  it('waits after a transient failure and ends after a refusal', async () => {
    await put({ issue: RUN });
    derived = state('in-review', { pr: PR });
    failWith = new SlackApiError('rate_limited', 'Slack asked to slow down');
    await passes(2);
    expect((await record()).issue).toEqual(RUN);
    failWith = new SlackApiError('refused', 'Slack refused the request');
    await passes(2);
    expect(tries).toBe(3);
    expect((await record()).issue).toBeNull();
  });
});

describe('work that a restart cut off', () => {
  const starting = { id: 's1', at: SENT_AT };

  it('is reported once', async () => {
    await put({ starting });
    await passes(3);
    expect(texts()).toEqual([SLACK_TEXT.interrupted]);
    expect((await record()).starting).toBeNull();
  });

  it('is not reported while this process works on it', async () => {
    live.add(KEY);
    await put({ starting });
    await passes(2);
    expect(posts).toEqual([]);
    expect((await record()).starting).toEqual(starting);
  });

  it('is not reported when the start finished after the pass read the records', async () => {
    await put({ starting });
    const pending = store.pending.bind(store);
    vi.spyOn(store, 'pending').mockImplementationOnce(async () => {
      const read = await pending();
      await put({ issue: RUN });
      return read;
    });
    await passes(1);
    expect(posts).toEqual([]);
  });
});

describe('a pass', () => {
  it('asks Slack nothing with the opt-in off or while slack.com is resting', async () => {
    await put({ conversation: { name: 'otter', startedBy: null, turn: TURN } });
    enabled = false;
    await passes(1);
    enabled = true;
    resetBreakersForTests(() => 0.5);
    for (let i = 0; i < 10; i += 1) noteUnreachable(SLACK_HOST);
    await passes(1);
    expect(tries).toBe(0);
    resetBreakersForTests();
    await passes(1);
    expect(texts()).toEqual([ANSWER]);
  });

  it('runs every 10 seconds, one at a time, until it is stopped', async () => {
    relay.stop();
    vi.useFakeTimers();
    let release = (): void => undefined;
    const pending = vi.fn(async (): Promise<SlackThreadRecord[]> => []);
    relay = startSlackThreadRelay({ store: { pending, get: async () => null, update: async () => null }, api: { post: async () => undefined }, isStarting: () => false, asks: { pass: async () => undefined, waitOf: async () => 'clear', lastClosedAt: async () => null }, enabled: async () => true });
    await vi.advanceTimersByTimeAsync(SLACK_RELAY_TICK_MS - 1);
    expect(pending).not.toHaveBeenCalled();
    pending.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(SLACK_RELAY_TICK_MS * 3);
    expect(pending).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(SLACK_RELAY_TICK_MS);
    expect(pending).toHaveBeenCalledTimes(2);
    relay.stop();
    await vi.advanceTimersByTimeAsync(SLACK_RELAY_TICK_MS * 3);
    expect(pending).toHaveBeenCalledTimes(2);
  });
});

describe('slackReactionPort (PAN-8485)', () => {
  const MESSAGE = { provider: 'slack', installationId: 'T1', eventId: 'msg:C1:1.2' };

  it('reacts on the message of the event id', async () => {
    const react = vi.fn(async () => undefined);
    const port = slackReactionPort({ react });
    await port.react(MESSAGE, 'seen');
    await port.react(MESSAGE, 'started');
    expect(react.mock.calls).toEqual([['T1', { channel: 'C1', ts: '1.2', name: 'eyes' }], ['T1', { channel: 'C1', ts: '1.2', name: 'thumbsup' }]]);
    await expect(port.react({ ...MESSAGE, eventId: 'odd' }, 'seen')).rejects.toThrow();
  });

  it('tells a missing right from another failure', async () => {
    const failing = (error: Error) => slackReactionPort({ react: () => Promise.reject(error) }).react(MESSAGE, 'seen');
    await expect(failing(new SlackApiError('missing_scope', 'no'))).rejects.toBeInstanceOf(ReactionRightMissing);
    const refused = new SlackApiError('refused', 'no');
    await expect(failing(refused)).rejects.toBe(refused);
  });
});
