import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClaudeLaunchAccount, ClaudeSignInIdentity, TranscriptAccountEvidence } from '../../../../lib/claude-account.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import type { LegacyConversation } from '../../../../lib/overdeck/conversations.js';
import {
  flushClaudeAccountMovesForTests,
  listStrandedSessions,
  moveStrandedSessions,
  MoveAlreadyRunningError,
  recordStrandedMoveFailure,
  resetClaudeAccountSessionsForTests,
  setStrandedMoveDepsForTests,
  moveStrandedSessionForUse,
  REFUSAL_REDRIVE_MESSAGE,
  runRefusalTick,
  startClaudeAccountUseTriggers,
  type MoveDeps,
  type StrandedDeps,
  type UseMoveDeps,
} from '../claude-account-sessions.js';
import { ensureOnCurrentClaudeAccount } from '../../../../lib/claude-account-use.js';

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
    id: 0,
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
    agentStateFileExists: () => true,
  };
  return deps;
}

// The move-queue persistence (WI-10) writes ~/.overdeck/claude-account-moves.json
// as a side effect of recordStrandedMoveFailure/queueStrandedMove, which
// moveStrandedSessions and the retry timer call — isolate every test's
// OVERDECK_HOME so none of this ever touches the real home.
let testHome: string;
let prevOverdeckHome: string | undefined;

function claudeAccountMovesFile(): string {
  return join(testHome, 'claude-account-moves.json');
}

beforeEach(() => {
  prevOverdeckHome = process.env['OVERDECK_HOME'];
  testHome = mkdtempSync(join(tmpdir(), 'claude-account-sessions-home-'));
  process.env['OVERDECK_HOME'] = testHome;
});

