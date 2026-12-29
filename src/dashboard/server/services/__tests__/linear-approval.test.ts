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

vi.mock('../approval-gate-facts.js', async (original) => ({ ...(await original<object>()), NOT_WAITING_YET: new Set() }));

import { type OverdeckTestDb, setupOverdeckTestDb, teardownOverdeckTestDb } from '../../../../../tests/helpers/overdeck-test-db.js';
import { testGate, type TestGate } from '../../../../../tests/helpers/test-approval-gate.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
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
    [posts, prompt, delegated, runningAgent, pending, messages, answers, events] = [[], '', false, null, [], [], [], 0];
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
      createConversation: async () => ({ status: 201, body: { name: 'brave-otter' } }),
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
  async function writes(writer: typeof MIA, action: 'start' | 'steer', text: string): Promise<'ran' | 'waits'> {
    events += 1;
    clock += 1000;
    prompt = text;
    const command = {
      v: 1, provider: 'linear', installationId: 'ws-1', event: { id: `prompted:${events}`, deliveryId: `d-${events}`, receivedAt: NOW }, actorId: writer.id,
      project: null, subject: { tracker: 'linear', ref: 'ENG-42', url: null }, sessionId: 'sess-1', replyTo: { kind: 'linear-agent-session', sessionId: 'sess-1' }, action, text,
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
  const responses = (): string[] => posts.flatMap((post) => (post.type === 'response' ? [post.body] : []));

  it('holds the answer of an approved message', async () => {
    expect(await writes(MIA, 'start', 'what blocks this?')).toBe('waits');
    await approve({ answerFirst: true });
    const before = posts.length;
    await relay.reconcileNow();
    await relay.reconcileNow();
    await approval.gate.idle();

    expect((await approval.entries()).map(({ kind, text, answers: asked }) => [kind, text, asked])).toEqual([['answer', ANSWER, 'what blocks this?']]);
    expect(posts.slice(before)).toEqual([{ type: 'thought', body: 'The answer waits for Ed.' }]);
    expect((await sessions.get('sess-1'))?.pendingTurn).toBeUndefined();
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
    expect(posts).toContainEqual({ type: 'thought', body: replySentThought('ENG-42') });
  });

  it("a run that the owner opened stays the owner's when somebody else joins it", async () => {
    delegated = true;
    expect(await writes(OWNER, 'start', 'please fix')).toBe('ran');
    await writes(MIA, 'start', 'me too');
    await approve();
    expect(await sessions.runOf('ENG-42')).toMatchObject({ startedByOwner: true });
    expect(await approval.entries()).toEqual([]);
  });
});
