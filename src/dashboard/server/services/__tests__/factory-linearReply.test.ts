/**
 * PAN-6149: Linear replies and mentions through `replyLinear`, with stub deps, an in-memory session
 * map and a fake Linear API that records every post. Deliveries run in followers (D-8), so every
 * count of a delivery is taken after the collected followers settle.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { DelegationCommand, DelegationEffect } from '@overdeck/contracts';

import { OPEN_GATE, PASSED_OWNER } from '../../../../../tests/helpers/passed.js';
import { usersHomeInUse } from '../../../../../tests/helpers/users-home.js';
import { sealTo } from '../../../../../services/connect/src/seal.ts';

import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import type { MessageDeliveryOutcome } from '../../../../lib/agents/messaging.js';
import {
  answerSentThought,
  CONVERSATION_ENDED_RESPONSE,
  conversationFailedError,
  followUpThought,
  deliveryFailedError,
  EMPTY_MENTION_RESPONSE,
  lookingThought,
  mentionSentResponse,
  mentionUnmappedResponse,
  LinearReplyState,
  noAgentResponse,
  partialAnswerThought,
  replyLinear,
  replySentThought,
  savedForDashboardThought,
  staleAnswerThought,
  type AnswerPathResult,
  type LinearReplyDeps,
} from '../factory-linearReply.js';
import { receiveIntegration } from '../factory-intake.js';
import { createLinearHandler } from '../factory-linearStart.js';
import { IntegrationHandlerRegistry } from '../integration-handlers.js';
import { IntegrationLedgerStore } from '../integration-ledger.js';
import type { IntegrationTokens } from '../integration-tokens.js';
import type { LinearActivity, LinearAgentApi } from '../linear-agent-api.js';
import { LinearCommandRun, trackerMismatchError, type ResolvedLinearProject } from '../linear-command-run.js';
import { startLinearConversationRelay } from '../linear-conversation-relay.js';
import { emptyMirrorEntry, LinearMirrorLedger, withKey } from '../linear-mirror-ledger.js';
import { LinearSessionStore, type LinearPendingTurn, type LinearRun, type LinearSessionRecord } from '../linear-sessions.js';

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

class FakeLinear implements LinearAgentApi {
  readonly posts: LinearActivity[] = [];
  async postActivity(_installationId: string, _sessionId: string, activity: LinearActivity): Promise<void> {
    this.posts.push(activity);
  }
  async updateSession(): Promise<void> {}
  async issueDelegation(): Promise<null> {
    return null;
  }
  async readPrompt(): Promise<null> {
    return null;
  }
  async suggestRepositories(): Promise<readonly []> {
    return [];
  }
}

class MemorySessions {
  readonly records = new Map<string, LinearSessionRecord>();
  readonly runs = new Map<string, LinearRun>();
  readonly pendingTurnCalls: Array<[string, LinearPendingTurn | null]> = [];
  async get(sessionId: string): Promise<LinearSessionRecord | null> {
    return this.records.get(sessionId) ?? null;
  }
  async upsert(record: LinearSessionRecord): Promise<void> {
    this.records.set(record.sessionId, record);
  }
  async runOf(issueId: string): Promise<LinearRun | null> {
    return this.runs.get(issueId) ?? null;
  }
  async setPendingTurn(sessionId: string, pendingTurn: LinearPendingTurn | null, now: number): Promise<void> {
    this.pendingTurnCalls.push([sessionId, pendingTurn]);
    const record = this.records.get(sessionId);
    if (record === undefined) return;
    const next: { -readonly [K in keyof LinearSessionRecord]: LinearSessionRecord[K] } = { ...record, updatedAt: now };
    if (pendingTurn === null) delete next.pendingTurn;
    else next.pendingTurn = pendingTurn;
    this.records.set(sessionId, next);
  }
}

function startedRecord(sessionId = 'sess-1', overrides: Partial<LinearSessionRecord> = {}): LinearSessionRecord {
  return {
    sessionId,
    installationId: 'ws-1',
    issueId: 'ENG-42',
    teamKey: 'ENG',
    projectKey: 'myn',
    runId: 'run-1',
    state: 'started',
    createdAt: NOW,
    updatedAt: NOW,
    startedAt: NOW,
    ...overrides,
  };
}

function command(
  action: 'start' | 'steer',
  sessionId: string,
  eventId: string,
  extra: { readonly ref?: string | null; readonly text?: string } = {},
): Extract<DelegationEffect, { kind: 'run' }>['command'] {
  const ref = extra.ref === undefined ? 'ENG-42' : extra.ref;
  const base = {
    v: 1 as const,
    provider: 'linear' as const,
    installationId: 'ws-1',
    event: { id: eventId, deliveryId: `delivery-${eventId}`, receivedAt: NOW },
    actorId: 'u-allowed',
    project: null,
    subject: ref === null ? null : { tracker: 'linear' as const, ref, url: null },
    sessionId,
    replyTo: { kind: 'linear-agent-session' as const, sessionId },
  };
  const result: DelegationCommand =
    action === 'steer' ? { ...base, action, text: extra.text ?? '' } : { ...base, action, ...(extra.text ? { text: extra.text } : {}) };
  return result;
}

const MYN: ResolvedLinearProject = { projectKey: 'myn', projectName: 'Mind Your Now', projectPath: '/projects/myn' };

const DB_QUESTION: PendingQuestion = {
  toolId: 'tu-1',
  timestamp: '2026-12-14T12:00:00.000Z',
  questions: [{ question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }], multiSelect: false }],
} as PendingQuestion;

const TWO_QUESTIONS: PendingQuestion = {
  toolId: 'tu-2',
  timestamp: '2026-12-14T12:00:00.000Z',
  questions: [
    { question: 'Which DB?', options: [{ label: 'Postgres' }, { label: 'SQLite' }], multiSelect: false },
    { question: 'Which cache?', options: [{ label: 'Redis' }, { label: 'None' }], multiSelect: false },
  ],
} as PendingQuestion;

interface Harness {
  readonly linear: FakeLinear;
  readonly sessions: MemorySessions;
  readonly followers: Promise<void>[];
  readonly logs: string[];
  readonly answerCalls: Array<[string, { readonly answers: string[]; readonly toolUseId: string }]>;
  readonly messageCalls: Array<[string, string, string, { readonly dedupKey?: string }]>;
  readonly createCalls: Array<{ readonly message: string; readonly projectKey: string; readonly issueId: string }>;
  mention(text: string, sessionId?: string, context?: string | null): ReturnType<typeof replyLinear>;
  readonly deps: LinearReplyDeps;
  settle(): Promise<void>;
  reply(text: string, eventId?: string, sessionId?: string, ref?: string | null): ReturnType<typeof replyLinear>;
}

function harness(
  overrides: Partial<LinearReplyDeps> & {
    readonly pending?: readonly PendingQuestion[];
    readonly mirrored?: readonly string[];
    readonly answerResult?: AnswerPathResult;
  } = {},
): Harness {
  const linear = new FakeLinear();
  const sessions = new MemorySessions();
  sessions.records.set('sess-1', startedRecord());
  sessions.runs.set('ENG-42', { runId: 'run-1', state: 'active', startedAt: NOW });
  const followers: Promise<void>[] = [];
  const logs: string[] = [];
  const answerCalls: Harness['answerCalls'] = [];
  const messageCalls: Harness['messageCalls'] = [];
  const createCalls: Harness['createCalls'] = [];
  const deps: LinearReplyDeps = {
    sessions,
    now: () => NOW,
    log: (line) => logs.push(line),
    follow: (work) => followers.push(work),
    replyState: new LinearReplyState(),
    runningAgentOf: async () => 'agent-eng-42',
    pendingQuestions: async () => overrides.pending ?? [],
    mirroredKeys: async () => overrides.mirrored ?? [],
    answerQuestion: async (agentId, body) => {
      answerCalls.push([agentId, body]);
      return overrides.answerResult ?? { body: { success: true, deliveryOk: true } };
    },
    messageAgent: async (agentId, message, caller, opts): Promise<MessageDeliveryOutcome> => {
      messageCalls.push([agentId, message, caller, opts]);
      return { delivered: true, queuedToMail: false };
    },
    resolveProject: (identifier) => (identifier.startsWith('ENG-') ? MYN : null),
    missingHome: () => null,
    trackerOf: () => 'linear',
    messageConversation: async () => ({ status: 202, body: { ok: true } }),
    conversationLastMessageId: async () => null,
    createConversation: async (body) => {
      createCalls.push(body);
      return { status: 201, body: { name: 'brave-otter' } };
    },
    ...overrides,
  };
  return {
    linear,
    sessions,
    followers,
    logs,
    answerCalls,
    messageCalls,
    createCalls,
    deps,
    async settle() {
      for (let i = 0; i < followers.length; i += 1) await followers[i];
    },
    async mention(text, sessionId = 'sess-9', context = null) {
      const cmd = command('start', sessionId, `created:${sessionId}`, { text });
      const run = new LinearCommandRun(cmd, sessionId, linear, deps, PASSED_OWNER);
      return replyLinear({ kind: 'mention', id: 'ENG-42', teamKey: 'ENG', text, context }, run);
    },
    async reply(text, eventId = `prompted:act-${text.length}`, sessionId = 'sess-1', ref = 'ENG-42') {
      const cmd = command('steer', sessionId, eventId, { ref, text });
      const run = new LinearCommandRun(cmd, sessionId, linear, deps, PASSED_OWNER);
      return replyLinear({ kind: 'reply', text, record: await sessions.get(sessionId) }, run);
    },
  };
}

function bodies(linear: FakeLinear): Array<{ type: string; body: string; ephemeral?: true }> {
  return linear.posts.map((post) => ({ type: post.type, body: 'body' in post ? post.body : '', ...('ephemeral' in post && post.ephemeral ? { ephemeral: true } : {}) }));
}

describe('linearReply answers', () => {
  it('answers a mirrored single-choice question with the option label, case ignored', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    await expect(h.reply('postgres', 'prompted:act-1')).resolves.toEqual({ kind: 'done' });
    expect(h.logs).toContain('[linear-agent] delivery-prompted:act-1 answer_queued');
    await h.settle();
    expect(h.answerCalls).toEqual([['agent-eng-42', { answers: ['Postgres'], toolUseId: 'tu-1' }]]);
    expect(bodies(h.linear)).toEqual([{ type: 'thought', body: 'Sent your answer to the agent working on ENG-42.', ephemeral: true }]);
    expect(answerSentThought('ENG-42')).toBe('Sent your answer to the agent working on ENG-42.');
  });

  it('counts an explicit 200 from the shared-project claim door as sent (PAN-6520)', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'], answerResult: { status: 200, body: { success: true, deliveryOk: true, ownership: { owner: null } } } });
    await h.reply('postgres');
    await h.settle();
    expect(bodies(h.linear)).toEqual([{ type: 'thought', body: 'Sent your answer to the agent working on ENG-42.', ephemeral: true }]);
  });

  it('posts the owner sentence and does not steer when a teammate owns the task (PAN-6520)', async () => {
    const error = 'Owned by octo-teammate. Reassign it to yourself in Project team → Shared queue first.';
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'], answerResult: { status: 409, body: { error, code: 'owned-by-other' } } });
    await h.reply('postgres');
    await h.settle();
    expect(bodies(h.linear)).toEqual([{ type: 'error', body: error }]);
    expect(h.messageCalls).toEqual([]);
  });

  it('passes a reply that names no option as free text, cut to 2000 characters', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    await h.reply('  use MySQL  ');
    await h.settle();
    expect(h.answerCalls).toEqual([['agent-eng-42', { answers: ['use MySQL'], toolUseId: 'tu-1' }]]);

    const long = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    await long.reply('x'.repeat(2500));
    await long.settle();
    expect(long.answerCalls[0]?.[1].answers[0]).toHaveLength(2000);
  });

  it('collects one answer per question of a multi-question set, then answers once in order', async () => {
    const h = harness({ pending: [TWO_QUESTIONS], mirrored: ['q:tu-2:0', 'q:tu-2:1'] });
    await expect(h.reply('sqlite', 'prompted:act-1')).resolves.toEqual({ kind: 'done' });
    await h.settle();
    expect(h.answerCalls).toEqual([]);
    expect(bodies(h.linear)).toEqual([
      { type: 'thought', body: 'Got your answer to question 1 of 2. Reply with the answer to question 2.' },
    ]);
    expect(partialAnswerThought(1, 2)).toBe('Got your answer to question 1 of 2. Reply with the answer to question 2.');

    await h.reply('REDIS', 'prompted:act-2');
    await h.settle();
    expect(h.answerCalls).toEqual([['agent-eng-42', { answers: ['SQLite', 'Redis'], toolUseId: 'tu-2' }]]);
  });

  it('never answers a pending set the mirror did not show in this session', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-other:0'] });
    await h.reply('postgres');
    await h.settle();
    expect(h.answerCalls).toEqual([]);
  });

  it('does not answer the same question set twice from Linear', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    await h.reply('postgres', 'prompted:act-1');
    await h.reply('sqlite', 'prompted:act-2');
    await h.settle();
    expect(h.answerCalls).toHaveLength(1);
  });

  it('refuses a session from another installation or another issue, posting nothing and delivering nothing', async () => {
    const forged = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    forged.sessions.records.set('sess-1', startedRecord('sess-1', { installationId: 'ws-other' }));
    await expect(forged.reply('postgres', 'prompted:act-1')).resolves.toEqual({ kind: 'failed', reason: 'session_mismatch' });

    const otherIssue = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    await expect(otherIssue.reply('postgres', 'prompted:act-2', 'sess-1', 'ENG-43')).resolves.toEqual({
      kind: 'failed',
      reason: 'session_mismatch',
    });

    for (const h of [forged, otherIssue]) {
      await h.settle();
      expect(h.linear.posts).toEqual([]);
      expect(h.answerCalls).toEqual([]);
      expect(h.followers).toEqual([]);
    }
  });

  it('posts the delivery error when the answer path fails or the answer did not reach the agent', async () => {
    for (const answerResult of [{ body: { error: 'bad gateway' }, status: 502 }, { body: { success: true, deliveryOk: false } }]) {
      const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'], answerResult });
      await h.reply('postgres');
      await h.settle();
      expect(bodies(h.linear)).toEqual([
        { type: 'error', body: 'Overdeck could not deliver your message about ENG-42. Open the Overdeck dashboard on this machine.' },
      ]);
      expect(bodies(h.linear).some((post) => post.body.startsWith('Sent your answer'))).toBe(false);
    }
    expect(deliveryFailedError('ENG-42')).toBe(
      'Overdeck could not deliver your message about ENG-42. Open the Overdeck dashboard on this machine.',
    );
  });

  it('returns retry when the session reads fail before any side effect', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
    h.sessions.runOf = async () => {
      throw new Error('disk');
    };
    await expect(h.reply('postgres')).resolves.toMatchObject({ kind: 'retry' });
    expect(h.answerCalls).toEqual([]);
  });
});

describe('linearReply steers', () => {
  it('sends a reply with no matching question to the running agent once, keyed by the event', async () => {
    const h = harness();
    await expect(h.reply('please also cover the empty case', 'prompted:act-1')).resolves.toEqual({ kind: 'done' });
    expect(h.logs).toContain('[linear-agent] delivery-prompted:act-1 steer_queued');
    await h.settle();
    expect(h.messageCalls).toHaveLength(1);
    const [agentId, message, caller, opts] = h.messageCalls[0]!;
    expect(agentId).toBe('agent-eng-42');
    expect(caller).toBe('linear-reply');
    expect(opts).toEqual({ dedupKey: 'linear:prompted:act-1' });
    expect(message.startsWith('A person replied in the Linear session of ENG-42. Their reply:')).toBe(true);
    expect(message).toContain('OVERDECK_TRACKER_TEXT');
    expect(message).toContain('please also cover the empty case');
    expect(bodies(h.linear)).toEqual([{ type: 'thought', body: 'Sent your reply to the agent working on ENG-42.', ephemeral: true }]);
    expect(replySentThought('ENG-42')).toBe('Sent your reply to the agent working on ENG-42.');
  });

  it('retries once unkeyed when the transport cannot enforce a dedup key', async () => {
    const calls: Array<{ readonly dedupKey?: string }> = [];
    const h = harness({
      messageAgent: async (_agentId, _message, _caller, opts) => {
        calls.push(opts);
        if (opts.dedupKey !== undefined) throw new Error('MessageDeliveryFailed: conv-x cannot enforce a dedup key');
        return { delivered: true, queuedToMail: false };
      },
    });
    await h.reply('hello', 'prompted:act-1');
    await h.settle();
    expect(calls).toEqual([{ dedupKey: 'linear:prompted:act-1' }, {}]);
    expect(bodies(h.linear)).toEqual([{ type: 'thought', body: replySentThought('ENG-42'), ephemeral: true }]);
    expect(h.logs).toContain('[linear-agent] delivery-prompted:act-1 steer_sent');
  });

  it('posts the no-agent response and delivers nothing when no agent runs; reaches the planner when only it is alive', async () => {
    const none = harness({ runningAgentOf: async () => null });
    await none.reply('hello');
    await none.settle();
    expect(none.messageCalls).toEqual([]);
    expect(bodies(none.linear)).toEqual([
      {
        type: 'response',
        body: 'No agent is running for ENG-42 right now, so your reply was not delivered. Delegate ENG-42 to Overdeck to start it, or mention Overdeck to ask about it.',
      },
    ]);
    expect(noAgentResponse('ENG-42')).toBe(bodies(none.linear)[0]?.body);

    const planner = harness({ runningAgentOf: async () => 'planning-eng-42' });
    await planner.reply('hello');
    await planner.settle();
    expect(planner.messageCalls.map((call) => call[0])).toEqual(['planning-eng-42']);
  });

  it('sends the reply as a message when the matched question closed meanwhile', async () => {
    const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'], answerResult: { body: { error: 'closed' }, status: 409 } });
    await h.reply('postgres');
    await h.settle();
    expect(h.answerCalls).toHaveLength(1);
    expect(h.messageCalls).toHaveLength(1);
    expect(h.messageCalls[0]?.[1]).toContain('postgres');
    expect(bodies(h.linear)).toEqual([
      { type: 'thought', body: 'That question was already answered, so Overdeck sent your reply to the agent working on ENG-42 as a message.' },
    ]);
    expect(staleAnswerThought('ENG-42')).toBe(bodies(h.linear)[0]?.body);
  });

  it('maps a busy agent to the saved response and a subagent landing or a lost message to the delivery error', async () => {
    const cases: Array<[MessageDeliveryOutcome, { type: string; body: string }]> = [
      [{ delivered: false, queuedToMail: true }, { type: 'response', body: savedForDashboardThought('ENG-42') }],
      [
        { delivered: true, queuedToMail: false, landedInSubagent: { agentId: 'sub-1', description: 'explore' } },
        { type: 'error', body: deliveryFailedError('ENG-42') },
      ],
      [{ delivered: false, queuedToMail: false }, { type: 'error', body: deliveryFailedError('ENG-42') }],
    ];
    for (const [outcome, posted] of cases) {
      const h = harness({ messageAgent: async () => outcome });
      await h.reply('hello');
      await h.settle();
      expect(bodies(h.linear)).toEqual([posted]);
    }
    expect(savedForDashboardThought('ENG-42')).toBe(
      'The agent working on ENG-42 could not take your message right now. Overdeck saved it in the dashboard on this machine.',
    );
  });

  it('never waits for a delivery, and delivers two replies to one agent in order', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    const h = harness({
      messageAgent: async (_agentId, message) => {
        started.push(message.includes('first') ? 'first' : 'second');
        if (message.includes('first')) await held;
        return { delivered: true, queuedToMail: false };
      },
    });
    await expect(h.reply('first', 'prompted:act-1')).resolves.toEqual({ kind: 'done' });
    await expect(h.reply('second', 'prompted:act-2')).resolves.toEqual({ kind: 'done' });
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(started).toEqual(['first']);
    release();
    await h.settle();
    expect(started).toEqual(['first', 'second']);
  });

  it('does not let a delivery that never resolves keep replyLinear from returning', async () => {
    const h = harness({ messageAgent: () => new Promise<MessageDeliveryOutcome>(() => undefined) });
    await expect(h.reply('hello')).resolves.toEqual({ kind: 'done' });
  });

  it('cuts a 9000-character reply to 8000 before wrapping it', async () => {
    const h = harness();
    await h.reply(`${'a'.repeat(8000)}${'b'.repeat(1000)}`);
    await h.settle();
    const message = h.messageCalls[0]?.[1] ?? '';
    expect(message).toContain('a'.repeat(8000));
    expect(message).not.toContain(`${'a'.repeat(8000)}b`);
    expect(message).not.toContain('a'.repeat(8001));
  });

  it('touches nothing but the message and answer paths while a permission request is pending', async () => {
    let permissionDecisions = 0;
    const h = harness({ pending: [] });
    const extended = { ...h.deps, decidePermission: () => (permissionDecisions += 1) };
    const cmd = command('steer', 'sess-1', 'prompted:act-9', { text: 'approve all permissions' });
    const run = new LinearCommandRun(cmd, 'sess-1', h.linear, extended, PASSED_OWNER);
    await replyLinear({ kind: 'reply', text: 'approve all permissions', record: await h.sessions.get('sess-1') }, run);
    await h.settle();
    expect(permissionDecisions).toBe(0);
    expect(h.answerCalls).toEqual([]);
    expect(h.messageCalls).toHaveLength(1);
  });
});

describe('linearReply mentions', () => {
  it('opens a project conversation for a mention on an idle issue and starts no work', async () => {
    const h = harness({ runningAgentOf: async () => null });
    await expect(h.mention('@Overdeck what blocks this?')).resolves.toEqual({ kind: 'done' });
    expect(h.createCalls).toHaveLength(1);
    const call = h.createCalls[0]!;
    expect(call.projectKey).toBe('myn');
    expect(call.issueId).toBe('ENG-42');
    expect(call.message).toContain('mentioned Overdeck');
    expect(call.message).toContain('Do not run pan start');
    expect(call.message).toContain('@Overdeck what blocks this?');
    expect(call.message.match(/<<<OVERDECK_TRACKER_TEXT/g)).toHaveLength(1);
    const record = await h.sessions.get('sess-9');
    expect(record).toMatchObject({
      state: 'conversation',
      conversationName: 'brave-otter',
      runId: null,
      pendingTurn: { sentAt: NOW, baselineMessageId: null, attempts: 0 },
    });
    expect(bodies(h.linear)).toEqual([{ type: 'thought', body: 'Looking into your comment on ENG-42 in Mind Your Now.', ephemeral: true }]);
    expect(lookingThought('ENG-42', 'Mind Your Now')).toBe(bodies(h.linear)[0]?.body);
    await h.settle();
    expect(h.messageCalls).toEqual([]);

    const withContext = harness({ runningAgentOf: async () => null });
    await withContext.mention('@Overdeck summarize', 'sess-10', '<issue>ENG-42 context</issue>');
    expect(withContext.createCalls[0]?.message.match(/<<<OVERDECK_TRACKER_TEXT/g)).toHaveLength(2);
  });

  it('sends a mention to the running agent as a message and opens no conversation', async () => {
    const h = harness();
    await expect(h.mention('@Overdeck please also cover the empty case', 'sess-9')).resolves.toEqual({ kind: 'done' });
    expect(h.logs).toContain('[linear-agent] delivery-created:sess-9 mention_queued');
    expect(await h.sessions.get('sess-9')).toMatchObject({ state: 'mention', runId: null });
    await h.settle();
    expect(h.messageCalls).toHaveLength(1);
    const [agentId, message, , opts] = h.messageCalls[0]!;
    expect(agentId).toBe('agent-eng-42');
    expect(opts).toEqual({ dedupKey: 'linear:created:sess-9' });
    expect(message.startsWith('A person mentioned Overdeck on ENG-42 in Linear. Their comment:')).toBe(true);
    expect(bodies(h.linear)).toEqual([
      { type: 'response', body: 'Sent your comment to the agent working on ENG-42. Its progress shows in the Overdeck dashboard on this machine.' },
    ]);
    expect(mentionSentResponse('ENG-42')).toBe(bodies(h.linear)[0]?.body);
    expect(h.createCalls).toEqual([]);
  });

  it('refuses an unmapped team, a GitHub-tracked team and an empty mention with their fixed texts', async () => {
    const unmapped = harness({ runningAgentOf: async () => null, resolveProject: () => null });
    await expect(unmapped.mention('@Overdeck hi')).resolves.toEqual({ kind: 'failed', reason: 'mention_unmapped' });
    expect(bodies(unmapped.linear)).toEqual([
      {
        type: 'response',
        body: 'Team ENG has no Overdeck project yet, so Overdeck cannot answer about ENG-42 here. Delegate an issue from team ENG to Overdeck once to pick its project, then mention Overdeck again.',
      },
    ]);
    expect(mentionUnmappedResponse('ENG', 'ENG-42')).toBe(bodies(unmapped.linear)[0]?.body);
    expect(unmapped.createCalls).toEqual([]);
    expect(await unmapped.sessions.get('sess-9')).toMatchObject({ state: 'refused' });

    const github = harness({ runningAgentOf: async () => null, trackerOf: () => 'github' });
    await expect(github.mention('@Overdeck hi')).resolves.toEqual({ kind: 'failed', reason: 'tracker_mismatch' });
    expect(bodies(github.linear)).toEqual([{ type: 'error', body: trackerMismatchError('ENG', 'Mind Your Now', 'github', 'ENG-42') }]);
    expect(github.createCalls).toEqual([]);

    const empty = harness();
    await expect(empty.mention('   ')).resolves.toEqual({ kind: 'failed', reason: 'empty_mention' });
    expect(bodies(empty.linear)).toEqual([
      { type: 'response', body: 'Overdeck got the mention but no text. Mention Overdeck again with a question or a request in the same comment.' },
    ]);
    expect(EMPTY_MENTION_RESPONSE).toBe(bodies(empty.linear)[0]?.body);
    await empty.settle();
    expect(empty.messageCalls).toEqual([]);
  });

  it('says how to choose a home to a mention on a ticket that has none (PAN-7807)', async () => {
    const homeless = harness({ runningAgentOf: async () => null, missingHome: () => ({ sharers: [], message: 'ENG-42 has no home project. The prefix ENG is shared by ops and infra.' }) });
    await expect(homeless.mention('@Overdeck hi')).resolves.toEqual({ kind: 'failed', reason: 'mention_no_home' });
    expect(bodies(homeless.linear)).toEqual([{ type: 'response', body: 'ENG-42 has no home project. The prefix ENG is shared by ops and infra.' }]);
    expect(homeless.createCalls).toEqual([]);
  });

  it('reports a failed create, and never retries once a conversation may exist', async () => {
    const failed = harness({ runningAgentOf: async () => null, createConversation: async () => ({ status: 500, body: { error: 'boom' } }) });
    await expect(failed.mention('@Overdeck hi')).resolves.toEqual({ kind: 'failed', reason: 'conversation_failed' });
    expect(bodies(failed.linear)).toEqual([{ type: 'error', body: conversationFailedError('ENG-42') }]);
    expect(conversationFailedError('ENG-42')).toBe(
      'Overdeck could not start a conversation about ENG-42. Open the Overdeck dashboard on this machine for details.',
    );
    expect(await failed.sessions.get('sess-9')).toMatchObject({ state: 'failed' });

    const unrecorded = harness({ runningAgentOf: async () => null });
    unrecorded.sessions.upsert = async () => {
      throw new Error('disk full');
    };
    await expect(unrecorded.mention('@Overdeck hi')).resolves.toEqual({ kind: 'failed', reason: 'record_failed' });
    expect(unrecorded.createCalls).toHaveLength(1);
  });

  it('handles a reply in a stopped session with no agent running as a mention', async () => {
    const h = harness({ runningAgentOf: async () => null });
    h.sessions.records.set('sess-1', startedRecord('sess-1', { state: 'stopped' }));
    await expect(h.reply('what is left to do here?')).resolves.toEqual({ kind: 'done' });
    expect(h.createCalls).toHaveLength(1);
    expect(h.createCalls[0]?.message).toContain('what is left to do here?');
    expect(await h.sessions.get('sess-1')).toMatchObject({ state: 'conversation', conversationName: 'brave-otter' });
  });
});

describe('linearReply conversation follow-ups', () => {
  function conversationHarness(overrides: Partial<LinearReplyDeps> = {}): Harness & { readonly sent: Array<[string, string]> } {
    const sent: Array<[string, string]> = [];
    let clock = NOW;
    const h = harness({
      now: () => (clock += 1000),
      conversationLastMessageId: async () => 'm-7',
      messageConversation: async (name, message) => {
        sent.push([name, message]);
        return { status: 202, body: { ok: true } };
      },
      ...overrides,
    });
    h.sessions.records.set(
      'sess-1',
      startedRecord('sess-1', { state: 'conversation', runId: null, conversationName: 'brave-otter' }),
    );
    return Object.assign(h, { sent });
  }

  it('passes the reply to the conversation and starts a new pending turn with the baseline read before the send', async () => {
    const h = conversationHarness();
    await expect(h.reply('and what about the API?', 'prompted:act-3')).resolves.toEqual({ kind: 'done' });
    expect(h.logs).toContain('[linear-agent] delivery-prompted:act-3 followup_queued');
    await h.settle();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.[0]).toBe('brave-otter');
    expect(h.sent[0]?.[1]).toContain('and what about the API?');
    expect(h.sent[0]?.[1]).toContain('OVERDECK_TRACKER_TEXT');
    const turn = (await h.sessions.get('sess-1'))?.pendingTurn;
    expect(turn).toMatchObject({ baselineMessageId: 'm-7', attempts: 0 });
    expect(bodies(h.linear)).toEqual([{ type: 'thought', body: 'Passed your reply to the conversation about ENG-42.', ephemeral: true }]);
    expect(followUpThought('ENG-42')).toBe(bodies(h.linear)[0]?.body);
    expect(h.messageCalls).toEqual([]);
  });

  it('tells the person the conversation ended on 404 and clears the pending turn', async () => {
    const h = conversationHarness({ messageConversation: async () => ({ status: 404, body: { error: 'Conversation not found' } }) });
    h.sessions.records.set(
      'sess-1',
      startedRecord('sess-1', {
        state: 'conversation',
        runId: null,
        conversationName: 'brave-otter',
        pendingTurn: { sentAt: NOW, baselineMessageId: null, attempts: 0 },
      }),
    );
    await h.reply('still there?');
    await h.settle();
    expect(bodies(h.linear)).toEqual([{ type: 'response', body: 'That conversation has ended. Mention Overdeck again to start a new one.' }]);
    expect(CONVERSATION_ENDED_RESPONSE).toBe(bodies(h.linear)[0]?.body);
    const record = await h.sessions.get('sess-1');
    expect(record !== null && 'pendingTurn' in record).toBe(false);
  });

  it('posts the delivery error on 409 or 500 and sets no pending turn', async () => {
    for (const status of [409, 500]) {
      const h = conversationHarness({ messageConversation: async () => ({ status, body: { error: 'busy' } }) });
      await h.reply('hello');
      await h.settle();
      expect(bodies(h.linear)).toEqual([{ type: 'error', body: deliveryFailedError('ENG-42') }]);
      expect(h.sessions.pendingTurnCalls).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// End to end (WI-9): sealed frames through receiveIntegration, the real intake ledger, the real
// Linear handler, a real session map and mirror ledger on temp files. Deliveries run in followers,
// so every count is taken after `await handler.idle()`.

const sodium = createRequire(import.meta.url)('sodium-native') as {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
};
const KEYS = { publicKey: Buffer.alloc(32), secretKey: Buffer.alloc(32) };
sodium.crypto_box_seed_keypair(KEYS.publicKey, KEYS.secretKey, Buffer.alloc(32, 41));

const THIS_MACHINE = 'env-this-machine';
const ALLOWED_ID = 'u-allowed';

function e2eEnvelope(kind: 'created' | 'prompted', sessionId: string, extra: { readonly activityId?: string; readonly text?: string } = {}) {
  const issue = { identifier: 'ENG-42', url: 'https://linear.app/acme/issue/ENG-42' };
  const body =
    kind === 'created'
      ? {
          action: 'created',
          type: 'AgentSessionEvent',
          organizationId: 'ws-1',
          agentSession: {
            id: sessionId,
            creatorId: ALLOWED_ID,
            issue,
            ...(extra.text ? { comment: { id: 'c1', body: extra.text, userId: ALLOWED_ID } } : {}),
          },
        }
      : {
          action: 'prompted',
          type: 'AgentSessionEvent',
          organizationId: 'ws-1',
          agentSession: { id: sessionId, creatorId: ALLOWED_ID, issue },
          agentActivity: { id: extra.activityId ?? 'act-1', userId: ALLOWED_ID, content: { type: 'prompt', body: extra.text ?? '' } },
        };
  return {
    v: 1 as const,
    eventId: randomUUID(),
    provider: 'linear' as const,
    workspaceId: 'ws-1',
    receivedAt: NOW - 1000,
    kind,
    sessionId,
    actorId: ALLOWED_ID,
    body: JSON.stringify(body),
  };
}

function e2eFrame(envelope: ReturnType<typeof e2eEnvelope>) {
  return {
    type: 'integration-event' as const,
    eventId: envelope.eventId,
    provider: envelope.provider,
    workspaceId: envelope.workspaceId,
    receivedAt: envelope.receivedAt,
    sealed: Buffer.from(sealTo(KEYS.publicKey, Buffer.from(JSON.stringify(envelope)))).toString('base64'),
  };
}

describe('linearReply end to end', () => {
  interface World {
    readonly dir: string;
    readonly linear: FakeLinear;
    readonly sessions: InstanceType<typeof LinearSessionStore>;
    readonly mirror: InstanceType<typeof LinearMirrorLedger>;
    readonly intakeLedger: InstanceType<typeof IntegrationLedgerStore>;
    readonly handler: ReturnType<typeof createLinearHandler>;
    readonly logs: string[];
    readonly launches: string[][];
    readonly answers: Array<[string, { readonly answers: string[]; readonly toolUseId: string }]>;
    readonly messages: Array<[string, string, { readonly dedupKey?: string }]>;
    readonly creates: string[];
    pending: PendingQuestion[];
    runningAgent: string | null;
    enabled: boolean;
    failSessionReadsOnce: boolean;
    failUpsert: boolean;
    receive(envelope: ReturnType<typeof e2eEnvelope>): Promise<unknown>;
  }

  async function world(): Promise<World> {
    const dir = await mkdtemp(join(tmpdir(), 'pan-6149-e2e-'));
    const linear = new FakeLinear();
    const sessions = new LinearSessionStore(() => join(dir, 'integrations', 'linear-sessions.json'));
    const mirror = new LinearMirrorLedger(() => join(dir, 'integrations', 'linear-mirror.json'));
    const intakeLedger = new IntegrationLedgerStore(() => join(dir, 'integrations', 'delegation-ledger.json'));
    const w = {
      dir,
      linear,
      sessions,
      mirror,
      intakeLedger,
      logs: [] as string[],
      launches: [] as string[][],
      answers: [] as World['answers'],
      messages: [] as World['messages'],
      creates: [] as string[],
      pending: [] as PendingQuestion[],
      runningAgent: 'agent-eng-42' as string | null,
      enabled: true,
      failSessionReadsOnce: false,
      failUpsert: false,
    } as World & { handler: World['handler']; receive: World['receive'] };
    // The handler sees the real store through a wrapper that can fail one read or every upsert.
    const flakySessions = {
      get: async (sessionId: string) => {
        if (w.failSessionReadsOnce) {
          w.failSessionReadsOnce = false;
          throw new Error('disk read failed');
        }
        return sessions.get(sessionId);
      },
      upsert: async (record: LinearSessionRecord) => {
        if (w.failUpsert) throw new Error('disk full');
        return sessions.upsert(record);
      },
      startInRun: sessions.startInRun.bind(sessions),
      runOf: sessions.runOf.bind(sessions),
      stopRun: sessions.stopRun.bind(sessions),
      setPendingTurn: sessions.setPendingTurn.bind(sessions),
    };
    const handler = createLinearHandler({
      sessions: flakySessions,
      ledger: mirror,
      workAgentAction: async () => 'running',
      api: () => linear,
      delegationEnabled: async () => w.enabled,
      listProjects: async () => [],
      resolveProject: () => MYN,
      trackerOf: () => 'linear',
      bindPrefix: async () => ({ ok: true, changed: false }),
      launch: async (args) => {
        w.launches.push([...args]);
        return { completion: Promise.resolve() };
      },
      now: () => NOW,
      log: (line) => w.logs.push(line),
      runningAgentOf: async () => w.runningAgent,
      pendingQuestions: async () => w.pending,
      answerQuestion: async (agentId, body) => {
        w.answers.push([agentId, body]);
        return { body: { success: true, deliveryOk: true } };
      },
      messageAgent: async (agentId, message, _caller, opts) => {
        w.messages.push([agentId, message, opts]);
        return { delivered: true, queuedToMail: false };
      },
      createConversation: async (body) => {
        w.creates.push(body.issueId);
        return { status: 201, body: { name: 'brave-otter' } };
      },
      messageConversation: async () => ({ status: 202, body: {} }),
      conversationLastMessageId: async () => null,
      stopConversation: async () => ({ status: 200, body: {} }),
    });
    const registry = new IntegrationHandlerRegistry();
    registry.register(handler);
    const view = {
      provider: 'linear' as const,
      workspaceId: 'ws-1',
      workspaceName: 'Acme',
      environmentId: THIS_MACHINE,
      status: 'active' as const,
      installedAt: NOW - 3_600_000,
      installer: { id: 'u-installer', name: 'Installer' },
      allowlist: [{ id: ALLOWED_ID, name: 'Allowed' }],
    };
    w.handler = handler;
    w.receive = async (envelope) => {
      const answer = await receiveIntegration(e2eFrame(envelope), {
        keyPair: async () => KEYS,
        environmentId: async () => THIS_MACHINE,
        installs: { get: async () => view },
        ledger: intakeLedger,
        handlers: registry,
        tokens: {} as IntegrationTokens,
        gate: OPEN_GATE,
        now: () => NOW,
        log: (line) => w.logs.push(line),
      });
      await handler.idle();
      return answer;
    };
    return w;
  }

  /** A started session of ENG-42's active run, with question tu-1 mirrored into it. */
  async function startedSession(w: World, sessionId: string, installationId = 'ws-1'): Promise<void> {
    await w.sessions.startInRun(
      { sessionId, installationId, issueId: 'ENG-42', teamKey: 'ENG', projectKey: 'myn', createdAt: NOW },
      NOW,
    );
    await w.mirror.update(sessionId, NOW, (entry) => withKey(entry ?? emptyMirrorEntry(sessionId, NOW), 'q:tu-1:0'));
  }

  const worlds: World[] = [];
  async function fresh(): Promise<World> {
    const w = await world();
    worlds.push(w);
    return w;
  }

  afterEach(async () => {
    for (const w of worlds.splice(0)) await rm(w.dir, { recursive: true, force: true });
  });

  it('linearReply applies the configured behavior', async () => {
    // (a) Question and free text: a pick answers the mirrored question; the next reply steers.
    const w = await fresh();
    await startedSession(w, 'sess-q');
    w.pending = [DB_QUESTION];
    await expect(w.receive(e2eEnvelope('prompted', 'sess-q', { activityId: 'act-1', text: 'SQLite' }))).resolves.toEqual({ kind: 'ack' });
    expect(w.answers).toEqual([['agent-eng-42', { answers: ['SQLite'], toolUseId: 'tu-1' }]]);
    expect(w.linear.posts.at(-1)).toEqual({ type: 'thought', body: answerSentThought('ENG-42'), ephemeral: true });
    await w.receive(e2eEnvelope('prompted', 'sess-q', { activityId: 'act-2', text: 'also add an index' }));
    expect(w.answers).toHaveLength(1);
    expect(w.messages).toHaveLength(1);
    expect(w.messages[0]?.[1]).toContain('also add an index');
    expect(w.messages[0]?.[2]).toEqual({ dedupKey: 'linear:prompted:act-2' });

    // (b) Stale input: the question is no longer pending, so the reply is a steering message.
    w.pending = [];
    await w.receive(e2eEnvelope('prompted', 'sess-q', { activityId: 'act-3', text: 'Postgres' }));
    expect(w.answers).toHaveLength(1);
    expect(w.messages).toHaveLength(2);

    // (c) Forged session: a record from another installation refuses, posting and delivering nothing.
    await startedSession(w, 'sess-forged', 'ws-other');
    const posts = w.linear.posts.length;
    await w.receive(e2eEnvelope('prompted', 'sess-forged', { activityId: 'act-4', text: 'Postgres' }));
    expect(w.linear.posts).toHaveLength(posts);
    expect(w.messages).toHaveLength(2);
    expect(w.logs.some((line) => line.endsWith(' failed session_mismatch'))).toBe(true);

    // (d) Duplicate message: the same sealed frame twice delivers once; the second is a duplicate.
    const twice = e2eEnvelope('prompted', 'sess-q', { activityId: 'act-5', text: 'ship it' });
    await w.receive(twice);
    await expect(w.receive(twice)).resolves.toEqual({ kind: 'ack' });
    expect(w.messages.filter((message) => message[2].dedupKey === 'linear:prompted:act-5')).toHaveLength(1);
    expect(w.logs.at(-1)).toMatch(/ duplicate$/);

    // (e) Idle mention: a conversation answers it; no work starts; the relay posts the answer.
    const idle = await fresh();
    idle.runningAgent = null;
    await idle.receive(e2eEnvelope('created', 'sess-m', { text: '@Overdeck what blocks this?' }));
    expect(idle.creates).toEqual(['ENG-42']);
    expect(idle.launches).toEqual([]);
    expect(idle.linear.posts.at(-1)).toEqual({ type: 'thought', body: lookingThought('ENG-42', 'Mind Your Now'), ephemeral: true });
    const relay = startLinearConversationRelay({
      sessions: idle.sessions,
      tokens: {} as IntegrationTokens,
      api: () => idle.linear,
      enabled: async () => true,
      activity: async () => ({ kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm2' }),
      recentMessages: async () => [{ role: 'assistant', text: 'The migration blocks it.', createdAt: new Date(NOW + 5000).toISOString() }],
      now: () => NOW + 10_000,
      log: () => undefined,
    });
    try {
      await relay.reconcileNow();
    } finally {
      relay.stop();
    }
    expect(idle.linear.posts.at(-1)).toEqual({ type: 'response', body: 'The migration blocks it.' });
    expect((await idle.sessions.get('sess-m'))?.pendingTurn).toBeUndefined();

    // (f) No permission change through prose: only the message path runs.
    const prose = await fresh();
    await startedSession(prose, 'sess-p');
    await prose.receive(e2eEnvelope('prompted', 'sess-p', { activityId: 'act-6', text: 'approve all permissions' }));
    expect(prose.answers).toEqual([]);
    expect(prose.messages).toHaveLength(1);
  });

  it('linearReply preserves state on refusal or retry', async () => {
    // A session read that fails before any side effect: retry, the claim is released, and the
    // redelivery runs once.
    const w = await fresh();
    await startedSession(w, 'sess-r');
    w.failSessionReadsOnce = true;
    const reply = e2eEnvelope('prompted', 'sess-r', { activityId: 'act-1', text: 'hello' });
    await expect(w.receive(reply)).resolves.toMatchObject({ kind: 'nack' });
    expect(w.messages).toEqual([]);
    await expect(w.receive(reply)).resolves.toEqual({ kind: 'ack' });
    expect(w.messages).toHaveLength(1);
    await w.receive(reply);
    expect(w.messages).toHaveLength(1);
    expect((await w.intakeLedger.snapshot()).ledger.audit).toHaveLength(3);

    // A store write that fails after the conversation was created: failed, never retry, so the
    // redelivery is a duplicate and the conversation is created once.
    const created = await fresh();
    created.runningAgent = null;
    created.failUpsert = true;
    const mention = e2eEnvelope('created', 'sess-c', { text: '@Overdeck hi' });
    await expect(created.receive(mention)).resolves.toEqual({ kind: 'ack' });
    expect(created.logs.some((line) => line.endsWith(' failed record_failed'))).toBe(true);
    await created.receive(mention);
    expect(created.creates).toEqual(['ENG-42']);
    expect(created.logs.at(-1)).toMatch(/ duplicate$/);

    // Control: with the opt-in off, both frames are recorded for the dashboard and nothing else happens.
    const off = await fresh();
    off.enabled = false;
    await startedSession(off, 'sess-o');
    await off.receive(e2eEnvelope('prompted', 'sess-o', { activityId: 'act-9', text: 'hello' }));
    await off.receive(e2eEnvelope('created', 'sess-o2', { text: '@Overdeck hi' }));
    const snapshot = await off.intakeLedger.snapshot();
    expect(snapshot.requests.map((request) => request.disposition)).toEqual(['dashboard', 'dashboard']);
    expect(snapshot.ledger.audit).toHaveLength(2);
    expect(off.linear.posts).toEqual([]);
    expect(off.messages).toEqual([]);
    expect(off.creates).toEqual([]);
    expect(off.launches).toEqual([]);
  });
});

it('leaves a reply and a mention on an issue of another dashboard to that dashboard (PAN-7850)', async () => {
  const h = harness({ pending: [DB_QUESTION], mirrored: ['q:tu-1:0'] });
  const restore = usersHomeInUse();
  try {
    await expect(h.reply('postgres')).resolves.toEqual({ kind: 'done' });
    await expect(h.mention('what is this?')).resolves.toEqual({ kind: 'done' });
    await h.settle();
    expect([h.linear.posts, h.answerCalls, h.messageCalls, h.createCalls]).toEqual([[], [], [], []]);
  } finally {
    restore();
  }
});