afterEach(async () => {
  await flushClaudeAccountMovesForTests(); // every pending write settles before the temp home goes away
  resetClaudeAccountSessionsForTests();
  setStrandedMoveDepsForTests(null);
  if (prevOverdeckHome === undefined) delete process.env['OVERDECK_HOME'];
  else process.env['OVERDECK_HOME'] = prevOverdeckHome;
  rmSync(testHome, { recursive: true, force: true });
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

  it('clears a failure entry once the key is live but no longer stranded (recovered by another path)', async () => {
    recordStrandedMoveFailure('agent-pan-1', { kind: 'work', label: 'PAN-1', issueId: 'PAN-1', error: 'boom' });
    // Live, and current-account stamp with no refusal: not a stranded row.
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, { accountUuid: SIGN_IN.accountUuid, organizationUuid: SIGN_IN.organizationUuid, launchedAt: '2026-12-09T10:00:00.000Z' }]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([]);

    // The clear persists: a later tick with the pane gone no longer shows it.
    const goneDeps = stubDeps([], [], [], []);
    const afterGone = await listStrandedSessions(goneDeps, { fresh: true });
    expect(afterGone.sessions).toEqual([]);
  });

  it('drops a failure entry whose agent state no longer exists', async () => {
    recordStrandedMoveFailure('agent-pan-deleted', { kind: 'work', label: 'PAN-deleted', issueId: 'PAN-deleted', error: 'boom' });
    const deps: Partial<StrandedDeps> = { ...stubDeps([], [], [], []), agentStateFileExists: () => false };

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([]);
  });

  it('drops a failure entry whose conversation row no longer exists', async () => {
    recordStrandedMoveFailure('conv-deleted', { kind: 'conversation', label: 'conv-deleted', issueId: null, error: 'boom' });
    const deps = stubDeps([], [], [], []);

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([]);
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

describe('listStrandedSessions: link ids (PAN-6359)', () => {
  it('fills conversationId and agentId on live rows', async () => {
    const conversation = conv('conv-a', { id: 42 });
    const workAgent = agent('agent-pan-1', 'work');
    const stamps = new Map([[conversation.tmuxSession, OLD_ACCOUNT], [workAgent.id, OLD_ACCOUNT]]);
    const deps = stubDeps([workAgent], [conversation], [workAgent.id], [conversation.tmuxSession], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toContainEqual(expect.objectContaining({ key: 'conv-a', conversationId: 42, agentId: null }));
    expect(result.sessions).toContainEqual(
      expect.objectContaining({ key: 'agent-pan-1', agentId: 'agent-pan-1', issueId: 'PAN-agent-pan-1', conversationId: null }),
    );
  });

  it('gives the runner no issue and its own conversation id', async () => {
    const runner = agent('sequencer-runner', 'sequencer');
    const runnerConv = conv('sequencer-runner', { id: 7, status: 'ended' });
    const stamps = new Map([[runner.id, OLD_ACCOUNT]]);
    const deps = stubDeps([runner], [runnerConv], [runner.id], [], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ kind: 'runner', issueId: null, agentId: 'sequencer-runner', conversationId: 7 }),
    ]);
  });

  it('leaves conversationId null for a runner with no conversation', async () => {
    const runner = agent('sequencer-runner', 'sequencer');
    const stamps = new Map([[runner.id, OLD_ACCOUNT]]);
    const deps = stubDeps([runner], [], [runner.id], [], { stamps });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ kind: 'runner', issueId: null, agentId: 'sequencer-runner', conversationId: null }),
    ]);
  });

  it("resolves a move-failed conversation row's conversationId from its key", async () => {
    recordStrandedMoveFailure('conv-gone', { kind: 'conversation', label: 'Old chat', issueId: null, error: 'boom' });
    const deps = stubDeps([], [conv('conv-gone', { id: 99 })], [], []);

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ key: 'conv-gone', reason: 'move-failed', conversationId: 99, agentId: null }),
    ]);
  });

  it('gives a move-failed agent row its key as agentId', async () => {
    recordStrandedMoveFailure('agent-pan-gone', { kind: 'work', label: 'PAN-gone', issueId: 'PAN-gone', error: 'boom' });
    const deps = stubDeps([], [], [], []);

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ agentId: 'agent-pan-gone', conversationId: null, issueId: 'PAN-gone' }),
    ]);
  });

  it("normalizes a persisted runner entry's issueId to null", async () => {
    recordStrandedMoveFailure('sequencer-runner', { kind: 'runner', label: 'sequencer-runner', issueId: 'sequencer-runner', error: 'boom' });
    const deps = stubDeps([], [conv('sequencer-runner', { id: 7 })], [], []);

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ issueId: null, conversationId: 7, agentId: 'sequencer-runner' }),
    ]);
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

interface MoveCallLog {
  restartConversationSession: LegacyConversation[];
  conversationHarnessAlive: string[];
  stopAgent: { agentId: string; cause?: string }[];
  resumeAgent: string[];
  sleep: number[];
}

function moveStubDeps(
  base: Partial<StrandedDeps>,
  overrides: Partial<MoveDeps> = {},
): { deps: Partial<MoveDeps>; log: MoveCallLog } {
  const log: MoveCallLog = { restartConversationSession: [], conversationHarnessAlive: [], stopAgent: [], resumeAgent: [], sleep: [] };
  const deps: Partial<MoveDeps> = {
    ...base,
    restartConversationSession: async (c) => {
      log.restartConversationSession.push(c);
      return 'restarted';
    },
    conversationHarnessAlive: async (key) => {
      log.conversationHarnessAlive.push(key);
      return true;
    },
    stopAgent: async (agentId, cause) => {
      log.stopAgent.push({ agentId, cause });
      return { outcome: 'closed' };
    },
    resumeAgent: async (agentId) => {
      log.resumeAgent.push(agentId);
      return { success: true };
    },
    sleep: async (ms) => {
      log.sleep.push(ms);
    },
    ...overrides,
  };
  return { deps, log };
}

