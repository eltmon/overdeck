/**
 * PAN-7718 WI-5: the shared relay over a real Google Chat record store in a temporary folder and the
 * real posting client, with fakes for the directory, the conversations and the derived state. What the
 * shared relay does in every provider is tested in `slack-thread-relay.test.ts`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { DerivedIssueState, DirectoryToMachineFrame, IntegrationChatCall, IntegrationChatResult, MachineToDirectoryFrame } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { eventually } from '../../../../../tests/helpers/eventually.js';
import type { PendingAsk } from '../chat-ask-sources.js';
import { CHAT_RELAY_TICK_MS, type ChatThreadRelay } from '../chat-thread-relay.js';
import { emptyChatRecord } from '../chat-threads.js';
import { STILL_WORKING_RESPONSE, type RelayMessage } from '../delegation-conversations.js';
import { createGoogleChatApi } from '../google-chat-api.js';
import { createGoogleChatAsks, GoogleChatAskStore } from '../google-chat-asks.js';
import { startGoogleChatRelay, type GoogleChatRelayDeps } from '../google-chat-relay.js';
import { GOOGLE_CHAT_TEXT } from '../google-chat-request.js';
import { directRecordKey, GoogleChatThreadStore, spaceRecordKey, type GoogleChatThreadRecord } from '../google-chat-threads.js';
import type { IntegrationDirectoryPort } from '../integration-requests.js';

type Post = Extract<IntegrationChatCall, { op: 'post' }>;
const SENT_AT = Date.UTC(2026, 11, 27, 12, 0, 0);
const KEY = spaceRecordKey('42', 'AAAA', 't1')!;
const TURN = { sentAt: SENT_AT, baselineMessageId: 'm1', attempts: 0 };
const TALK = { conversation: { name: 'otter', startedBy: '42', turn: TURN } };
const RUN = { issue: { issueId: 'PAN-123', runId: 'run-1', startedBy: null, lastState: null, postedKeys: [] } };
const PR = { url: 'https://github.com/eltmon/overdeck/pull/9', number: 9 } as NonNullable<DerivedIssueState['pr']>;
const TRY_LATER: IntegrationChatResult = { ok: false, error: 'try_later', retryAfterSeconds: 5 };

let dir: string;
let store: GoogleChatThreadStore;
let relay: ChatThreadRelay;
let online: boolean;
let enabled: boolean;
/** Every post that was sent, also one that failed. */
let sent: Post[];
/** The answers to the next posts; a post succeeds when there is none. */
let answers: IntegrationChatResult[];
let answerText: string;
let derived: DerivedIssueState | null;
let logs: string[];
let clock: number;
/** What the conversation waits for. */
let waiting: PendingAsk[];
/** The turn is over, so its last message counts as the answer. */
let turnEnded: boolean;

const put = (overrides: Partial<GoogleChatThreadRecord>, key = KEY): Promise<GoogleChatThreadRecord | null> =>
  store.update(
    key,
    () => ({ ...emptyChatRecord({ key, installationId: '42', requester: '42' }, SENT_AT), space: 'AAAA', direct: false, threads: ['t1'], askedAt: SENT_AT, ...overrides }),
    SENT_AT,
  );
const record = async (key = KEY): Promise<GoogleChatThreadRecord> => (await store.get(key))!;
const state = (value: DerivedIssueState['state'], more: Partial<DerivedIssueState> = {}): DerivedIssueState => ({ issueId: 'PAN-123', state: value, ...more });
const texts = (): string[] => sent.map(({ message }) => (message.kind === 'text' ? message.text : message.card.title));
const ids = (): string[] => sent.map(({ postId }) => postId);
const passes = async (count: number): Promise<void> => {
  for (let i = 0; i < count; i += 1) await relay.reconcileNow();
};

