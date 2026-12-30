/**
 * PAN-6520 D-7(b), D-11: the host operator's answer route on a shared project passes the claim door, and the team
 * paths answer exactly (no first-question fallback, a failed delivery is 502). Projects that are not shared keep
 * the main path. Delivery and pending questions are mocked; the factory-queue doors are injected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import type { WorkOwner, WorkOwnershipRecord } from '../../../../lib/teams/work-ownership.js';
import type { FactoryQueueDeps } from '../../services/factory-queue.js';

const mocks = vi.hoisted(() => ({
  deliverAgentMessage: vi.fn(),
  getAgentState: vi.fn(),
  getAgentPendingQuestions: vi.fn(),
}));

vi.mock('../../../../lib/pipeline-notifier.js', () => ({ notifyPipeline: vi.fn() }));
vi.mock('../../../../lib/deft/issue-pipeline.js', () => ({ isDeftPipelineIssue: async () => false }));
vi.mock('../../../../lib/agents/delivery.js', () => ({ deliverAgentMessage: mocks.deliverAgentMessage }));
vi.mock('../../../../lib/agents.js', () => ({
  deliverAgentMessage: mocks.deliverAgentMessage,
  deliverAgentPermissionDecision: vi.fn(),
  getAgentRuntimeState: vi.fn(),
  getAgentState: mocks.getAgentState,
}));
vi.mock('../agents/shared.js', () => ({
  constantTimeTokenEqual: vi.fn(),
  getAgentPendingQuestions: mocks.getAgentPendingQuestions,
  readJsonBody: vi.fn(),
}));

const { answerQuestionForOperator, handlePostAgentAnswerQuestion } = await import('../agents/permissions.js');
const { _resetFactoryQueueForTests } = await import('../../services/factory-queue.js');

const AGENT = 'agent-pan-1';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG = '11111111-1111-4111-8111-111111111111';

function question(toolId: string, text = 'Apply the migration now?'): PendingQuestion {
  return { toolId, timestamp: '2026-12-14T08:00:00.000Z', questions: [{ question: text, header: 'Migration', multiSelect: false, options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }] }] };
}

interface World {
  shared: boolean;
  peer: boolean;
  corrupt: boolean;
  store: Map<string, WorkOwnershipRecord>;
  audit: TeamAuditEntry[];
  updates: number;
}
let world: World;

function deps(): FactoryQueueDeps {
  const w = world;
  let chain: Promise<unknown> = Promise.resolve();
  const effectiveRole = () => ({ fresh: true as const, linked: true, role: 'editor' as const });
  return {
    accessDeps: () => ({ effectiveRole, projectExists: () => true, issueProject: () => 'alpha', agentIssue: () => 'PAN-1' }),
    membership: () => ({ effectiveRole, isFresh: () => true, loginOf: () => 'octo-a', refreshNow: async () => undefined, invalidate: () => undefined, stop: () => undefined }),
    liveMemberRecords: () => [{ id: 'rec-a', memberUserId: USER_A, orgId: ORG }],
    readTeamLinks: async (): Promise<Record<string, TeamLink>> => (w.shared ? { alpha: { orgId: ORG, projectId: 'p', linkedAt: '2026-12-01T00:00:00.000Z' } } : {}),
    hostLogin: async () => 'host-op',
    openIssues: () => [],
    issueProject: () => 'alpha',
    listAgents: () => [],
    agentState: (agentId) => (agentId === AGENT ? ({ id: AGENT, issueId: 'PAN-1', role: 'work', status: 'running' } as AgentState) : null),
    pendingQuestions: (agentId) => mocks.getAgentPendingQuestions(agentId) as Promise<PendingQuestion[]>,
    readOwnership: async (_projectKey, issueId) => {
      if (w.corrupt) throw new Error('Cannot read team-ownership.json: unexpected shape');
      return w.store.get(issueId) ?? null;
    },
    readProjectOwnership: async () => Object.fromEntries(w.store),
    peekOwnership: (_projectKey, issueId) => w.store.get(issueId) ?? null,
    updateOwnership: <T>(_projectKey: string, issueId: string, decide: (current: WorkOwnershipRecord | null) => { next: { owner: WorkOwner | null } | null; result: T }) => {
      const run = chain.then(async () => {
        const current = w.store.get(issueId) ?? null;
        const { next, result } = decide(current);
        if (next) {
          w.updates += 1;
          w.store.set(issueId, { owner: next.owner, revision: (current?.revision ?? 0) + 1, updatedAt: 'now' });
        }
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
    appendTeamAudit: async (entry) => {
      w.audit.push(entry);
    },
    now: () => Date.now(),
    isPeer: () => w.peer,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  _resetFactoryQueueForTests();
  world = { shared: true, peer: false, corrupt: false, store: new Map(), audit: [], updates: 0 };
  mocks.getAgentState.mockReturnValue({ id: AGENT, issueId: 'PAN-1' });
  mocks.getAgentPendingQuestions.mockResolvedValue([question('toolu_1', 'First?'), question('toolu_2', 'Second?')]);
  mocks.deliverAgentMessage.mockResolvedValue({ ok: true, path: 'tmux' });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('handlePostAgentAnswerQuestion exactToolUseId (PAN-6520 D-11)', () => {
  // AC operator-gate.ac1
  it('with the option, an unmatched toolUseId is decision-closed and a failed delivery is delivery-failed', async () => {
    const closed = await handlePostAgentAnswerQuestion(AGENT, { answers: ['Yes'], toolUseId: 'toolu_gone' }, { exactToolUseId: true });
    expect(closed).toEqual({ status: 409, body: { error: 'This decision was already answered or withdrawn', code: 'decision-closed' } });
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();

    mocks.deliverAgentMessage.mockResolvedValue({ ok: false, failure: 'pane gone' });
    const failed = await handlePostAgentAnswerQuestion(AGENT, { answers: ['Yes'], toolUseId: 'toolu_2' }, { exactToolUseId: true });
    expect(failed).toEqual({ status: 502, body: { error: 'pane gone', code: 'delivery-failed' } });
  });

  // AC operator-gate.ac1
  it('without the option, both cases behave as on main', async () => {
    const fallback = await handlePostAgentAnswerQuestion(AGENT, { answers: ['Yes'], toolUseId: 'toolu_gone' });
    expect(fallback).toEqual({ body: { success: true, agentId: AGENT, delivered: 1, deliveryOk: true } });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(AGENT, expect.stringContaining('Q: First?'), 'ask-user-question-answer');

    mocks.deliverAgentMessage.mockResolvedValue({ ok: false, failure: 'pane gone' });
    const failed = await handlePostAgentAnswerQuestion(AGENT, { answers: ['Yes'], toolUseId: 'toolu_2' });
    expect(failed).toEqual({ body: { success: true, agentId: AGENT, delivered: 1, deliveryOk: false, failure: 'pane gone' } });
  });
});

describe('answerQuestionForOperator (PAN-6520 D-7b)', () => {
  // AC operator-gate.ac2
  it('a project that is not shared keeps the main path: one delivery of the original answer, no audit, no ownership write', async () => {
    world.shared = false;
    const reply = await answerQuestionForOperator(AGENT, { answers: ['No'], toolUseId: 'toolu_2' }, deps());
    expect(reply).toEqual({ body: { success: true, agentId: AGENT, delivered: 1, deliveryOk: true } });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledTimes(1);
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(AGENT, expect.stringContaining('Q: Second?\nA: No'), 'ask-user-question-answer');
    expect(world.audit).toEqual([]);
    expect(world.updates).toBe(0);
  });

  // PAN-6602 D-6: Slack answers the question its message showed, never the next one.
  it('exact: a gone question is decision-closed and the next one gets nothing', async () => {
    world.shared = false;
    mocks.getAgentPendingQuestions.mockResolvedValue([question('toolu_b', 'Second?')]);
    const reply = await answerQuestionForOperator(AGENT, { answers: ['Yes'], toolUseId: 'toolu_a' }, deps(), { exactToolUseId: true });
    expect(reply).toEqual({ status: 409, body: { error: 'This decision was already answered or withdrawn', code: 'decision-closed' } });
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  // AC operator-gate.ac3
  it('an unowned task on a shared project is claimed for the operator with intent, owner and outcome lines', async () => {
    const reply = await answerQuestionForOperator(AGENT, { answers: ['Yes'], toolUseId: 'toolu_2' }, deps());
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ success: true, ownership: { owner: { kind: 'operator', login: 'host-op' }, ownerRevision: 1 } });
    expect(world.store.get('PAN-1')).toMatchObject({ owner: { kind: 'operator' }, revision: 1 });
    expect(world.audit.map((line) => [line.action, line.outcome, line.actor.kind])).toEqual([
      ['queue.answer', 'pending', 'operator'],
      ['queue.owner', 'allowed', 'operator'],
      ['queue.answer', 'allowed', 'operator'],
    ]);
    expect(world.audit[0]).toMatchObject({ decisionId: 'toolu_2', path: `/api/agents/${AGENT}/answer-question` });
    expect(mocks.deliverAgentMessage).toHaveBeenCalledWith(AGENT, expect.stringContaining('Q: Second?'), 'ask-user-question-answer');
  });

  it('with no toolUseId the first pending question is the decision', async () => {
    const reply = await answerQuestionForOperator(AGENT, { answers: ['Yes'] }, deps());
    expect(reply.status).toBe(200);
    expect(world.audit[0]).toMatchObject({ decisionId: 'toolu_1' });
  });

  // AC operator-gate.ac4
  it('a task an active teammate owns answers 409 owned-by-other and delivers nothing', async () => {
    world.store.set('PAN-1', { owner: { kind: 'member', userId: USER_A }, revision: 2, updatedAt: 'now' });
    const reply = await answerQuestionForOperator(AGENT, { answers: ['Yes'], toolUseId: 'toolu_1' }, deps());
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({ code: 'owned-by-other' });
    expect(String(reply.body['error'])).toMatch(/^Owned by octo-a\./);
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
  });

  // AC operator-gate.ac5
  it('a peer process answers 503 team-primary-only and writes nothing; a corrupt ownership file answers 503 ownership-unavailable', async () => {
    world.peer = true;
    const peer = await answerQuestionForOperator(AGENT, { answers: ['Yes'], toolUseId: 'toolu_1' }, deps());
    expect(peer).toMatchObject({ status: 503, body: { code: 'team-primary-only', error: 'This project is shared with a team. Answer it from the primary dashboard.' } });
    expect(world.audit).toEqual([]);
    expect(world.updates).toBe(0);

    world.peer = false;
    world.corrupt = true;
    const corrupt = await answerQuestionForOperator(AGENT, { answers: ['Yes'], toolUseId: 'toolu_1' }, deps());
    expect(corrupt).toMatchObject({ status: 503, body: { code: 'ownership-unavailable' } });
    expect(mocks.deliverAgentMessage).not.toHaveBeenCalled();
    expect(world.updates).toBe(0);
  });
});