describe('moveStrandedSessions (ac1): each kind dispatches its own verb', () => {
  it('moves a conversation via restartConversationSession, a work agent via stop+resume, and a runner via stop only', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const runner = agent('sequencer-runner', 'sequencer');
    const conversation = conv('conv-stranded-1');
    const stamps = new Map([
      [workAgent.id, OLD_ACCOUNT],
      [runner.id, OLD_ACCOUNT],
      [conversation.tmuxSession, OLD_ACCOUNT],
    ]);
    const turnBoundary = new Set([workAgent.id, runner.id, conversation.tmuxSession]);
    const base = stubDeps([workAgent, runner], [conversation], [workAgent.id, runner.id], [conversation.tmuxSession], { stamps, turnBoundary });
    const { deps, log } = moveStubDeps(base);

    const result = await moveStrandedSessions(null, deps);

    expect(result.moved.sort()).toEqual([conversation.tmuxSession, runner.id, workAgent.id].sort());
    expect(result.failed).toEqual([]);
    expect(log.restartConversationSession).toHaveLength(1);
    expect(log.restartConversationSession[0]?.tmuxSession).toBe(conversation.tmuxSession);
    expect(log.stopAgent.map((c) => c.agentId).sort()).toEqual([runner.id, workAgent.id].sort());
    expect(log.resumeAgent).toEqual([workAgent.id]); // the runner is never resumed
  });

  it('re-reads turn state immediately before acting, deferring a row that went busy after the scan', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
    let checks = 0;
    // Idle at the listStrandedSessions scan (row.busy === false, the 1st check), busy on the 2nd (the move loop's re-check).
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps });
    const { deps, log } = moveStubDeps({
      ...base,
      isAtTurnBoundary: () => {
        checks += 1;
        return checks === 1;
      },
    });

    const result = await moveStrandedSessions(null, deps);

    expect(result.busy).toEqual([workAgent.id]);
    expect(result.moved).toEqual([]);
    expect(log.stopAgent).toHaveLength(0);
  });
});

describe('moveStrandedSessions (ac2): relaunch exits during the wait', () => {
  it('fails with the exited message when the harness is not alive after the real 10 s wait', async () => {
    vi.useFakeTimers();
    try {
      const conversation = conv('conv-stranded-1');
      const stamps = new Map([[conversation.tmuxSession, OLD_ACCOUNT]]);
      const base = stubDeps([], [conversation], [], [conversation.tmuxSession], { stamps, turnBoundary: new Set([conversation.tmuxSession]) });
      const deps: Partial<MoveDeps> = {
        ...base,
        restartConversationSession: async () => 'restarted',
        conversationHarnessAlive: async () => false,
      };

      // Settle the one-time persisted-moves file load (real fs I/O) before
      // the fake-timer dance below, so advanceTimersByTimeAsync(10_000) is
      // racing only the real setTimeout inside deps.sleep, not also a real
      // readFile that could still be pending when it fires.
      await listStrandedSessions(base, { fresh: true });

      const resultPromise = moveStrandedSessions(null, deps);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await resultPromise;

      expect(result.failed).toEqual([{ key: conversation.tmuxSession, error: 'The relaunched session exited; open it to see why' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('moveStrandedSessions (ac3): a move-failed agent later resumes', () => {
  it('records a resumeAgent failure, lists it move-failed, then a second move resumes it without stopAgent', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
    const liveBase = stubDeps([workAgent], [], [workAgent.id], [], { stamps, turnBoundary: new Set([workAgent.id]) });
    const { deps: deps1 } = moveStubDeps(liveBase, { resumeAgent: async () => ({ success: false, error: 'X' }) });

    const first = await moveStrandedSessions(null, deps1);
    expect(first.failed).toEqual([{ key: workAgent.id, error: 'X' }]);

    // The pane is gone from the live inventory on the next check.
    const goneBase = stubDeps([], [], [], []);
    const afterFirst = await listStrandedSessions(goneBase, { fresh: true });
    expect(afterFirst.sessions).toEqual([
      expect.objectContaining({ key: workAgent.id, reason: 'move-failed', live: false, lastError: 'X' }),
    ]);

    const { deps: deps2, log: log2 } = moveStubDeps(goneBase, { resumeAgent: async () => ({ success: true }) });
    const second = await moveStrandedSessions(null, deps2);

    expect(second.moved).toEqual([workAgent.id]);
    expect(log2.stopAgent).toHaveLength(0);

    const final = await listStrandedSessions(goneBase, { fresh: true });
    expect(final.sessions).toEqual([]);
  });
});

describe('moveStrandedSessions: discovery unavailable keeps a queued key queued', () => {
  it('does not report a key gone when both inventory readers answer null', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps });
    const { deps } = moveStubDeps({ ...base, listLivePanes: async () => null, listLiveConversationNames: async () => null });

    const result = await moveStrandedSessions([workAgent.id], deps);

    expect(result.gone).toEqual([]);
    expect(result.moved).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.busy).toEqual([]);
  });

  it('still reports a key gone when discovery answers (confirmed absent)', async () => {
    const base = stubDeps([], [], [], []);
    const { deps } = moveStubDeps(base);

    const result = await moveStrandedSessions(['agent-pan-never-existed'], deps);

    expect(result.gone).toEqual(['agent-pan-never-existed']);
  });
});

describe('moveStrandedSessions (ac4): a stopAgent failure never resumes; concurrency is guarded', () => {
  it('fails with "Could not close the old pane" and never calls resumeAgent', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps, turnBoundary: new Set([workAgent.id]) });
    const { deps, log } = moveStubDeps(base, { stopAgent: async () => ({ outcome: 'failed', reason: 'boom' }) });

    const result = await moveStrandedSessions(null, deps);

    expect(result.failed).toEqual([{ key: workAgent.id, error: 'Could not close the old pane: boom' }]);
    expect(log.resumeAgent).toHaveLength(0);
  });

  it('rejects a concurrent second call with MoveAlreadyRunningError', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { deps } = moveStubDeps(base, {
      stopAgent: async () => {
        await gate;
        return { outcome: 'closed' };
      },
    });

    const first = moveStrandedSessions(null, deps);
    await expect(moveStrandedSessions(null, {})).rejects.toThrow(MoveAlreadyRunningError);
    release();
    await first;
  });
});