function open(over: Partial<GoogleChatRelayDeps> = {}): ChatThreadRelay {
  const handlers = new Map<string, Set<(frame: never) => void>>();
  const reply = (answer: DirectoryToMachineFrame): true => {
    queueMicrotask(() => [...(handlers.get(answer.type) ?? [])].forEach((handler) => handler(answer as never)));
    return true;
  };
  const directory: IntegrationDirectoryPort = {
    isOnline: () => online,
    send(frame: MachineToDirectoryFrame) {
      const { requestId, call } = frame as Extract<MachineToDirectoryFrame, { type: 'integration-chat' }>;
      if (call.op === 'direct') {
        return reply({ type: 'integration-chat-result', requestId, ok: true, answer: { op: 'direct', space: 'DDDD' } });
      }
      sent.push(call as Post);
      const result = answers.shift() ?? ({ ok: true, answer: { op: 'post', thread: 't1' } } satisfies IntegrationChatResult);
      return reply({ type: 'integration-chat-result', requestId, ...result });
    },
    on(type, handler) {
      const set = handlers.get(type) ?? new Set();
      handlers.set(type, set.add(handler as (frame: never) => void));
      return () => set.delete(handler as (frame: never) => void);
    },
  };
  const api = createGoogleChatApi({ directory, sleep: async () => undefined });
  const { watch } = createGoogleChatAsks({
    api,
    store: new GoogleChatAskStore(() => join(dir, 'asks.json')),
    installs: { get: async () => ({ installer: { id: '42', name: 'Alice' }, allowlist: [] }) as never },
    sources: { read: async () => waiting, answer: async () => ({ kind: 'delivered' }), given: async () => null },
    now: () => clock,
    log: () => undefined,
  });
  return startGoogleChatRelay({
    store,
    api,
    asks: watch,
    isStarting: () => false,
    enabled: async () => enabled,
    derivedState: () => derived,
    activity: async () => ({ kind: 'read', isWorking: !turnEnded, turnEnded, lastMessageId: 'm2' }),
    recentMessages: async (): Promise<RelayMessage[]> => [{ role: 'assistant', text: answerText, createdAt: new Date(SENT_AT + 30_000).toISOString() }],
    now: () => clock,
    log: (line) => logs.push(line),
    ...over,
  });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'google-chat-relay-'));
  store = new GoogleChatThreadStore(() => join(dir, 'records.json'));
  online = true;
  enabled = true;
  sent = [];
  answers = [];
  answerText = 'The build fails since the last merge.';
  derived = null;
  logs = [];
  clock = SENT_AT + 60_000;
  waiting = [];
  turnEnded = true;
  relay = open();
});
afterEach(async () => {
  relay.stop();
  vi.useRealTimers();
  for (const line of logs) expect(line).toMatch(/^\[google-chat-relay\] (?:\d+-AAAA-t1|dm-DDDD-\S+) [a-z_]+$/);
  await rm(dir, { recursive: true, force: true });
});

describe('an issue', () => {
  it('posts the pull request once, and the merge', async () => {
    await put(RUN);
    derived = state('in-review', { pr: PR });
    await passes(3);
    derived = state('merged', { pr: { ...PR, merged: true } });
    await passes(3);
    expect(texts()).toEqual([GOOGLE_CHAT_TEXT.pr('PAN-123', PR.url), GOOGLE_CHAT_TEXT.merged('PAN-123', PR.url)]);
    expect(sent[0]).toMatchObject({ op: 'post', space: 'AAAA', thread: 't1', viewer: null });
    expect((await record()).issue).toBeNull();
  });

  it('says once that no agent came up', async () => {
    await put(RUN);
    derived = state('planned', { attention: 'work-not-started' });
    await passes(3);
    expect(texts()).toEqual([GOOGLE_CHAT_TEXT.notStarted('PAN-123')]);
  });
});

