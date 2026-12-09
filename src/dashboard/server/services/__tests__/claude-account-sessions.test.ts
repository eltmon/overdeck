import { afterEach, describe, expect, it } from 'vitest';

import type { ClaudeLaunchAccount, ClaudeSignInIdentity, TranscriptAccountEvidence } from '../../../../lib/claude-account.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import {
  listStrandedSessions,
  recordStrandedMoveFailure,
  resetClaudeAccountSessionsForTests,
  type StrandedDeps,
} from '../claude-account-sessions.js';

// PAN-6352 WI-5: stranded Claude Code sessions still on an old sign-in, plus failed-move rows.

const NOW = new Date('2026-12-09T20:00:00.000Z').getTime();
const SIGN_IN: ClaudeSignInIdentity = { accountUuid: 'uuid-signed-in-current', organizationUuid: 'org-current' };
const OLD_ACCOUNT: ClaudeLaunchAccount = { accountUuid: 'uuid-old-account', organizationUuid: 'org-old', launchedAt: '2026-12-09T10:00:00.000Z' };

function agent(id: string, role: AgentState['role'], overrides: Partial<AgentState> = {}): AgentState {
  return {
    id,
    issueId: `PAN-${id}`,
    workspace: `/w/${id}`,
    harness: 'claude-code',
    role,
    model: 'claude-sonnet-5',
    status: 'running',
    startedAt: '2026-12-09T09:00:00.000Z',
    ...overrides,
  } as AgentState;
}

function conv(name: string, overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    name,
    tmuxSession: name,
    status: 'active',
    title: null,
    archivedAt: null,
    issueId: null,
    harness: 'claude-code',
    model: 'claude-sonnet-5',
    clearedToConvId: null,
    ...overrides,
  } as LegacyConversation;
}

interface StubState {
  stamps: Map<string, ClaudeLaunchAccount | null>;
  evidence: Map<string, TranscriptAccountEvidence | null>;
  turnBoundary: Set<string>;
}

function stubDeps(
  agents: AgentState[],
  conversations: LegacyConversation[],
  liveAgentIds: readonly string[],
  liveConversationNames: readonly string[] | null,
  state: Partial<StubState> = {},
): Partial<StrandedDeps> & { lastSkip?: (name: string) => boolean } {
  const stamps = state.stamps ?? new Map();
  const evidence = state.evidence ?? new Map();
  const turnBoundary = state.turnBoundary ?? new Set();
  const deps: Partial<StrandedDeps> & { lastSkip?: (name: string) => boolean } = {
    now: () => NOW,
    readSignIn: async () => SIGN_IN,
    listLivePanes: async () => liveAgentIds.map((agentId) => ({ agentId })),
    listLiveConversationNames: async () => (liveConversationNames === null ? null : new Set(liveConversationNames)),
    listAgents: async ({ skip }) => {
      deps.lastSkip = skip;
      return agents.filter((a) => !skip(a.id));
    },
    listConversations: () => conversations,
    resolveAgentTranscriptPath: async (agentId) => agentId,
    resolveConversationTranscriptPath: async (c) => c.tmuxSession,
    readLaunchAccount: async (key) => stamps.get(key) ?? null,
    readTranscriptEvidence: async (path) => evidence.get(path) ?? null,
    isAtTurnBoundary: (key) => turnBoundary.has(key),
    sequencerAgentId: async () => 'sequencer-runner',
  };
  return deps;
}

afterEach(() => {
  resetClaudeAccountSessionsForTests();
});

describe('listStrandedSessions (ac1): the six reachable kinds', () => {
  it('returns conversation, work, plan, review, runner and agent rows, all stamped on an old account', async () => {
    const agents = [
      agent('agent-pan-1', 'work'),
      agent('agent-pan-2-plan', 'plan'),
      agent('agent-pan-3-review', 'review'),
      agent('sequencer-runner', 'sequencer'),
      agent('agent-worker-7', 'worker'),
    ];
    const conversation = conv('conv-stranded-1');
    const stamps = new Map(
      [...agents.map((a) => a.id), conversation.tmuxSession].map((key) => [key, OLD_ACCOUNT]),
    );
    const deps = stubDeps(
      agents,
      [conversation],
      agents.map((a) => a.id),
      [conversation.tmuxSession],
      { stamps },
    );

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.signedIn).toBe(true);
    const kinds = result.sessions.map((s) => s.kind).sort();
    expect(kinds).toEqual(['agent', 'conversation', 'plan', 'review', 'runner', 'work']);
    expect(result.sessions.every((s) => s.reason === 'launched-on-old-account')).toBe(true);
    expect(result.sessions.every((s) => s.live)).toBe(true);
  });
});