describe('moveStrandedSessions (ac5): never delivers to a stranded pane', () => {
  it('never calls deliverAgentMessage or sendKeys, and never passes an operator stop cause', async () => {
    const deliveryModule = await import('../../../../lib/agents/delivery.js');
    const tmuxModule = await import('../../../../lib/tmux.js');
    const deliverSpy = vi.spyOn(deliveryModule, 'deliverAgentMessage');
    const sendKeysSpy = vi.spyOn(tmuxModule, 'sendKeys');

    const workAgent = agent('agent-pan-1', 'work');
    const runner = agent('sequencer-runner', 'sequencer');
    const conversation = conv('conv-stranded-1');
    const stamps = new Map([
      [workAgent.id, OLD_ACCOUNT],
      [runner.id, OLD_ACCOUNT],
      [conversation.tmuxSession, OLD_ACCOUNT],
    ]);
    const base = stubDeps([workAgent, runner], [conversation], [workAgent.id, runner.id], [conversation.tmuxSession], { stamps, turnBoundary: new Set([workAgent.id, runner.id, conversation.tmuxSession]) });
    const { deps, log } = moveStubDeps(base);

    await moveStrandedSessions(null, deps);

    expect(deliverSpy).not.toHaveBeenCalled();
    expect(sendKeysSpy).not.toHaveBeenCalled();
    expect(log.stopAgent.every((c) => c.cause === undefined || c.cause === 'system')).toBe(true);

    deliverSpy.mockRestore();
    sendKeysSpy.mockRestore();
  });
});

