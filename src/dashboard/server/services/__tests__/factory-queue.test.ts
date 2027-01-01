/**
 * PAN-6520 factory-queue: the claim door (one answer per decision, compare-and-set claims), explicit ownership
 * transfers and the shared-queue projection. Every door is injected: the membership snapshot, member records, team
 * links, agents, pending questions, an in-memory serialized ownership store, an audit collector and the deliver
 * stub. No real file, network or agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedSharedPrefix } from '../../../../../tests/helpers/shared-prefix.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { WorkOwner, WorkOwnershipRecord } from '../../../../lib/teams/work-ownership.js';
import type { AccessRole, Principal } from '../../team-access.js';
import {
  ANSWERED_DECISION_TTL_MS,
  _resetFactoryQueueForTests,
  buildQueue,
  isQuestionRoutedToTeammate,
  liveFactoryQueueDeps,
  submitDecisionAnswer,
  teamDecisionRef,
  transferOwnership,
  type DecisionRef,
  type FactoryQueueDeps,
  type QueueBody,
} from '../factory-queue.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_V = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_O = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const USER_C = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const LOGINS: Record<string, string> = { [USER_A]: 'octo-a', [USER_B]: 'octo-b', [USER_V]: 'octo-viewer', [USER_O]: 'octo-owner', [USER_C]: 'octo-c' };

function member(userId: string): Principal {
  return { kind: 'member', tokenId: `tok-${LOGINS[userId]}`, userId, orgId: ORG, login: LOGINS[userId]! };
}
const A = member(USER_A);
const B = member(USER_B);
const V = member(USER_V);
const O = member(USER_O);
const OPERATOR: Principal = { kind: 'operator' };

interface AuditLine extends TeamAuditEntry { seq: number }

interface World {
  fresh: boolean;
  roles: Map<string, AccessRole | null>;
  links: Record<string, { orgId: string; projectId: string; linkedAt: string }>;
  records: Array<{ id: string; memberUserId: string; orgId: string }>;
  agents: AgentState[];
  pending: Map<string, PendingQuestion[]>;
  issues: Array<{ identifier: string; title: string; status: string }>;
  store: Map<string, WorkOwnershipRecord>;
  primed: boolean;
  audit: AuditLine[];
  deliverCalls: number;
  deliverStatus: number;
  peer: boolean;
  failOwnership: boolean;
  failAudit: boolean;
}

let world: World;

function agent(id: string, issueId: string, status: AgentState['status'] = 'running', startedBy?: string): AgentState {
  return { id, issueId, role: 'work', status, startedAt: '2026-12-14T00:00:00.000Z', ...(startedBy ? { startedBy } : {}) } as AgentState;
}

function question(toolId: string, timestamp = '2026-12-14T08:00:00.000Z'): PendingQuestion {
  return {
    toolId,
    timestamp,
    questions: [{ question: 'Apply the migration now?', header: 'Migration', context: 'One table', multiSelect: false, options: [{ label: 'Yes', description: 'apply' }, { label: 'No', description: 'wait' }] }],
  };
}

function key(projectKey: string, issueId: string): string {
  return `${projectKey}/${issueId.toUpperCase()}`;
}

function issueProject(issueId: string): string | null {
  if (/^PAN-/i.test(issueId)) return 'alpha';
  if (/^BETA-/i.test(issueId)) return 'beta';
  return null;
}

function freshWorld(): World {
  return {
    fresh: true,
    roles: new Map<string, AccessRole | null>([[USER_A, 'editor'], [USER_B, 'editor'], [USER_V, 'viewer'], [USER_O, 'owner'], [USER_C, 'editor']]),
    links: { alpha: { orgId: ORG, projectId: 'p-alpha', linkedAt: '2026-12-01T00:00:00.000Z' }, beta: { orgId: ORG, projectId: 'p-beta', linkedAt: '2026-12-01T00:00:00.000Z' } },
    // USER_C is an org editor with no live member credential.
    records: [USER_A, USER_B, USER_V, USER_O].map((userId) => ({ id: `rec-${LOGINS[userId]}`, memberUserId: userId, orgId: ORG })),
    agents: [agent('agent-pan-1', 'PAN-1')],
    pending: new Map([['agent-pan-1', [question('toolu_1'), question('toolu_2')]]]),
    issues: [{ identifier: 'PAN-1', title: 'Migrate the schema', status: 'In Progress' }],
    store: new Map(),
    primed: true,
    audit: [],
    deliverCalls: 0,
    deliverStatus: 200,
    peer: false,
    failOwnership: false,
    failAudit: false,
  };
}

let chain: Promise<unknown> = Promise.resolve();

function deps(): FactoryQueueDeps {
  const w = world;
  const effectiveRole = (orgId: string, userId: string, projectKey: string) => {
    if (!w.fresh) return { fresh: false as const };
    const linked = w.links[projectKey]?.orgId === orgId;
    return { fresh: true as const, linked, role: linked ? w.roles.get(userId) ?? null : null };
  };
  const updateOwnership = <T>(projectKey: string, issueId: string, decide: (current: WorkOwnershipRecord | null) => { next: { owner: WorkOwner | null } | null; result: T }): Promise<T> => {
    const run = chain.then(async () => {
      if (w.failOwnership) throw new Error('Cannot read team-ownership.json: unexpected shape');
      const current = w.store.get(key(projectKey, issueId)) ?? null;
      const { next, result } = decide(current);
      if (next) w.store.set(key(projectKey, issueId), { owner: next.owner, revision: (current?.revision ?? 0) + 1, updatedAt: '2026-12-14T09:00:00.000Z' });
      return result;
    });
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    accessDeps: () => ({
      effectiveRole,
      projectExists: (projectKey) => projectKey === 'alpha' || projectKey === 'beta' || projectKey === 'gamma',
      issueProject: (issueId) => issueProject(issueId),
      agentIssue: (agentId) => w.agents.find((a) => a.id === agentId)?.issueId ?? null,
    }),
    membership: () => ({
      effectiveRole,
      isFresh: () => w.fresh,
      loginOf: (_orgId, userId) => LOGINS[userId] ?? null,
      refreshNow: async () => undefined,
      invalidate: () => undefined,
      stop: () => undefined,
    }),
    liveMemberRecords: () => w.records,
    readTeamLinks: async () => w.links,
    hostLogin: async () => 'host-op',
    openIssues: () => w.issues,
    issueProject: (issueId) => issueProject(issueId),
    listAgents: () => w.agents,
    agentState: (agentId) => w.agents.find((a) => a.id === agentId) ?? null,
    messagesOf: (member, projectKey) => [{ id: `m-${member.login}-${projectKey}`, kind: 'start', issueId: 'PAN-1', text: 'Start PAN-1.', state: 'waits', status: 'It waits.' }],
    pendingQuestions: async (agentId) => w.pending.get(agentId) ?? [],
    readOwnership: async (projectKey, issueId) => {
      if (w.failOwnership) throw new Error('Cannot read team-ownership.json: unexpected shape');
      return w.store.get(key(projectKey, issueId)) ?? null;
    },
    readProjectOwnership: async (projectKey) => {
      if (w.failOwnership) throw new Error('Cannot read team-ownership.json: unexpected shape');
      return Object.fromEntries([...w.store].filter(([k]) => k.startsWith(`${projectKey}/`)).map(([k, v]) => [k.slice(projectKey.length + 1), v]));
    },
    peekOwnership: (projectKey, issueId) => (w.primed ? w.store.get(key(projectKey, issueId)) ?? null : undefined),
    updateOwnership,
    appendTeamAudit: async (entry) => {
      if (w.failAudit) throw new Error('EIO');
      w.audit.push({ ...entry, seq: w.audit.length + 1 });
    },
    now: () => Date.now(),
    isPeer: () => w.peer,
  };
}

const REF: DecisionRef = { projectKey: 'alpha', issueId: 'PAN-1', agentId: 'agent-pan-1', decisionId: 'toolu_1' };

function submit(actor: Principal, ref: DecisionRef = REF, ownerRevision: number | null = 0) {
  return submitDecisionAnswer(actor, ref, {
    ownerRevision,
    requestPath: '/api/team/projects/alpha/issues/PAN-1/answer',
    deliver: async () => {
      world.deliverCalls += 1;
      return { status: world.deliverStatus, body: { success: true } };
    },
  }, deps());
}

function transfer(actor: Principal, expectedRevision: number, owner: WorkOwner | null) {
  return transferOwnership(actor, { projectKey: 'alpha', issueId: 'PAN-1' }, { expectedRevision, owner, requestPath: '/api/team/projects/alpha/issues/PAN-1/owner' }, deps());
}

function ownA(revision = 1): void {
  world.store.set('alpha/PAN-1', { owner: { kind: 'member', userId: USER_A }, revision, updatedAt: '2026-12-14T09:00:00.000Z' });
}

function keysDeep(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) keysDeep(item, out);
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) {
    out.add(k);
    keysDeep(v, out);
  }
  return out;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T09:00:00.000Z'));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  _resetFactoryQueueForTests();
  chain = Promise.resolve();
  world = freshWorld();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('queue applies the configured behavior', () => {
  // AC claim-door.ac1
  it('two concurrent answers: exactly one is accepted and claims; the other is decision-busy, then decision-closed', async () => {
    const first = submit(A);
    const second = submit(B);
    const [ra, rb] = await Promise.all([first, second]);
    expect(ra.status).toBe(200);
    expect(ra.body).toMatchObject({ success: true, ownership: { owner: { kind: 'member', userId: USER_A, login: 'octo-a' }, ownerRevision: 1, ownerStatus: 'active' } });
    expect(rb.status).toBe(409);
    expect(rb.body).toMatchObject({ code: 'decision-busy', error: 'octo-a is answering this question now.', answeringBy: { login: 'octo-a' } });
    expect(world.deliverCalls).toBe(1);

    const third = await submit(B);
    expect(third.status).toBe(409);
    expect(third.body).toMatchObject({ code: 'decision-closed', error: 'This question was already answered or withdrawn.' });
    expect(world.store.get('alpha/PAN-1')).toMatchObject({ owner: { kind: 'member', userId: USER_A }, revision: 1 });
    expect(world.deliverCalls).toBe(1);

    const claimLine = world.audit.find((line) => line.action === 'queue.owner');
    expect(claimLine).toMatchObject({ reason: 'claimed', newOwner: `member:${USER_A}`, ownerRevision: 1, outcome: 'allowed' });
  });

  // AC claim-door.ac2
  it('refuses a stale revision, a removed member, a stale snapshot, a viewer, and an ineligible hand-off', async () => {
    expect((await submit(A)).status).toBe(200);

    const stale = await submit(A, { ...REF, decisionId: 'toolu_2' }, 0);
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'stale-revision', error: 'This task changed hands. The queue was refreshed.' });

    world.roles.set(USER_B, null);
    world.records = world.records.filter((record) => record.memberUserId !== USER_B);
    const removed = await submit(B, { ...REF, decisionId: 'toolu_2' }, 1);
    expect(removed.status).toBe(403);
    expect(removed.body).toMatchObject({ error: 'team-forbidden', reason: 'no-access' });

    world.fresh = false;
    const offline = await submit(A, { ...REF, decisionId: 'toolu_2' }, 1);
    expect(offline.status).toBe(503);
    expect(offline.body).toMatchObject({ code: 'team-unavailable' });
    world.fresh = true;

    const viewer = await submit(V, { ...REF, decisionId: 'toolu_2' }, 1);
    expect(viewer.status).toBe(403);
    expect(viewer.body).toMatchObject({ reason: 'role-too-low' });

    const handOff = await transfer(A, 1, { kind: 'member', userId: USER_V });
    expect(handOff.status).toBe(409);
    expect(handOff.body).toMatchObject({ code: 'owner-not-eligible' });
    expect(world.deliverCalls).toBe(1);
  });

  // AC claim-door.ac2
  it('the operator is refused on an active or unknown teammate task and takes over an inactive one', async () => {
    ownA();
    const owned = await submit(OPERATOR, { ...REF, decisionId: 'toolu_2' }, null);
    expect(owned.status).toBe(409);
    expect(owned.body).toMatchObject({ code: 'owned-by-other', ownership: { ownerStatus: 'active' } });
    expect(String(owned.body.error)).toBe('Owned by octo-a. Reassign it to yourself in Project team → Shared queue first.');

    world.fresh = false;
    const unknown = await submit(OPERATOR, { ...REF, decisionId: 'toolu_2' }, null);
    expect(unknown.status).toBe(409);
    expect(unknown.body).toMatchObject({ code: 'owned-by-other', ownership: { ownerStatus: 'unknown' } });
    expect(world.store.get('alpha/PAN-1')?.revision).toBe(1);
    expect(world.deliverCalls).toBe(0);

    world.fresh = true;
    world.records = world.records.filter((record) => record.memberUserId !== USER_A);
    const takeover = await submit(OPERATOR, { ...REF, decisionId: 'toolu_2' }, null);
    expect(takeover.status).toBe(200);
    expect(world.deliverCalls).toBe(1);
    expect(world.store.get('alpha/PAN-1')).toMatchObject({ owner: { kind: 'operator' }, revision: 2 });
    expect(world.audit.find((line) => line.action === 'queue.owner')).toMatchObject({ actor: { kind: 'operator' }, reason: 'took-over-inactive', newOwner: 'operator', ownerRevision: 2 });
  });

  it('a member refuses another member when the owner is active, naming the owner', async () => {
    ownA();
    const reply = await submit(B, REF, 1);
    expect(reply.status).toBe(409);
    expect(reply.body).toMatchObject({ code: 'owned-by-other', error: 'octo-a owns this task now.' });
  });

  it('a member-started work agent makes that member the owner at revision 0', async () => {
    world.agents = [agent('agent-pan-1', 'PAN-1', 'running', `operator:member:${USER_A}`)];
    const reply = await submit(B, REF, 0);
    expect(reply.body).toMatchObject({ code: 'owned-by-other' });
    const own = await submit(A, REF, 0);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ ownership: { ownerRevision: 0 } });
    expect(world.store.size).toBe(0);
  });

  it('a pending Deft escalation or menu is never claimed or delivered (D-1, D-4)', async () => {
    world.pending.set('agent-pan-1', [question('deft-escalation:esc-1'), question('deft-menu:abc123def456')]);
    for (const decisionId of ['deft-escalation:esc-1', 'deft-menu:abc123def456']) {
      const reply = await submit(A, { ...REF, decisionId }, 0);
      expect(reply.status).toBe(409);
      expect(reply.body).toMatchObject({ code: 'decision-closed' });
    }
    const operator = await submit(OPERATOR, { ...REF, decisionId: 'deft-escalation:esc-1' }, null);
    expect(operator.body).toMatchObject({ code: 'decision-closed' });
    expect(world.deliverCalls).toBe(0);
    expect(world.store.size).toBe(0);
    expect(world.audit.map((line) => [line.outcome, line.reason])).toEqual([['denied', 'decision-closed'], ['denied', 'decision-closed'], ['denied', 'decision-closed']]);
  });

  it('a decision that is no longer pending, or an agent of another issue, is refused', async () => {
    expect((await submit(A, { ...REF, decisionId: 'toolu_gone' })).body).toMatchObject({ code: 'decision-closed' });
    world.agents.push(agent('agent-pan-9', 'PAN-9'));
    expect((await submit(A, { ...REF, agentId: 'agent-pan-9' })).body).toMatchObject({ reason: 'no-project-context' });
    expect(world.deliverCalls).toBe(0);
  });

  it('an answered decision stays closed past ANSWERED_DECISION_TTL_MS while the agent still lists it', async () => {
    expect((await submit(A)).status).toBe(200);
    expect((await submit(A, REF, 1)).body).toMatchObject({ code: 'decision-closed' });
    await vi.advanceTimersByTimeAsync(ANSWERED_DECISION_TTL_MS + 1);
    expect((await submit(A, REF, 1)).body).toMatchObject({ code: 'decision-closed' });
    await buildQueue(A, 'alpha', deps());
    expect((await submit(A, REF, 1)).body).toMatchObject({ code: 'decision-closed' });
    expect(world.deliverCalls).toBe(1);
  });

  it('refuses an operator answer whose agent works on another task, and a member answer with the wrong count', async () => {
    world.agents.push(agent('agent-pan-9', 'PAN-9'));
    world.pending.set('agent-pan-9', [question('toolu_9')]);
    const wrongTask = await submit(OPERATOR, { ...REF, agentId: 'agent-pan-9', decisionId: 'toolu_9' }, null);
    expect(wrongTask).toMatchObject({ status: 403, body: { reason: 'no-project-context' } });

    const short = await submitDecisionAnswer(A, REF, {
      ownerRevision: 0,
      requestPath: '/x',
      answerCount: 2,
      deliver: async () => {
        world.deliverCalls += 1;
        return { body: {} };
      },
    }, deps());
    expect(short).toMatchObject({ status: 400, body: { code: 'answer-count' } });
    expect(world.deliverCalls).toBe(0);
    expect(world.store.size).toBe(0);
  });

  it('a transfer refuses when the owner it judged changed, or the target lost eligibility, before the write', async () => {
    // A concurrent start derives octo-a as owner at revision 0 while B's self-claim waits on its intent line.
    const transferDeps = deps();
    transferDeps.appendTeamAudit = async (entry) => {
      world.audit.push({ ...entry, seq: world.audit.length + 1 });
      if (entry.outcome === 'pending') world.agents = [agent('agent-pan-1', 'PAN-1', 'running', `operator:member:${USER_A}`)];
    };
    const raced = await transferOwnership(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { expectedRevision: 0, owner: { kind: 'member', userId: USER_B }, requestPath: '/x' }, transferDeps);
    expect(raced).toMatchObject({ status: 409, body: { code: 'stale-revision' } });
    expect(world.store.size).toBe(0);

    world.agents = [agent('agent-pan-1', 'PAN-1')];
    const lossDeps = deps();
    lossDeps.appendTeamAudit = async (entry) => {
      world.audit.push({ ...entry, seq: world.audit.length + 1 });
      if (entry.outcome === 'pending') world.records = world.records.filter((record) => record.memberUserId !== USER_B);
    };
    const lost = await transferOwnership(OPERATOR, { projectKey: 'alpha', issueId: 'PAN-1' }, { expectedRevision: 0, owner: { kind: 'member', userId: USER_B }, requestPath: '/x' }, lossDeps);
    expect(lost).toMatchObject({ status: 409, body: { code: 'owner-not-eligible' } });
    expect(world.store.size).toBe(0);
  });

  it('a peer process, an unreadable ownership file or an unwritable intent line delivers nothing', async () => {
    world.peer = true;
    expect(await submit(A)).toMatchObject({ status: 503, body: { code: 'team-primary-only' } });
    expect(await transfer(OPERATOR, 0, null)).toMatchObject({ status: 503, body: { code: 'team-primary-only' } });
    expect(world.audit).toEqual([]);
    world.peer = false;

    world.failOwnership = true;
    const unreadable = await submit(A);
    expect(unreadable.status).toBe(503);
    expect(unreadable.body).toMatchObject({ code: 'ownership-unavailable' });
    expect(String(unreadable.body.error)).toMatch(/^Team ownership cannot be read \(.+team-ownership\.json\)\. Move the file aside to reset ownership\.$/);
    world.failOwnership = false;

    world.failAudit = true;
    expect(await submit(A)).toMatchObject({ status: 503, body: { code: 'audit-unavailable', error: 'The team audit log cannot be written.' } });
    expect(world.deliverCalls).toBe(0);
    expect(world.store.size).toBe(0);
  });

  it('a failed delivery keeps the claim and leaves the decision answerable', async () => {
    world.deliverStatus = 502;
    expect((await submit(A)).status).toBe(502);
    expect(world.store.get('alpha/PAN-1')?.revision).toBe(1);
    expect(world.audit.at(-1)).toMatchObject({ outcome: 'failed', status: 502 });
    world.deliverStatus = 200;
    expect((await submit(A, REF, 1)).status).toBe(200);
  });

  // AC claim-door.ac4
  it('buildQueue projects only the asked project, owners, open decisions and roles', async () => {
    world.issues.push(
      { identifier: 'PAN-2', title: 'Member work', status: 'In Progress' },
      { identifier: 'PAN-3', title: 'Owned, idle', status: 'Todo' },
      { identifier: 'PAN-4', title: 'Nothing running', status: 'Todo' },
      { identifier: 'BETA-1', title: 'Other project', status: 'In Progress' },
    );
    world.agents.push(
      agent('agent-pan-2', 'PAN-2', 'running', `operator:member:${USER_A}`),
      agent('agent-beta-1', 'BETA-1'),
    );
    world.pending.set('agent-pan-1', [question('deft-escalation:x'), question('toolu_1', '2026-12-14T08:30:00.000Z'), question('toolu_answered')]);
    world.pending.set('agent-pan-2', [question('operator-decision:q1', '2026-12-14T08:10:00.000Z'), question('deft-menu:y')]);
    world.pending.set('agent-beta-1', [question('toolu_beta')]);
    world.store.set('alpha/PAN-3', { owner: { kind: 'operator' }, revision: 4, updatedAt: '2026-12-14T09:00:00.000Z' });
    expect((await submit(B, { ...REF, decisionId: 'toolu_answered' }, 0)).status).toBe(200);

    const reply = await buildQueue(V, 'alpha', deps());
    expect(reply.status).toBe(200);
    const body = reply.body as QueueBody;
    expect(body).toMatchObject({ projectKey: 'alpha', role: 'viewer', canAnswer: false, principal: { kind: 'member', userId: USER_V, login: 'octo-viewer' } });
    expect(body.tasks.map((task) => task.issueId)).toEqual(['PAN-2', 'PAN-1', 'PAN-3']);
    const [pan2, pan1, pan3] = body.tasks;
    expect(pan2).toMatchObject({ owner: { kind: 'member', userId: USER_A, login: 'octo-a' }, ownerRevision: 0, ownerStatus: 'active' });
    expect(pan2!.decisions).toEqual([expect.objectContaining({ decisionId: 'operator-decision:q1', kind: 'operator-decision', agentId: 'agent-pan-2' })]);
    expect(pan1!.decisions.map((decision) => decision.decisionId)).toEqual(['toolu_1']);
    expect(pan1).toMatchObject({ owner: { userId: USER_B }, ownerRevision: 1, ownerStatus: 'active', agents: [{ agentId: 'agent-pan-1', role: 'work', status: 'running' }] });
    expect(pan1!.decisions[0]!.questions[0]).toEqual({ question: 'Apply the migration now?', header: 'Migration', context: 'One table', multiSelect: false, options: [{ label: 'Yes', description: 'apply' }, { label: 'No', description: 'wait' }] });
    expect(pan3).toMatchObject({ owner: { kind: 'operator', login: 'host-op' }, ownerRevision: 4, ownerStatus: 'active', decisions: [] });
    expect(body.assignees.map((assignee) => assignee.login)).toEqual(['octo-a', 'octo-b', 'octo-owner']);
    // The caller's own requests to the owner are the only messages in it (PAN-7885).
    const { messages, ...rest } = body;
    expect(messages.every((message) => Object.keys(message).sort().join() === 'id,issueId,kind,state,status,text')).toBe(true);
    const keys = keysDeep(rest);
    for (const forbidden of ['plan', 'transcript', 'messages', 'toolOutput']) expect(keys.has(forbidden)).toBe(false);

    const editor = (await buildQueue(A, 'alpha', deps())).body as QueueBody;
    expect(editor).toMatchObject({ role: 'editor', canAnswer: true });
    const operator = (await buildQueue(OPERATOR, 'alpha', deps())).body as QueueBody;
    expect(operator).toMatchObject({ role: 'operator', canAnswer: true, principal: { kind: 'operator', login: 'host-op' } });

    expect(await buildQueue(OPERATOR, 'gamma', deps())).toEqual({ status: 404, body: { error: 'project-not-shared' } });
    world.peer = true;
    expect(await buildQueue(V, 'alpha', deps())).toMatchObject({ status: 503, body: { code: 'team-primary-only' } });
  });

  // AC claim-door.ac5
  it('transferOwnership: release, not-owner, project-owner reassignment, ineligible target, stale and unchanged', async () => {
    ownA();
    const released = await transfer(A, 1, null);
    expect(released).toMatchObject({ status: 200, body: { changed: true, ownership: { owner: null, ownerRevision: 2, ownerStatus: null } } });
    expect(world.store.get('alpha/PAN-1')).toMatchObject({ owner: null, revision: 2 });
    expect(world.audit.map((line) => [line.action, line.outcome, line.newOwner])).toEqual([['queue.owner', 'pending', 'none'], ['queue.owner', 'allowed', 'none']]);
    expect(world.audit[0]!.requestId).toBe(world.audit[1]!.requestId);

    ownA(3);
    world.audit = [];
    const notOwner = await transfer(B, 3, { kind: 'member', userId: USER_B });
    expect(notOwner).toMatchObject({ status: 403, body: { error: 'team-forbidden', reason: 'not-owner' } });

    const reassigned = await transfer(O, 3, { kind: 'member', userId: USER_B });
    expect(reassigned).toMatchObject({ status: 200, body: { ownership: { owner: { userId: USER_B, login: 'octo-b' }, ownerRevision: 4 } } });

    const ineligible = await transfer(OPERATOR, 4, { kind: 'member', userId: USER_C });
    expect(ineligible).toMatchObject({ status: 409, body: { code: 'owner-not-eligible' } });

    const behind = await transfer(OPERATOR, 3, { kind: 'operator' });
    expect(behind).toMatchObject({ status: 409, body: { code: 'stale-revision' } });

    const before = world.audit.length;
    const unchanged = await transfer(OPERATOR, 4, { kind: 'member', userId: USER_B });
    expect(unchanged).toMatchObject({ status: 200, body: { changed: false } });
    expect(world.audit.length).toBe(before);
    expect(world.store.get('alpha/PAN-1')?.revision).toBe(4);
  });

  it('an editor may claim an unowned or inactive task for itself but not for someone else', async () => {
    expect((await transfer(B, 0, { kind: 'member', userId: USER_A })).body).toMatchObject({ reason: 'not-owner' });
    expect((await transfer(B, 0, { kind: 'member', userId: USER_B })).status).toBe(200);
    world.records = world.records.filter((record) => record.memberUserId !== USER_B);
    expect((await transfer(A, 1, { kind: 'member', userId: USER_A })).status).toBe(200);
    expect(world.store.get('alpha/PAN-1')).toMatchObject({ owner: { userId: USER_A }, revision: 2 });
  });

  it('isQuestionRoutedToTeammate is true only for an active teammate owner', () => {
    expect(isQuestionRoutedToTeammate('PAN-1', deps())).toBe(false);
    ownA();
    expect(isQuestionRoutedToTeammate('PAN-1', deps())).toBe(true);
    world.fresh = false;
    expect(isQuestionRoutedToTeammate('PAN-1', deps())).toBe(false);
    world.fresh = true;
    world.primed = false;
    expect(isQuestionRoutedToTeammate('PAN-1', deps())).toBe(false);
    world.primed = true;
    world.records = [];
    expect(isQuestionRoutedToTeammate('PAN-1', deps())).toBe(false);
    expect(isQuestionRoutedToTeammate('NOPE-1', deps())).toBe(false);
  });
});

describe('queue preserves state on refusal or retry', () => {
  // AC claim-door.ac3
  it('a repeated stale-revision answer writes nothing, delivers nothing and appends two consecutive denied lines', async () => {
    ownA();
    const before = structuredClone(world.store.get('alpha/PAN-1'));
    expect((await submit(A, REF, 0)).body).toMatchObject({ code: 'stale-revision' });
    expect((await submit(A, REF, 0)).body).toMatchObject({ code: 'stale-revision' });
    expect(world.store.get('alpha/PAN-1')).toEqual(before);
    expect(world.deliverCalls).toBe(0);
    expect(world.audit.map((line) => [line.seq, line.outcome, line.reason])).toEqual([[1, 'denied', 'stale-revision'], [2, 'denied', 'stale-revision']]);
  });

  // AC claim-door.ac3
  it('a repeated accepted answer is decision-closed and leaves the first three lines unchanged', async () => {
    expect((await submit(A)).status).toBe(200);
    const firstLines = structuredClone(world.audit);
    expect(firstLines.map((line) => [line.action, line.outcome])).toEqual([['queue.answer', 'pending'], ['queue.owner', 'allowed'], ['queue.answer', 'allowed']]);
    expect(firstLines[0]!.requestId).toBe(firstLines[2]!.requestId);
    expect((await submit(A, REF, 1)).body).toMatchObject({ code: 'decision-closed' });
    expect(world.deliverCalls).toBe(1);
    expect(world.audit.slice(0, 3)).toEqual(firstLines);
  });

  // AC claim-door.ac3
  it('a project absent from team links keeps the main path: no ref, no ownership write, no audit line', async () => {
    delete world.links.alpha;
    expect(await teamDecisionRef('agent-pan-1', 'toolu_1', deps())).toBeNull();
    expect(world.store.size).toBe(0);
    expect(world.audit).toEqual([]);
  });

  it('teamDecisionRef resolves the named decision, else the first non-Deft one, and never a Deft id', async () => {
    expect(await teamDecisionRef('agent-pan-1', 'toolu_2', deps())).toEqual({ projectKey: 'alpha', issueId: 'PAN-1', agentId: 'agent-pan-1', decisionId: 'toolu_2' });
    world.pending.set('agent-pan-1', [question('deft-menu:m'), question('toolu_7')]);
    expect((await teamDecisionRef('agent-pan-1', undefined, deps()))?.decisionId).toBe('toolu_7');
    expect(await teamDecisionRef('agent-pan-1', 'deft-escalation:e', deps())).toBeNull();
    world.pending.set('agent-pan-1', []);
    expect(await teamDecisionRef('agent-pan-1', undefined, deps())).toBeNull();
    expect(await teamDecisionRef('agent-missing', 'toolu_1', deps())).toBeNull();
  });
});

describe('the project of a task (PAN-7807)', () => {
  it('is the home of a ticket whose prefix several projects share, and none without a home', () => {
    const cleanup = seedSharedPrefix({ alpha: { issue_prefix: 'ACME', tracker: 'jira' }, beta: { issue_prefix: 'ACME', tracker: 'jira' } }, { 'ACME-3': 'beta' });
    try {
      const { issueProject } = liveFactoryQueueDeps();
      expect([issueProject('ACME-3'), issueProject('ACME-4'), issueProject('ACME-4', ['alpha'])]).toEqual(['beta', null, null]);
    } finally {
      cleanup();
    }
  });
});

describe('the requests of the caller (PAN-7885)', () => {
  it('lists those of the member who asks, in this project, and none for the operator', async () => {
    const messagesFor = async (actor: Principal) => ((await buildQueue(actor, 'alpha', deps())).body as QueueBody).messages.map(({ id }) => id);
    expect(await messagesFor(A)).toEqual(['m-octo-a-alpha']);
    expect(await messagesFor(B)).toEqual(['m-octo-b-alpha']);
    expect(await messagesFor(OPERATOR)).toEqual([]);
  });
});