describe('listStrandedSessions (ac2): refusal vs. stamp ordering', () => {
  it('lists a refusal newer than the stamp as refused and not busy', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, { ...OLD_ACCOUNT, accountUuid: SIGN_IN.accountUuid, organizationUuid: SIGN_IN.organizationUuid, launchedAt: '2026-12-09T10:00:00.000Z' }]]);
    const evidence = new Map([[a.id, { owner: null, refusedAt: '2026-12-09T11:00:00.000Z' } as TranscriptAccountEvidence]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps, evidence, turnBoundary: new Set([a.id]) });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key: a.id, reason: 'refused', busy: false });
  });

  it('does not list a recovered session whose refusal predates its stamp', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, { ...OLD_ACCOUNT, accountUuid: SIGN_IN.accountUuid, organizationUuid: SIGN_IN.organizationUuid, launchedAt: '2026-12-09T12:00:00.000Z' }]]);
    const evidence = new Map([[a.id, { owner: null, refusedAt: '2026-12-09T11:00:00.000Z' } as TranscriptAccountEvidence]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps, evidence });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(0);
  });
});

describe('listStrandedSessions (ac3): owner fallback, current stamp, excluded panes', () => {
  it('lists an unstamped pane whose transcript owner is on another account', async () => {
    const a = agent('agent-pan-1', 'work');
    const evidence = new Map([[a.id, { owner: OLD_ACCOUNT, refusedAt: null } as TranscriptAccountEvidence]]);
    const deps = stubDeps([a], [], [a.id], [], { evidence });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key: a.id, reason: 'launched-on-old-account' });
  });

  it('does not list a current-account stamp with no refusal', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, { accountUuid: SIGN_IN.accountUuid, organizationUuid: SIGN_IN.organizationUuid, launchedAt: '2026-12-09T10:00:00.000Z' }]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(0);
  });

  it('never lists an agent-named conversation row', async () => {
    const agentConv = conv('agent-pan-9', { tmuxSession: 'agent-pan-9' });
    const stamps = new Map([[agentConv.tmuxSession, OLD_ACCOUNT]]);
    const deps = stubDeps([], [agentConv], [], [agentConv.tmuxSession], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(0);
  });

  it('never lists a codex pane', async () => {
    const a = agent('agent-pan-1', 'work', { harness: 'codex', model: 'gpt-5.5' });
    const stamps = new Map([[a.id, OLD_ACCOUNT]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(0);
  });
});

describe('listStrandedSessions (ac4): move-failed rows and the live-only skip', () => {
  it('lists a failure-map entry whose pane is gone as move-failed, live false, with its error', async () => {
    recordStrandedMoveFailure('agent-pan-gone', { kind: 'work', label: 'PAN-gone', issueId: 'PAN-gone', error: 'Could not close the old pane: timed out' });
    const deps = stubDeps([], [], [], []);

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ key: 'agent-pan-gone', reason: 'move-failed', live: false, lastError: 'Could not close the old pane: timed out' }),
    ]);
  });

  it('calls listAgentStatesAsync with a skip that rejects non-live names', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, OLD_ACCOUNT]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps });

    await listStrandedSessions(deps, { fresh: true });

    expect(deps.lastSkip).toBeDefined();
    expect(deps.lastSkip!('agent-pan-1')).toBe(false);
    expect(deps.lastSkip!('agent-pan-not-live')).toBe(true);
  });
});

describe('listStrandedSessions (ac5): no account identity in the response', () => {
  it('never carries the signed-in or stamped account uuids/orgs in JSON', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, OLD_ACCOUNT]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });
    const json = JSON.stringify(result);

    expect(json).not.toContain(SIGN_IN.accountUuid);
    expect(json).not.toContain(SIGN_IN.organizationUuid as string);
    expect(json).not.toContain(OLD_ACCOUNT.accountUuid);
    expect(json).not.toContain(OLD_ACCOUNT.organizationUuid as string);
  });
});

describe('listStrandedSessions (ac6): a pane only in the conversation-liveness source', () => {
  it('lists a conversation live only through listLiveConversationNames', async () => {
    const conversation = conv('conv-herdr-only');
    const stamps = new Map([[conversation.tmuxSession, OLD_ACCOUNT]]);
    const deps = stubDeps([], [conversation], [], [conversation.tmuxSession], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key: conversation.tmuxSession, kind: 'conversation' });
  });
});

describe('listStrandedSessions: signed out', () => {
  it('answers signedIn false and lists only move-failed rows', async () => {
    recordStrandedMoveFailure('agent-pan-gone', { kind: 'work', label: 'PAN-gone', issueId: 'PAN-gone', error: 'boom' });
    const deps: Partial<StrandedDeps> = { now: () => NOW, readSignIn: async () => null };

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.signedIn).toBe(false);
    expect(result.sessions).toEqual([expect.objectContaining({ key: 'agent-pan-gone', reason: 'move-failed' })]);
  });
});