describe('move queue (ac1): a busy row is retried on the 15 s tick alone', () => {
  it('moves the row once it is no longer busy, with no second caller request', async () => {
    vi.useFakeTimers();
    try {
      const workAgent = agent('agent-pan-1', 'work');
      const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
      let busy = true;
      const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps });
      const { deps, log } = moveStubDeps({ ...base, isAtTurnBoundary: (key) => key === workAgent.id && !busy });

      const first = await moveStrandedSessions(null, deps);
      expect(first.busy).toEqual([workAgent.id]);
      expect(log.stopAgent).toHaveLength(0);

      busy = false;
      setStrandedMoveDepsForTests(deps);
      await vi.advanceTimersByTimeAsync(15_000);

      expect(log.stopAgent.map((c) => c.agentId)).toEqual([workAgent.id]);
      expect(log.resumeAgent).toEqual([workAgent.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('move queue (ac2): 30-minute expiry', () => {
  it('converts a key still busy after 30 minutes into a move-failed row', async () => {
    vi.useFakeTimers();
    try {
      const workAgent = agent('agent-pan-1', 'work');
      const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
      const liveBase = stubDeps([workAgent], [], [workAgent.id], [], { stamps }); // empty turnBoundary: always busy
      const { deps } = moveStubDeps(liveBase);
      setStrandedMoveDepsForTests(deps);

      const first = await moveStrandedSessions(null, deps);
      expect(first.busy).toEqual([workAgent.id]);

      // Step in 15 s ticks rather than one big advance: each tick's
      // moveStrandedSessions ends in a real fs write (pendingPersist), and a
      // single multi-minute advanceTimersByTimeAsync can fire the next
      // scheduled tick before that real I/O — and the moveRunning reset in
      // its `finally` — has settled, since the retry timer's callback fires
      // queueTick() without the fake-timer engine able to await it.
      for (let elapsed = 0; elapsed <= 30 * 60 * 1000; elapsed += 15_000) {
        await vi.advanceTimersByTimeAsync(15_000);
        await flushClaudeAccountMovesForTests();
      }

      // By now the pane itself has also left the live inventory.
      const goneBase = stubDeps([], [], [], []);
      const result = await listStrandedSessions(goneBase, { fresh: true });

      expect(result.sessions).toEqual([
        expect.objectContaining({
          key: workAgent.id,
          reason: 'move-failed',
          lastError: 'Still busy after 30 minutes; click Move now to retry',
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('move queue (ac3): a persisted failure survives a reset', () => {
  it('loads the failed row from disk after reset, and a later successful move removes it from the file', async () => {
    recordStrandedMoveFailure('agent-pan-gone', { kind: 'work', label: 'PAN-gone', issueId: 'PAN-gone', error: 'boom' });
    await flushClaudeAccountMovesForTests();

    const onDisk = JSON.parse(await readFile(claudeAccountMovesFile(), 'utf-8'));
    expect(onDisk.failed['agent-pan-gone']).toBeDefined();

    resetClaudeAccountSessionsForTests();

    const goneBase = stubDeps([], [], [], []);
    const result = await listStrandedSessions(goneBase, { fresh: true });
    expect(result.sessions).toEqual([
      expect.objectContaining({ key: 'agent-pan-gone', reason: 'move-failed', lastError: 'boom' }),
    ]);

    const { deps } = moveStubDeps(goneBase, { resumeAgent: async () => ({ success: true }) });
    const move = await moveStrandedSessions(null, deps);
    expect(move.moved).toEqual(['agent-pan-gone']);

    const afterMove = JSON.parse(await readFile(claudeAccountMovesFile(), 'utf-8'));
    expect(afterMove.failed['agent-pan-gone']).toBeUndefined();
  });
});

describe('move queue (ac4): a persisted queued key resumes after reset', () => {
  it('moves a queued key loaded from the file on the next tick', async () => {
    vi.useFakeTimers();
    try {
      const workAgent = agent('agent-pan-1', 'work');
      await writeFile(
        claudeAccountMovesFile(),
        JSON.stringify({
          failed: {},
          queued: { [workAgent.id]: { kind: 'work', label: 'PAN-agent-pan-1', issueId: 'PAN-agent-pan-1', queuedAt: Date.now() } },
        }),
        { mode: 0o600 },
      );
      resetClaudeAccountSessionsForTests();

      const stamps = new Map([[workAgent.id, OLD_ACCOUNT]]);
      const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps, turnBoundary: new Set([workAgent.id]) });
      const { deps, log } = moveStubDeps(base);
      setStrandedMoveDepsForTests(deps);

      await listStrandedSessions(base, { fresh: true }); // triggers the one-time load, which starts the timer
      await vi.advanceTimersByTimeAsync(15_000);

      expect(log.stopAgent.map((c) => c.agentId)).toEqual([workAgent.id]);
      expect(log.resumeAgent).toEqual([workAgent.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('move queue (ac5): the persisted file has no account identity, mode 0600', () => {
  it('never writes an account uuid/org/email, and the file mode is 0600', async () => {
    recordStrandedMoveFailure('agent-pan-1', { kind: 'work', label: 'PAN-pan-1', issueId: 'PAN-pan-1', error: 'boom' });
    await flushClaudeAccountMovesForTests();

    const raw = await readFile(claudeAccountMovesFile(), 'utf-8');
    expect(raw).not.toContain(SIGN_IN.accountUuid);
    expect(raw).not.toContain(SIGN_IN.organizationUuid as string);
    expect(raw).not.toContain(OLD_ACCOUNT.accountUuid);
    expect(raw).not.toContain(OLD_ACCOUNT.organizationUuid as string);
    expect(raw).not.toContain('@');

    const mode = statSync(claudeAccountMovesFile()).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

// ─── PAN-6360: move a stranded session when it is next used ─────────────────

const REFUSED_NOW: TranscriptAccountEvidence = { owner: null, refusedAt: '2026-12-09T19:00:00.000Z' };

function useStubDeps(
  base: Partial<StrandedDeps>,
  overrides: Partial<UseMoveDeps> = {},
): { deps: Partial<UseMoveDeps>; log: MoveCallLog & { composerWaits: string[]; redrives: { key: string; message: string }[] } } {
  const { deps: moveDeps, log: moveLog } = moveStubDeps(base);
  const log = Object.assign(moveLog, { composerWaits: [] as string[], redrives: [] as { key: string; message: string }[] });
  const deps: Partial<UseMoveDeps> = {
    ...moveDeps,
    waitForConversationComposer: async (key) => {
      log.composerWaits.push(key);
      return true;
    },
    deliverToConversation: async (c, message) => {
      log.redrives.push({ key: c.tmuxSession, message });
      return true;
    },
    ...overrides,
  };
  return { deps, log };
}

describe('moveStrandedSessionForUse (PAN-6360 D-2)', () => {
  it('answers not-stranded for an unlisted key and moves nothing', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], { turnBoundary: new Set([workAgent.id]) });
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(workAgent.id, 'message', deps)).toEqual({ outcome: 'not-stranded' });
    expect(log.stopAgent).toHaveLength(0);
  });

  it('never interrupts a busy row (FR-5)', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps: new Map([[workAgent.id, OLD_ACCOUNT]]) });
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(workAgent.id, 'message', deps)).toEqual({ outcome: 'busy' });
    expect(log.stopAgent).toHaveLength(0);
  });

  it('moves only that key, through stop and resume', async () => {
    const a = agent('agent-pan-1', 'work');
    const b = agent('agent-pan-2', 'work');
    const stamps = new Map([[a.id, OLD_ACCOUNT], [b.id, OLD_ACCOUNT]]);
    const base = stubDeps([a, b], [], [a.id, b.id], [], { stamps, turnBoundary: new Set([a.id, b.id]) });
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(a.id, 'message', deps)).toEqual({ outcome: 'moved' });
    expect(log.stopAgent.map((c) => c.agentId)).toEqual([a.id]);
    expect(log.resumeAgent).toEqual([a.id]);
  });

  it('reports a failed move with its error and records it on the banner row (FR-6)', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps: new Map([[workAgent.id, OLD_ACCOUNT]]), turnBoundary: new Set([workAgent.id]) });
    const { deps } = useStubDeps(base, { resumeAgent: async () => ({ success: false, error: 'no session id' }) });

    expect(await moveStrandedSessionForUse(workAgent.id, 'message', deps)).toEqual({ outcome: 'failed', error: 'no session id' });
    const listed = await listStrandedSessions(base, { fresh: true });
    expect(listed.sessions).toEqual([expect.objectContaining({ key: workAgent.id, lastError: 'no session id' })]);
  });

  it('a moved conversation whose composer does not appear fails without a banner failure (FR-4a)', async () => {
    const conversation = conv('conv-stranded-1');
    const base = stubDeps([], [conversation], [], [conversation.tmuxSession], {
      stamps: new Map([[conversation.tmuxSession, OLD_ACCOUNT]]),
      turnBoundary: new Set([conversation.tmuxSession]),
    });
    const { deps, log } = useStubDeps(base, { waitForConversationComposer: async () => false });

    const outcome = await moveStrandedSessionForUse(conversation.tmuxSession, 'composer', deps);

    expect(outcome).toEqual({ outcome: 'failed', error: expect.stringContaining('composer did not appear') });
    expect(log.restartConversationSession).toHaveLength(1);
    // The move itself succeeded: the session moved, so it is no longer listed.
    const listed = await listStrandedSessions(stubDeps([], [conversation], [], [conversation.tmuxSession]), { fresh: true });
    expect(listed.sessions).toEqual([]);
  });

  it('a moved runner is only stopped, so the caller does not deliver to it', async () => {
    const runner = agent('sequencer-runner', 'sequencer');
    const base = stubDeps([runner], [], [runner.id], [], { stamps: new Map([[runner.id, OLD_ACCOUNT]]), turnBoundary: new Set([runner.id]) });
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(runner.id, 'message', deps)).toEqual({ outcome: 'failed', error: expect.stringContaining('next run') });
    expect(log.resumeAgent).toEqual([]);
  });

  it('waits for a running move, then moves its own key', async () => {
    const a = agent('agent-pan-1', 'work');
    const b = agent('agent-pan-2', 'work');
    const stamps = new Map([[a.id, OLD_ACCOUNT], [b.id, OLD_ACCOUNT]]);
    const base = stubDeps([a, b], [], [a.id, b.id], [], { stamps, turnBoundary: new Set([a.id, b.id]) });
    let releaseA: () => void = () => {};
    const aBlocked = new Promise<void>((resolve) => { releaseA = resolve; });
    const { deps, log } = useStubDeps(base, {
      resumeAgent: async (id) => {
        log.resumeAgent.push(id);
        if (id === a.id) await aBlocked;
        return { success: true };
      },
    });

    const first = moveStrandedSessions([a.id], deps);
    await vi.waitFor(() => expect(log.resumeAgent).toEqual([a.id]));
    const second = moveStrandedSessionForUse(b.id, 'message', deps);
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.stopAgent.map((c) => c.agentId)).toEqual([a.id]); // b waits for a

    releaseA();
    await first;
    expect(await second).toEqual({ outcome: 'moved' });
    expect(log.resumeAgent).toEqual([a.id, b.id]);
  });

  it('gives up after 30 s behind a running move and lets the delivery go ahead (NFR-2)', async () => {
    const a = agent('agent-pan-1', 'work');
    const b = agent('agent-pan-2', 'work');
    const stamps = new Map([[a.id, OLD_ACCOUNT], [b.id, OLD_ACCOUNT]]);
    const base = stubDeps([a, b], [], [a.id, b.id], [], { stamps, turnBoundary: new Set([a.id, b.id]) });
    let releaseA: () => void = () => {};
    const aBlocked = new Promise<void>((resolve) => { releaseA = resolve; });
    const { deps, log } = useStubDeps(base, {
      resumeAgent: async (id) => {
        log.resumeAgent.push(id);
        if (id === a.id) await aBlocked;
        return { success: true };
      },
    });
    await listStrandedSessions(base, { fresh: true }); // settle the one-time persisted-file load before fake timers

    vi.useFakeTimers();
    try {
      const first = moveStrandedSessions([a.id], deps);
      await vi.waitFor(() => expect(log.resumeAgent).toEqual([a.id]));
      const second = moveStrandedSessionForUse(b.id, 'message', deps);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await second).toEqual({ outcome: 'skipped' });
      expect(log.stopAgent.map((c) => c.agentId)).toEqual([a.id]);
      releaseA();
      await first;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('refusal watcher (PAN-6360 FR-4)', () => {
  function refusedConversationSetup(overrides: Partial<UseMoveDeps> = {}) {
    const conversation = conv('conv-refused-1');
    const base = stubDeps([], [conversation], [], [conversation.tmuxSession], {
      stamps: new Map([[conversation.tmuxSession, OLD_ACCOUNT]]),
      evidence: new Map([[conversation.tmuxSession, REFUSED_NOW]]),
    });
    return { conversation, base, ...useStubDeps(base, overrides) };
  }

  it('the 15 s tick moves a refused conversation, then delivers the re-drive note', async () => {
    const { conversation, base, deps, log } = refusedConversationSetup();
    await listStrandedSessions(base, { fresh: true }); // settle the one-time persisted-file load before fake timers
    setStrandedMoveDepsForTests(deps);

    vi.useFakeTimers();
    try {
      startClaudeAccountUseTriggers();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(log.restartConversationSession).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(log.redrives).toHaveLength(1));
    } finally {
      vi.useRealTimers();
    }

    expect(log.restartConversationSession.map((c) => c.tmuxSession)).toEqual([conversation.tmuxSession]);
    expect(log.composerWaits).toEqual([conversation.tmuxSession]);
    expect(log.redrives).toEqual([{ key: conversation.tmuxSession, message: REFUSAL_REDRIVE_MESSAGE }]);
  });

  it('a refused agent is moved and re-driven only by resumeAgent', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], {
      stamps: new Map([[workAgent.id, OLD_ACCOUNT]]),
      evidence: new Map([[workAgent.id, REFUSED_NOW]]),
    });
    const { deps, log } = useStubDeps(base);

    await runRefusalTick(deps);

    expect(log.resumeAgent).toEqual([workAgent.id]);
    expect(log.redrives).toEqual([]);
  });

  it('skips a refused row that already has a failure (no retry loop)', async () => {
    const { conversation, deps, log } = refusedConversationSetup();
    recordStrandedMoveFailure(conversation.tmuxSession, { kind: 'conversation', label: 'x', issueId: null, error: 'boom' });

    await runRefusalTick(deps);

    expect(log.restartConversationSession).toHaveLength(0);
  });

  it('a session refused again within 30 minutes becomes a failure instead of moving again', async () => {
    const { conversation, base, deps, log } = refusedConversationSetup();
    await listStrandedSessions(base, { fresh: true });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      await runRefusalTick(deps); // moves; the stubs still report a refusal after it
      await vi.advanceTimersByTimeAsync(15_000);
      await runRefusalTick(deps);
      expect(log.restartConversationSession).toHaveLength(1);
      const listed = await listStrandedSessions(base, { fresh: true });
      expect(listed.sessions).toEqual([expect.objectContaining({
        key: conversation.tmuxSession,
        lastError: 'Refused again after an automatic move; click Move now to retry',
      })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('after 30 minutes a new refusal is moved automatically again', async () => {
    const { base, deps, log } = refusedConversationSetup();
    await listStrandedSessions(base, { fresh: true });

    vi.useFakeTimers();
    try {
      vi.setSystemTime(NOW);
      await runRefusalTick(deps);
      vi.setSystemTime(NOW + 30 * 60 * 1000 + 1);
      await runRefusalTick(deps);
      expect(log.restartConversationSession).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ensureOnCurrentClaudeAccount with the registered mover (PAN-6360 D-1)', () => {
  it('routes through the dashboard mover once startClaudeAccountUseTriggers registered it', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], { stamps: new Map([[workAgent.id, OLD_ACCOUNT]]), turnBoundary: new Set([workAgent.id]) });
    const { deps, log } = useStubDeps(base);
    setStrandedMoveDepsForTests(deps);
    startClaudeAccountUseTriggers();

    expect(await ensureOnCurrentClaudeAccount(workAgent.id, 'message')).toEqual({ outcome: 'moved' });
    expect(log.resumeAgent).toEqual([workAgent.id]);
  });
});
