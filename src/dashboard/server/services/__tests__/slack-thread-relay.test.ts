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
import { NO_ANSWER_RESPONSE, STILL_WORKING_RESPONSE, type RelayMessage } from '../delegation-conversations.js';
import type { ConversationActivity } from '../linear-conversation-activity.js';
import { SLACK_TEXT } from '../slack-request.js';
import { SLACK_RELAY_MAX_ATTEMPTS, SLACK_RELAY_TICK_MS, startSlackThreadRelay, type SlackThreadRelay } from '../slack-thread-relay.js';
import { slackRecordKey, SlackThreadStore, type SlackThreadRecord } from '../slack-threads.js';
import { SLACK_HOST, SlackApiError, type SlackPost } from '../slack-web-api.js';

const SENT_AT = Date.UTC(2026, 11, 27, 12, 0, 0);
const ROOT = '1700000000.000100';
const KEY = slackRecordKey('T1', 'C1', ROOT)!;
const ENDED: ConversationActivity = { kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm2' };
const TURN = { sentAt: SENT_AT, baselineMessageId: 'm1', attempts: 0 };
const PR = { url: 'https://github.com/eltmon/overdeck/pull/9', number: 9 } as NonNullable<DerivedIssueState['pr']>;
const RUN = { issueId: 'PAN-123', runId: 'run-1', lastState: null, postedKeys: [] };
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
  for (const line of logs) expect(line).toMatch(/^\[slack-relay\] C1-\d+_\d+ [a-z_]+$/);
  await rm(dir, { recursive: true, force: true });
});

describe('the answer of a conversation', () => {
  const waiting = (turn = TURN) => put({ conversation: { name: 'otter', turn } });

  it('is posted once when the turn ends', async () => {
    await waiting();
    await passes(3);
    expect(posts).toEqual([{ channel: 'C1', threadTs: ROOT, markdown: ANSWER }]);
    expect((await record()).conversation).toEqual({ name: 'otter', turn: null });
    expect(logs).toEqual(['[slack-relay] C1-1700000000_000100 answered']);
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
    await put({ conversation: { name: 'second', turn: TURN } }, '1700000001.000100');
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
    await put({ conversation: { name: 'otter', turn: TURN } });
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
    relay = startSlackThreadRelay({ store: { pending, get: async () => null, update: async () => null }, api: { post: async () => undefined }, isStarting: () => false, enabled: async () => true });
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
