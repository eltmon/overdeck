/**
 * PAN-6149 D-13: the conversation relay with stub activity and message readers, an in-memory session
 * map and a fake Linear API. Ticks run on fake timers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CONVERSATION_ENDED_RESPONSE } from '../factory-linearReply.js';
import type { IntegrationTokens } from '../integration-tokens.js';
import { LinearApiError, type LinearActivity, type LinearAgentApi } from '../linear-agent-api.js';
import type { ConversationActivity } from '../linear-conversation-activity.js';
import {
  ANSWER_TIMEOUT_MS,
  NO_ANSWER_RESPONSE,
  RELAY_TICK_MS,
  startLinearConversationRelay,
  STILL_WORKING_RESPONSE,
  type LinearConversationRelay,
  type RelayMessage,
} from '../linear-conversation-relay.js';
import type { LinearPendingTurn, LinearSessionRecord } from '../linear-sessions.js';
import { NetworkPausedError } from '../../../../lib/network/network-call.js';

const SENT_AT = Date.UTC(2026, 11, 14, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();

class FakeLinear implements LinearAgentApi {
  readonly posts: LinearActivity[] = [];
  failWith: Error | null = null;
  async postActivity(_installationId: string, _sessionId: string, activity: LinearActivity): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.posts.push(activity);
  }
  async readPrompt(): Promise<null> {
    return null;
  }
  async updateSession(): Promise<void> {}
  async issueDelegation(): Promise<null> {
    return null;
  }
  async suggestRepositories(): Promise<readonly []> {
    return [];
  }
  bodies(): string[] {
    return this.posts.map((post) => ('body' in post ? post.body : ''));
  }
}

class Sessions {
  readonly records = new Map<string, LinearSessionRecord>();
  listCalls = 0;
  async pendingConversationTurns(): Promise<LinearSessionRecord[]> {
    this.listCalls += 1;
    return [...this.records.values()].filter((record) => record.state === 'conversation' && record.pendingTurn !== undefined);
  }
  async setPendingTurn(sessionId: string, pendingTurn: LinearPendingTurn | null, now: number): Promise<void> {
    const record = this.records.get(sessionId);
    if (record === undefined) return;
    const next: { -readonly [K in keyof LinearSessionRecord]: LinearSessionRecord[K] } = { ...record, updatedAt: now };
    if (pendingTurn === null) delete next.pendingTurn;
    else next.pendingTurn = pendingTurn;
    this.records.set(sessionId, next);
  }
}

function waiting(overrides: Partial<LinearPendingTurn> = {}): LinearSessionRecord {
  return {
    sessionId: 'sess-c',
    installationId: 'ws-1',
    issueId: 'ENG-42',
    teamKey: 'ENG',
    projectKey: 'myn',
    runId: null,
    state: 'conversation',
    createdAt: SENT_AT,
    updatedAt: SENT_AT,
    startedAt: null,
    conversationName: 'brave-otter',
    pendingTurn: { sentAt: SENT_AT, baselineMessageId: null, attempts: 0, ...overrides },
  };
}

const ENDED: ConversationActivity = { kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm2' };
const ANSWER = 'The blocker is the missing migration for the sessions table.';

describe('linear conversation relay', () => {
  let linear: FakeLinear;
  let sessions: Sessions;
  let logs: string[];
  let enabled: boolean;
  let activity: ConversationActivity;
  let messages: RelayMessage[];
  let clock: number;
  let relay: LinearConversationRelay;
  let pendingAsks: number;

  function start(overrides: { readonly activity?: () => Promise<ConversationActivity> } = {}): LinearConversationRelay {
    return startLinearConversationRelay({
      sessions,
      tokens: {} as IntegrationTokens,
      api: () => linear,
      enabled: async () => enabled,
      activity: overrides.activity ?? (async () => activity),
      recentMessages: async () => messages,
      pendingAsks: async () => pendingAsks,
      now: () => clock,
      log: (line) => logs.push(line),
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    linear = new FakeLinear();
    sessions = new Sessions();
    sessions.records.set('sess-c', waiting());
    logs = [];
    enabled = true;
    pendingAsks = 0;
    activity = ENDED;
    messages = [
      { role: 'user', text: 'the mention', createdAt: iso(SENT_AT) },
      { role: 'assistant', text: ANSWER, createdAt: iso(SENT_AT + 30_000) },
    ];
    clock = SENT_AT + 60_000;
    relay = start();
  });
  afterEach(() => {
    relay.stop();
    vi.useRealTimers();
  });

  it("posts the conversation's answer once when its turn ends, then stops waiting", async () => {
    await vi.advanceTimersByTimeAsync(RELAY_TICK_MS);
    expect(linear.posts).toEqual([{ type: 'response', body: ANSWER }]);
    expect(sessions.records.get('sess-c')?.pendingTurn).toBeUndefined();
    await relay.reconcileNow();
    expect(linear.posts).toHaveLength(1);
    expect(logs).toEqual(['[linear-relay] sess-c answered']);
    expect(logs.join('\n')).not.toContain('migration');
  });

  it('never posts an open question as the answer, and the later answer once (PAN-8481)', async () => {
    const answer = messages;
    messages = [{ role: 'assistant', text: 'Which table should I change?', createdAt: iso(SENT_AT + 10_000) }];
    pendingAsks = 1;
    await relay.reconcileNow();
    messages = [];
    await relay.reconcileNow();
    expect(linear.posts).toEqual([]);
    expect(sessions.records.get('sess-c')?.pendingTurn).toBeDefined();
    pendingAsks = 0;
    messages = answer;
    await relay.reconcileNow();
    expect(linear.bodies()).toEqual([ANSWER]);
  });

  it('waits while the conversation works or shows no new message', async () => {
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm2' };
    await relay.reconcileNow();
    activity = { kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm1' };
    sessions.records.set('sess-c', waiting({ baselineMessageId: 'm1' }));
    await relay.reconcileNow();
    activity = { kind: 'no-transcript' };
    await relay.reconcileNow();
    expect(linear.posts).toEqual([]);
    expect(sessions.records.get('sess-c')?.pendingTurn).toBeDefined();
  });

  it('posts no question to the operator, and the answer that follows once (PAN-8481)', async () => {
    messages = [messages[0]!, { role: 'assistant', text: 'Red or blue?', createdAt: iso(SENT_AT + 10_000), aside: true }];
    await relay.reconcileNow();
    expect(linear.posts).toEqual([]);
    expect(sessions.records.get('sess-c')?.pendingTurn).toBeDefined();
    messages = [...messages, { role: 'assistant', text: ANSWER, createdAt: iso(SENT_AT + 26_000) }];
    await relay.reconcileNow();
    await relay.reconcileNow();
    expect(linear.bodies()).toEqual([ANSWER]);
  });

  it("never re-posts an answer written before the reply was sent", async () => {
    messages = [{ role: 'assistant', text: 'the previous answer', createdAt: iso(SENT_AT - 60_000) }];
    await relay.reconcileNow();
    expect(linear.bodies()).toEqual([NO_ANSWER_RESPONSE]);
    expect(NO_ANSWER_RESPONSE).toBe('The conversation finished without a written answer. Open it in the Overdeck dashboard on this machine.');
  });

  it('cuts a 12 000-character answer to 10 000 and points to the dashboard', async () => {
    messages = [{ role: 'assistant', text: 'x'.repeat(12_000), createdAt: iso(SENT_AT + 1000) }];
    await relay.reconcileNow();
    const body = linear.bodies()[0] ?? '';
    expect(body.startsWith('x'.repeat(10_000))).toBe(true);
    expect(body).not.toContain('x'.repeat(10_001));
    expect(body.endsWith('\n\nThe full answer is in the Overdeck dashboard on this machine.')).toBe(true);
  });

  it('gives up after 30 minutes and says where the answer will be, and reports an ended conversation', async () => {
    clock = SENT_AT + ANSWER_TIMEOUT_MS + 1;
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm2' };
    await relay.reconcileNow();
    expect(linear.bodies()).toEqual([STILL_WORKING_RESPONSE]);
    expect(STILL_WORKING_RESPONSE).toBe(
      'The answer does not come here, because the conversation needs more than 30 minutes. You will find it in the Overdeck dashboard on this machine.',
    );
    expect(sessions.records.get('sess-c')?.pendingTurn).toBeUndefined();

    sessions.records.set('sess-c', waiting());
    clock = SENT_AT + 60_000;
    activity = { kind: 'missing' };
    await relay.reconcileNow();
    expect(linear.bodies().at(-1)).toBe(CONVERSATION_ENDED_RESPONSE);
    expect(sessions.records.get('sess-c')?.pendingTurn).toBeUndefined();
  });

  it('keeps waiting after a transient post failure and counts the attempt', async () => {
    linear.failWith = new LinearApiError('unavailable', 'Linear did not answer in time');
    await relay.reconcileNow();
    expect(sessions.records.get('sess-c')?.pendingTurn).toEqual({ sentAt: SENT_AT, baselineMessageId: null, attempts: 1 });
    linear.failWith = null;
    await relay.reconcileNow();
    expect(linear.bodies()).toEqual([ANSWER]);
  });

  it('posts nothing with the opt-in off', async () => {
    enabled = false;
    await relay.reconcileNow();
    expect(linear.posts).toEqual([]);
    expect(sessions.listCalls).toBe(0);
  });

  it('reads the waiting sessions once per 10-second tick', async () => {
    activity = { kind: 'read', isWorking: true, turnEnded: false, lastMessageId: 'm2' };
    expect(sessions.listCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(RELAY_TICK_MS);
    expect(sessions.listCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(RELAY_TICK_MS);
    expect(sessions.listCalls).toBe(2);
    relay.stop();
    await vi.advanceTimersByTimeAsync(RELAY_TICK_MS * 3);
    expect(sessions.listCalls).toBe(2);
  });

  it('never gives up an answer because Linear could not be reached (PAN-7396)', async () => {
    linear.failWith = new LinearApiError('unavailable', 'Linear is unavailable', { cause: new NetworkPausedError('api.linear.app', 'offline', 0) });
    await vi.advanceTimersByTimeAsync(100 * RELAY_TICK_MS);
    expect(sessions.records.get('sess-c')?.pendingTurn).toMatchObject({ attempts: 0 });
    linear.failWith = null;
    await vi.advanceTimersByTimeAsync(RELAY_TICK_MS);
    expect(linear.bodies()).toEqual([ANSWER]);
  });
});