describe('an answer', () => {
  it('posts the answer in the thread of the last message', async () => {
    answerText = 'Hello <users/all>, see [the log](https://a.test/x)';
    const key = directRecordKey('42', 'DDDD', 'm1');
    await put({ ...TALK, space: 'DDDD', direct: true, threads: ['t1', 't2'] }, key);
    await passes(2);
    expect(sent).toMatchObject([{ space: 'DDDD', thread: 't2', viewer: null, message: { kind: 'text', text: 'Hello <\u200busers/all>, see [the log](https://a.test/x)' } }]);
    expect((await record(key)).conversation).toEqual({ name: 'otter', startedBy: '42', turn: null });
  });

  it('is kept when the owner wants to see it first (PAN-7881)', async () => {
    relay.stop();
    const offered: unknown[][] = [];
    relay = open({ holdAnswer: (...answer) => offered.push(answer) > 0 });
    await put({ conversation: { ...TALK.conversation, turn: { ...TURN, entryIds: ['m-1'] } } });
    await passes(2);
    expect(offered).toEqual([[['m-1'], `turn:${SENT_AT}`, answerText]]);
    expect(sent).toEqual([]);
  });

  it('sends a settings path as plain text (PAN-7826)', async () => {
    answerText = 'Choose Connect Jira under Settings → Tracker Keys → Connect Jira.';
    await put(TALK);
    await passes(2);
    expect(texts()).toEqual([answerText]);
  });

  it('a crash after the post repeats the same postId', async () => {
    await put(TALK);
    // The write of the outcome never happens, as when the process ends right after the post.
    relay.stop();
    relay = open({ store: { pending: () => store.pending(), get: (key) => store.get(key), update: () => Promise.reject(new Error('gone')) } });
    await passes(1);
    relay.stop();
    relay = open();
    await passes(2);
    expect(sent).toHaveLength(2);
    expect(ids()[1]).toBe(ids()[0]);
    expect((await record()).conversation?.turn).toBeNull();
  });

  it('a part that fails is sent again with the same ids', async () => {
    answerText = Array.from({ length: 3 }, (_, i) => `${i}`.repeat(3_000)).join('\n\n');
    await put(TALK);
    answers = [{ ok: true, answer: { op: 'post', thread: 't1' } }, TRY_LATER];
    await passes(1);
    expect((await record()).conversation?.turn).toEqual({ ...TURN, attempts: 1 });
    await passes(2);
    const [first] = ids();
    expect(ids()).toEqual([first, `${first}-2`, first, `${first}-2`, `${first}-3`]);
    expect((await record()).conversation?.turn).toBeNull();
  });
});

describe('a conversation that waits for a person', () => {
  const QUESTION: PendingAsk = { kind: 'question', ref: 'toolu_1', questions: [{ question: 'Which confidential database?', header: '', multiSelect: false, options: [] }] };

  it('a question is not posted as the answer', async () => {
    await put(TALK);
    answerText = 'Which confidential database?';
    waiting = [QUESTION];
    await passes(4);
    // The card in the direct messages, and one line in the thread.
    expect(sent.map(({ space, thread }) => `${space}@${thread ?? '-'}`)).toEqual(['DDDD@-', 'AAAA@t1']);
    expect(texts()).toEqual(['Your conversation has a question', GOOGLE_CHAT_TEXT.asked]);
    expect((await record()).conversation?.turn).not.toBeNull();
  });

  it('the wait does not count toward 30 minutes', async () => {
    await put(TALK);
    turnEnded = false;
    waiting = [QUESTION];
    for (let minute = 1; minute <= 40; minute += 1) {
      clock = SENT_AT + minute * 60_000;
      await passes(1);
    }
    waiting = [];
    clock += 60_000;
    await passes(2);
    clock += 25 * 60_000;
    await passes(1);
    expect(texts()).not.toContain(STILL_WORKING_RESPONSE);
    clock += 10 * 60_000;
    await passes(1);
    expect(texts().at(-1)).toBe(STILL_WORKING_RESPONSE);
  });
});

describe('a pass', () => {
  it('does nothing while the directory is offline or the opt-in is off', async () => {
    const before = await put(TALK);
    online = false;
    await passes(2);
    [online, enabled] = [true, false];
    await passes(2);
    expect(sent).toEqual([]);
    expect(await record()).toBe(before);
    enabled = true;
    await passes(1);
    expect(sent).toHaveLength(1);
  });

  it('ends without a failed attempt when the directory goes away under it', async () => {
    const before = await put(TALK);
    relay.stop();
    relay = open({ api: createGoogleChatApi({ directory: { isOnline: () => true, send: () => false, on: () => () => undefined } }) });
    await passes(3);
    expect(await record()).toBe(before);
  });

  it('runs every 10 seconds, and never after the stop', async () => {
    relay.stop();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    relay = open();
    await put(TALK);
    vi.advanceTimersByTime(CHAT_RELAY_TICK_MS);
    await eventually(() => expect(sent).toHaveLength(1));
    relay.stop();
    await put(TALK);
    vi.advanceTimersByTime(3 * CHAT_RELAY_TICK_MS);
    await passes(1);
    expect(sent).toHaveLength(1);
  });
});
