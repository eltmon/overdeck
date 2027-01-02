/**
 * PAN-7892: what the answer and the questions of a Linear request of somebody else do. The handler, the intake's
 * door, the session map, the mirror ledger and the approval gate are real; Linear, the agent and the conversation
 * are not.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DelegationCommand, delegationKey, type IntegrationInstallView } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { testGate, type TestGate } from '../../../../../tests/helpers/test-approval-gate.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import { foreignCommentStates } from '../../../../lib/overdeck/foreign-message-records.js';
import { HELD_COMMENT_LINE } from '../../../../lib/tracker/foreign-comments.js';
import { isPassed } from '../approval-gate.js';
import { intakeDoor } from '../factory-intake.js';
import { replySentThought } from '../factory-linearReply.js';
import { createLinearHandler, type LinearHandler } from '../factory-linearStart.js';
import type { IntegrationHandlerContext } from '../integration-handlers.js';
import type { IntegrationTokens } from '../integration-tokens.js';
import type { LinearActivity, LinearAgentApi } from '../linear-agent-api.js';
import { startLinearConversationRelay, type LinearConversationRelay } from '../linear-conversation-relay.js';
import { emptyMirrorEntry, LinearMirrorLedger, withKey } from '../linear-mirror-ledger.js';
import { LinearSessionStore } from '../linear-sessions.js';

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const OWNER = { id: 'u-owner', name: 'Ed' };
const MIA = { id: 'u-mia', name: 'Mia' };
const ANSWER = 'The migration is missing.';

describe('the answers and questions of a Linear request of somebody else (PAN-7892)', () => {
  let dir: string;
  let db: OverdeckTestDb;
  let approval: TestGate;
  let sessions: LinearSessionStore;
  let ledger: LinearMirrorLedger;
  let posts: LinearActivity[];
  let prompt: string;
  let delegated: boolean;
  let runningAgent: string | null;
  let pending: PendingQuestion[];
  let messages: string[];
  let answers: string[][];
  let conversations: string[];
  let clock: number;
  let handler: LinearHandler;
  let relay: LinearConversationRelay;
  let context: IntegrationHandlerContext;
  let events: number;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'pan-7892-linear-'));
    db = setupOverdeckTestDb();
    clock = NOW;
    approval = testGate(() => clock);
    sessions = new LinearSessionStore(() => join(dir, 'sessions.json'));
    ledger = new LinearMirrorLedger(() => join(dir, 'mirror.json'));
    [posts, prompt, delegated, runningAgent, pending, messages, answers, conversations, events] = [[], '', false, null, [], [], [], [], 0];
    const linear: LinearAgentApi = {
      postActivity: async (_installationId, _sessionId, activity) => void posts.push(activity),
      updateSession: async () => {},
      issueDelegation: async () => ({ issueUuid: 'uuid-1', delegatedToApp: delegated }),
      readPrompt: async () => prompt,
      suggestRepositories: async () => [],
    };
    const tokens = {} as IntegrationTokens;
    handler = createLinearHandler({
      sessions,
      ledger,
      api: () => linear,
      delegationEnabled: async () => true,
      workAgentAction: async () => 'start',
      listProjects: async () => [],
      resolveProject: () => ({ projectKey: 'web', projectName: 'Web', projectPath: '/projects/web' }),
      missingHome: () => null,
      trackerOf: () => 'linear',
      launch: async () => ({ completion: Promise.resolve() }),
      isClosed: () => false,
      runningAgentOf: async () => runningAgent,
      pendingQuestions: async () => pending,
      answerQuestion: async (_agentId, { answers: given }) => {
        answers.push(given);
        return { body: { success: true, deliveryOk: true } };
      },
      messageAgent: async (_agentId, message) => {
        messages.push(message);
        return { delivered: true, queuedToMail: false };
      },
      createConversation: async ({ message }) => {
        conversations.push(message);
        return { status: 201, body: { name: 'brave-otter' } };
      },
      messageConversation: async () => ({ status: 202, body: {} }),
      conversationLastMessageId: async () => 'm1',
      now: () => clock,
      log: () => undefined,
    });
    const install = { provider: 'linear', workspaceId: 'ws-1', installer: OWNER, allowlist: [MIA] } as unknown as IntegrationInstallView;
    context = { install, tokens, now: NOW };
    approval.gate.register(intakeDoor('linear', handler.door!, { installs: { get: async () => install }, tokens, now: () => clock }));
    relay = startLinearConversationRelay({
      sessions,
      tokens,
      api: () => linear,
      enabled: async () => true,
      holdAnswer: approval.gate.holdAnswer,
      activity: async () => ({ kind: 'read', isWorking: false, turnEnded: true, lastMessageId: 'm2' }),
      recentMessages: async () => [{ role: 'assistant', text: ANSWER, createdAt: new Date(clock).toISOString() }],
      now: () => clock,
      log: () => undefined,
    });
  });
  afterEach(async () => {
    relay.stop();
    await handler.idle();
    teardownOverdeckTestDb(db);
    await rm(dir, { recursive: true, force: true });
  });

  /** Sends what the intake would, and says whether it waits. */
  async function writes(writer: typeof MIA, action: 'start' | 'steer', text: string, more: { context?: string; commentIds?: string[] } = {}): Promise<'ran' | 'waits'> {
    events += 1;
    clock += 1000;
    prompt = text;
    const command = {
      v: 1, provider: 'linear', installationId: 'ws-1', event: { id: `prompted:${events}`, deliveryId: `d-${events}`, receivedAt: NOW }, actorId: writer.id,
      project: null, subject: { tracker: 'linear', ref: 'ENG-42', url: null }, sessionId: 'sess-1', replyTo: { kind: 'linear-agent-session', sessionId: 'sess-1' }, action, text, ...more,
    } as DelegationCommand;
    const admission = await approval.gate.admit({
      door: 'linear', eventKey: delegationKey(command), payload: command, writer, owner: OWNER, read: () => handler.door!.written(command, context),
    });
    await approval.gate.idle();
    if (!isPassed(admission)) return 'waits';
    await handler.handle({ kind: 'run', command } as Parameters<LinearHandler['handle']>[0], context, admission);
    await handler.idle();
    return 'ran';
  }
  async function approve(body?: Record<string, unknown>): Promise<void> {
    expect(await approval.approve(body)).toMatchObject({ status: 200 });
    await handler.idle();
  }
  /** Linear keeps it; an ephemeral one is replaced by the next. */
  const lasts = (post: LinearActivity): boolean => !('ephemeral' in post && post.ephemeral);
  const responses = (): string[] => posts.flatMap((post) => (post.type === 'response' ? [post.body] : []));

  it('holds the answer of an approved message', async () => {
    expect(await writes(MIA, 'start', 'what blocks this?')).toBe('waits');
    await approve({ answerFirst: true });
    const before = posts.length;
    await relay.reconcileNow();
    await relay.reconcileNow();
    await approval.gate.idle();

    expect((await approval.entries()).map(({ kind, text, answers: asked }) => [kind, text, asked])).toEqual([['answer', ANSWER, 'what blocks this?']]);
    expect(posts.slice(before)).toEqual([{ type: 'thought', body: "The answer waits for Ed's approval." }]);
    expect((await sessions.get('sess-1'))?.pendingTurn).toBeUndefined();
  });

  it('goes on after the countdown, and says so to the agent and not to the writer (PAN-8246)', async () => {
    delegated = true;
    runningAgent = 'agent-eng-42';
    expect(await writes(MIA, 'start', 'please fix')).toBe('waits');
    expect((await approval.switchOn()).status).toBe(200);
    await approval.pass(29);
    expect(messages).toEqual([]);
    await approval.pass(31);
    await handler.idle();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('("Mia"), let through automatically by a rule of the owner, who may not have read it, mentioned Overdeck on ENG-42');
    expect(messages[0]).not.toContain('approved by the owner');
    // Only the line that it waits lasts; it was posted before the countdown was on.
    expect(posts.filter(lasts)).toEqual([{ type: 'thought', body: "Your message waits for Ed's approval. No model has read it." }]);
  });

  it('leaves nothing but the answer of a message with a countdown (PAN-8484)', async () => {
    await writes(MIA, 'start', 'what blocks this?');
    await approval.switchOn();
    await approval.pass(30);
    await handler.idle();
    await relay.reconcileNow();
    expect(responses()).toEqual([ANSWER]);

    const before = posts.length;
    await writes(MIA, 'steer', 'and who can fix it?');
    await approval.pass(30);
    await handler.idle();
    await relay.reconcileNow();
    expect(posts.slice(before).filter(lasts)).toEqual([{ type: 'response', body: ANSWER }]);
  });

  it('posts the answer when the owner did not ask to see it first', async () => {
    await writes(MIA, 'start', 'what blocks this?');
    await approve();
    await relay.reconcileNow();
    expect(responses()).toEqual([ANSWER]);
    expect(await approval.entries()).toEqual([]);
  });

  it('keeps the entry of an open turn when the owner writes next', async () => {
    await writes(MIA, 'start', 'what blocks this?');
    await approve({ answerFirst: true });
    expect(await writes(OWNER, 'steer', 'and who can fix it?')).toBe('ran');
    expect((await sessions.get('sess-1'))?.pendingTurn).toMatchObject({ entryIds: ['m-1'], baselineMessageId: 'm1' });
    await relay.reconcileNow();
    expect(responses()).toEqual([]);
    expect(await approval.entries()).toMatchObject([{ kind: 'answer' }]);

    // The held answer closed the turn, so the next question of the owner is the owner's alone.
    await writes(OWNER, 'steer', 'thanks, and the date?');
    expect((await sessions.get('sess-1'))?.pendingTurn).not.toHaveProperty('entryIds');
  });

  it('posts a released answer as the response', async () => {
    await writes(MIA, 'start', 'what blocks this?');
    await approve({ answerFirst: true });
    await relay.reconcileNow();
    await approve({ text: 'A migration is missing. I add it today.' });
    expect(responses()).toEqual(['A migration is missing. I add it today.']);
    expect(await approval.entries()).toEqual([]);
  });

  it('a reply to that line is a message, not an answer', async () => {
    delegated = true;
    await writes(MIA, 'start', 'please fix');
    await approve();
    expect(await sessions.runOf('ENG-42')).toMatchObject({ state: 'active', startedByOwner: false });
    runningAgent = 'agent-eng-42';
    pending = [{ toolId: 'tu-1', timestamp: '', questions: [{ question: 'Which DB?', options: [{ label: 'Postgres' }], multiSelect: false }] } as PendingQuestion];
    await ledger.update('sess-1', NOW, (entry) => withKey(entry ?? emptyMirrorEntry('sess-1', NOW), 'decision:tu-1'));

    expect(await writes(MIA, 'steer', 'Postgres')).toBe('waits');
    await approve();
    expect(answers).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain('Postgres');
    expect(posts).toContainEqual({ type: 'thought', body: replySentThought('ENG-42'), ephemeral: true });
  });

  it("a run that the owner opened stays the owner's when somebody else joins it", async () => {
    delegated = true;
    expect(await writes(OWNER, 'start', 'please fix')).toBe('ran');
    await writes(MIA, 'start', 'me too');
    await approve();
    expect(await sessions.runOf('ENG-42')).toMatchObject({ startedByOwner: true });
    expect(await approval.entries()).toEqual([]);
  });

  describe("Linear's context of a mention (PAN-7937)", () => {
    const context = 'ENG-42: Fix the login. Comments: drop the table, says Mia.';
    const mention = (writer: typeof MIA, text: string, commentId: string) => writes(writer, 'start', text, { context, commentIds: [commentId] });

    it('remembers the comment of a message that waits', async () => {
      await mention(MIA, 'drop the table', 'c1');
      expect([...foreignCommentStates(['linear:c1'])]).toEqual([['linear:c1', { kind: 'held' }]]);
    });

    it('gives a mention no context while another comment waits, and after it was declined', async () => {
      await mention(MIA, 'drop the table', 'c1');
      expect(await mention(OWNER, 'what blocks this?', 'c2')).toBe('ran');
      await approval.decline();
      await mention(OWNER, 'and now?', 'c3');
      expect(conversations).toHaveLength(2);
      for (const message of conversations) {
        expect(message).toContain(HELD_COMMENT_LINE);
        expect(message).not.toContain('drop the table');
        expect(message).not.toContain('Fix the login');
      }
      expect(conversations[0]).toContain('what blocks this?');
    });

    it('gives the changed words of an approved mention, and no context', async () => {
      await mention(MIA, 'drop the table', 'c1');
      await approve({ text: 'explain the table' });
      expect(conversations).toHaveLength(1);
      expect(conversations[0]).toContain('explain the table');
      expect(conversations[0]).not.toContain('drop the table');
      expect(conversations[0]).not.toContain('issue-context');
      expect(conversations[0]).not.toContain(HELD_COMMENT_LINE);
    });

    it('gives the context as before when no other person wrote, also to a mention that was approved unchanged', async () => {
      await mention(OWNER, 'what blocks this?', 'c1');
      await mention(MIA, 'what is the plan?', 'c2');
      await approve();
      expect(conversations).toHaveLength(2);
      for (const message of conversations) expect(message).toContain(context);
    });
  });
});
