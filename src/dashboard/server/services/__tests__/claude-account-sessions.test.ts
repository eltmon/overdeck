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
  moveStrandedSession,
  MoveAlreadyRunningError,
  recordStrandedMoveFailure,
  resetClaudeAccountSessionsForTests,
  setStrandedMoveDepsForTests,
  moveStrandedSessionForUse,
  startClaudeAccountUseTriggers,
  type MoveDeps,
  type StrandedDeps,
  type UseMoveDeps,
} from '../claude-account-sessions.js';
import { ensureOnCurrentClaudeAccount } from '../../../../lib/claude-account-use.js';

// PAN-6352 / PAN-8182: Claude Code sessions refused for an old sign-in, plus failed-move rows.

const NOW = new Date('2026-12-09T20:00:00.000Z').getTime();
const SIGN_IN: ClaudeSignInIdentity = { accountUuid: 'uuid-signed-in-current', organizationUuid: 'org-current' };
const OLD_ACCOUNT: ClaudeLaunchAccount = { accountUuid: 'uuid-old-account', organizationUuid: 'org-old', launchedAt: '2026-12-09T10:00:00.000Z' };
const REFUSED: TranscriptAccountEvidence = { refusedAt: '2026-12-09T19:00:00.000Z' };

/** Every key launched on the old account and refused since: the only live state that is stranded. */
function refused(...keys: string[]): Pick<StubState, 'stamps' | 'evidence'> {
  return { stamps: new Map(keys.map((key) => [key, OLD_ACCOUNT])), evidence: new Map(keys.map((key) => [key, REFUSED])) };
}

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
    sequencerAgentId: async () => 'sequencer-runner',
    agentStateFileExists: () => true,
  };
  return deps;
}

// recordStrandedMoveFailure, which moveStrandedSession calls, writes
// ~/.overdeck/claude-account-moves.json — isolate every test's OVERDECK_HOME
// so none of this ever touches the real home.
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
  it('returns conversation, work, plan, review, runner and agent rows, all refused on an old account', async () => {
    const agents = [
      agent('agent-pan-1', 'work'),
      agent('agent-pan-2-plan', 'plan'),
      agent('agent-pan-3-review', 'review'),
      agent('sequencer-runner', 'sequencer'),
      agent('agent-worker-7', 'worker'),
    ];
    const conversation = conv('conv-stranded-1');
    const deps = stubDeps(
      agents,
      [conversation],
      agents.map((a) => a.id),
      [conversation.tmuxSession],
      refused(...agents.map((a) => a.id), conversation.tmuxSession),
    );

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.signedIn).toBe(true);
    const kinds = result.sessions.map((s) => s.kind).sort();
    expect(kinds).toEqual(['agent', 'conversation', 'plan', 'review', 'runner', 'work']);
    expect(result.sessions.every((s) => s.reason === 'refused')).toBe(true);
    expect(result.sessions.every((s) => s.live)).toBe(true);
  });
});

describe('listStrandedSessions (ac2): refusal vs. stamp ordering', () => {
  it('lists a refusal newer than the stamp as refused', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, { ...OLD_ACCOUNT, accountUuid: SIGN_IN.accountUuid, organizationUuid: SIGN_IN.organizationUuid, launchedAt: '2026-12-09T10:00:00.000Z' }]]);
    const evidence = new Map([[a.id, { refusedAt: '2026-12-09T11:00:00.000Z' } as TranscriptAccountEvidence]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps, evidence });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key: a.id, reason: 'refused' });
  });

  it('does not list a recovered session whose refusal predates its stamp', async () => {
    const a = agent('agent-pan-1', 'work');
    const stamps = new Map([[a.id, { ...OLD_ACCOUNT, accountUuid: SIGN_IN.accountUuid, organizationUuid: SIGN_IN.organizationUuid, launchedAt: '2026-12-09T12:00:00.000Z' }]]);
    const evidence = new Map([[a.id, { refusedAt: '2026-12-09T11:00:00.000Z' } as TranscriptAccountEvidence]]);
    const deps = stubDeps([a], [], [a.id], [], { stamps, evidence });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(0);
  });
});

describe('listStrandedSessions (ac3): panes that were not refused, excluded panes', () => {
  it('does not list a pane launched on another account that was not refused (PAN-8182)', async () => {
    const a = agent('agent-pan-1', 'work');
    const conversation = conv('conv-1');
    const stamps = new Map([[a.id, OLD_ACCOUNT], [conversation.tmuxSession, OLD_ACCOUNT]]);
    const evidence = new Map([[a.id, { refusedAt: null }]]);
    const deps = stubDeps([a], [conversation], [a.id], [conversation.tmuxSession], { stamps, evidence });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([]);
  });

  it('lists a refused pane that has no launch stamp', async () => {
    const a = agent('agent-pan-1', 'work');
    const deps = stubDeps([a], [], [a.id], [], { evidence: new Map([[a.id, REFUSED]]) });

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([expect.objectContaining({ key: a.id, reason: 'refused', live: true })]);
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
    const deps = stubDeps([], [agentConv], [], [agentConv.tmuxSession], refused(agentConv.tmuxSession));

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(0);
  });

  it('never lists a codex pane', async () => {
    const a = agent('agent-pan-1', 'work', { harness: 'codex', model: 'gpt-5.5' });
    const deps = stubDeps([a], [], [a.id], [], refused(a.id));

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
    const deps = stubDeps([a], [], [a.id], [], refused(a.id));

    await listStrandedSessions(deps, { fresh: true });

    expect(deps.lastSkip).toBeDefined();
    expect(deps.lastSkip!('agent-pan-1')).toBe(false);
    expect(deps.lastSkip!('agent-pan-not-live')).toBe(true);
  });
});

describe('listStrandedSessions (ac5): no account identity in the response', () => {
  it('never carries the signed-in or stamped account uuids/orgs in JSON', async () => {
    const a = agent('agent-pan-1', 'work');
    const deps = stubDeps([a], [], [a.id], [], refused(a.id));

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
    const deps = stubDeps([], [conversation], [], [conversation.tmuxSession], refused(conversation.tmuxSession));

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toHaveLength(1);
    expect(result.sessions[0]).toMatchObject({ key: conversation.tmuxSession, kind: 'conversation' });
  });
});

describe('listStrandedSessions: link ids (PAN-6359)', () => {
  it('fills conversationId and agentId on live rows', async () => {
    const conversation = conv('conv-a', { id: 42 });
    const workAgent = agent('agent-pan-1', 'work');
    const deps = stubDeps([workAgent], [conversation], [workAgent.id], [conversation.tmuxSession], refused(conversation.tmuxSession, workAgent.id));

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toContainEqual(expect.objectContaining({ key: 'conv-a', conversationId: 42, agentId: null }));
    expect(result.sessions).toContainEqual(
      expect.objectContaining({ key: 'agent-pan-1', agentId: 'agent-pan-1', issueId: 'PAN-agent-pan-1', conversationId: null }),
    );
  });

  it('gives the runner no issue and its own conversation id', async () => {
    const runner = agent('sequencer-runner', 'sequencer');
    const runnerConv = conv('sequencer-runner', { id: 7, status: 'ended' });
    const deps = stubDeps([runner], [runnerConv], [runner.id], [], refused(runner.id));

    const result = await listStrandedSessions(deps, { fresh: true });

    expect(result.sessions).toEqual([
      expect.objectContaining({ kind: 'runner', issueId: null, agentId: 'sequencer-runner', conversationId: 7 }),
    ]);
  });

  it('leaves conversationId null for a runner with no conversation', async () => {
    const runner = agent('sequencer-runner', 'sequencer');
    const deps = stubDeps([runner], [], [runner.id], [], refused(runner.id));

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

describe('moveStrandedSession (ac1): each kind dispatches its own verb', () => {
  it('moves a conversation via restartConversationSession, a work agent via stop+resume, and a runner via stop only', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const runner = agent('sequencer-runner', 'sequencer');
    const conversation = conv('conv-stranded-1');
    const base = stubDeps([workAgent, runner], [conversation], [workAgent.id, runner.id], [conversation.tmuxSession], refused(workAgent.id, runner.id, conversation.tmuxSession));
    const { deps, log } = moveStubDeps(base);

    for (const key of [conversation.tmuxSession, workAgent.id, runner.id]) {
      expect(await moveStrandedSession(key, deps)).toEqual({ moved: [key], gone: [], failed: [] });
    }

    expect(log.restartConversationSession).toHaveLength(1);
    expect(log.restartConversationSession[0]?.tmuxSession).toBe(conversation.tmuxSession);
    expect(log.stopAgent.map((c) => c.agentId).sort()).toEqual([runner.id, workAgent.id].sort());
    expect(log.resumeAgent).toEqual([workAgent.id]); // the runner is never resumed
  });
});

describe('moveStrandedSession (ac2): relaunch exits during the wait', () => {
  it('fails with the exited message when the harness is not alive after the real 10 s wait', async () => {
    vi.useFakeTimers();
    try {
      const conversation = conv('conv-stranded-1');
      const base = stubDeps([], [conversation], [], [conversation.tmuxSession], refused(conversation.tmuxSession));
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

      const resultPromise = moveStrandedSession(conversation.tmuxSession, deps);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await resultPromise;

      expect(result.failed).toEqual([{ key: conversation.tmuxSession, error: 'The relaunched session exited; open it to see why' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('moveStrandedSession (ac3): a move-failed agent later resumes', () => {
  it('records a resumeAgent failure, lists it move-failed, then a second move resumes it without stopAgent', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const liveBase = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps: deps1 } = moveStubDeps(liveBase, { resumeAgent: async () => ({ success: false, error: 'X' }) });

    const first = await moveStrandedSession(workAgent.id, deps1);
    expect(first.failed).toEqual([{ key: workAgent.id, error: 'X' }]);

    // The pane is gone from the live inventory on the next check.
    const goneBase = stubDeps([], [], [], []);
    const afterFirst = await listStrandedSessions(goneBase, { fresh: true });
    expect(afterFirst.sessions).toEqual([
      expect.objectContaining({ key: workAgent.id, reason: 'move-failed', live: false, lastError: 'X' }),
    ]);

    const { deps: deps2, log: log2 } = moveStubDeps(goneBase, { resumeAgent: async () => ({ success: true }) });
    const second = await moveStrandedSession(workAgent.id, deps2);

    expect(second.moved).toEqual([workAgent.id]);
    expect(log2.stopAgent).toHaveLength(0);

    const final = await listStrandedSessions(goneBase, { fresh: true });
    expect(final.sessions).toEqual([]);
  });
});

describe('moveStrandedSession: discovery unavailable', () => {
  it('does not report a key gone when both inventory readers answer null', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps } = moveStubDeps({ ...base, listLivePanes: async () => null, listLiveConversationNames: async () => null });

    const result = await moveStrandedSession(workAgent.id, deps);

    expect(result.gone).toEqual([]);
    expect(result.moved).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('still reports a key gone when discovery answers (confirmed absent)', async () => {
    const base = stubDeps([], [], [], []);
    const { deps } = moveStubDeps(base);

    const result = await moveStrandedSession('agent-pan-never-existed', deps);

    expect(result.gone).toEqual(['agent-pan-never-existed']);
  });
});

describe('moveStrandedSession (ac4): a stopAgent failure never resumes; concurrency is guarded', () => {
  it('fails with "Could not close the old pane" and never calls resumeAgent', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps, log } = moveStubDeps(base, { stopAgent: async () => ({ outcome: 'failed', reason: 'boom' }) });

    const result = await moveStrandedSession(workAgent.id, deps);

    expect(result.failed).toEqual([{ key: workAgent.id, error: 'Could not close the old pane: boom' }]);
    expect(log.resumeAgent).toHaveLength(0);
  });

  it('rejects a concurrent second call with MoveAlreadyRunningError', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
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

    const first = moveStrandedSession(workAgent.id, deps);
    await expect(moveStrandedSession(workAgent.id, {})).rejects.toThrow(MoveAlreadyRunningError);
    release();
    await first;
  });
});

describe('moveStrandedSession: a verb that fails', () => {
  it('fails a conversation whose restart failed, without the alive check', async () => {
    const conversation = conv('conv-stranded-1');
    const base = stubDeps([], [conversation], [], [conversation.tmuxSession], refused(conversation.tmuxSession));
    const { deps, log } = moveStubDeps(base, { restartConversationSession: async () => 'failed' });

    const result = await moveStrandedSession(conversation.tmuxSession, deps);

    expect(result).toEqual({ moved: [], gone: [], failed: [{ key: conversation.tmuxSession, error: 'Restart failed; see the dashboard log' }] });
    expect(log.conversationHarnessAlive).toEqual([]);
  });

  it('reports a verb that throws as a failure and releases the lock for the next move', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps } = moveStubDeps(base, { stopAgent: async () => { throw new Error('state.json is unreadable'); } });

    const result = await moveStrandedSession(workAgent.id, deps);

    expect(result.failed).toEqual([{ key: workAgent.id, error: 'state.json is unreadable' }]);
    const listed = await listStrandedSessions(base, { fresh: true });
    expect(listed.sessions).toEqual([expect.objectContaining({ key: workAgent.id, lastError: 'state.json is unreadable' })]);
    expect((await moveStrandedSession(workAgent.id, moveStubDeps(base).deps)).moved).toEqual([workAgent.id]);
  });

  it('fails a runner that could not be stopped, and still does not resume it', async () => {
    const runner = agent('sequencer-runner', 'sequencer');
    const base = stubDeps([runner], [], [runner.id], [], refused(runner.id));
    const { deps, log } = moveStubDeps(base, { stopAgent: async () => ({ outcome: 'failed', reason: 'pane did not close' }) });

    const result = await moveStrandedSession(runner.id, deps);

    expect(result.failed).toEqual([{ key: runner.id, error: 'pane did not close' }]);
    expect(log.resumeAgent).toEqual([]);
  });
});

describe('moveStrandedSession (ac5): never delivers to a stranded pane', () => {
  it('never calls deliverAgentMessage or sendKeys, and never passes an operator stop cause', async () => {
    const deliveryModule = await import('../../../../lib/agents/delivery.js');
    const tmuxModule = await import('../../../../lib/tmux.js');
    const deliverSpy = vi.spyOn(deliveryModule, 'deliverAgentMessage');
    const sendKeysSpy = vi.spyOn(tmuxModule, 'sendKeys');

    const workAgent = agent('agent-pan-1', 'work');
    const runner = agent('sequencer-runner', 'sequencer');
    const conversation = conv('conv-stranded-1');
    const base = stubDeps([workAgent, runner], [conversation], [workAgent.id, runner.id], [conversation.tmuxSession], refused(workAgent.id, runner.id, conversation.tmuxSession));
    const { deps, log } = moveStubDeps(base);

    for (const key of [conversation.tmuxSession, workAgent.id, runner.id]) await moveStrandedSession(key, deps);

    expect(deliverSpy).not.toHaveBeenCalled();
    expect(sendKeysSpy).not.toHaveBeenCalled();
    expect(log.stopAgent.every((c) => c.cause === undefined || c.cause === 'system')).toBe(true);

    deliverSpy.mockRestore();
    sendKeysSpy.mockRestore();
  });
});

describe('persisted failures: a persisted failure survives a reset', () => {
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
    const move = await moveStrandedSession('agent-pan-gone', deps);
    expect(move.moved).toEqual(['agent-pan-gone']);

    const afterMove = JSON.parse(await readFile(claudeAccountMovesFile(), 'utf-8'));
    expect(afterMove.failed['agent-pan-gone']).toBeUndefined();
  });
});

describe('nothing moves by itself (PAN-8182 D-2)', () => {
  it('ignores a persisted queue and moves nothing on its own', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    await writeFile(
      claudeAccountMovesFile(),
      JSON.stringify({
        failed: {},
        queued: { [workAgent.id]: { kind: 'work', label: 'PAN-1', issueId: 'PAN-1', queuedAt: NOW } },
      }),
      { mode: 0o600 },
    );
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps, log } = moveStubDeps(base);
    setStrandedMoveDepsForTests(deps);

    vi.useFakeTimers();
    try {
      startClaudeAccountUseTriggers();
      const loaded = await listStrandedSessions(deps, { fresh: true });
      expect(loaded.sessions).toEqual([expect.objectContaining({ key: workAgent.id, reason: 'refused' })]);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
    } finally {
      vi.useRealTimers();
    }
    expect(log).toEqual({ restartConversationSession: [], conversationHarnessAlive: [], stopAgent: [], resumeAgent: [], sleep: [] });

    recordStrandedMoveFailure('agent-pan-2', { kind: 'work', label: 'PAN-2', issueId: 'PAN-2', error: 'boom' });
    await flushClaudeAccountMovesForTests();
    expect(Object.keys(JSON.parse(await readFile(claudeAccountMovesFile(), 'utf-8')))).toEqual(['failed']);
  });
});

describe('persisted failures: the persisted file has no account identity, mode 0600', () => {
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

function useStubDeps(
  base: Partial<StrandedDeps>,
  overrides: Partial<UseMoveDeps> = {},
): { deps: Partial<UseMoveDeps>; log: MoveCallLog & { composerWaits: string[] } } {
  const { deps: moveDeps, log: moveLog } = moveStubDeps(base);
  const log = Object.assign(moveLog, { composerWaits: [] as string[] });
  const deps: Partial<UseMoveDeps> = {
    ...moveDeps,
    waitForConversationComposer: async (key) => {
      log.composerWaits.push(key);
      return true;
    },
    ...overrides,
  };
  return { deps, log };
}

describe('moveStrandedSessionForUse (PAN-6360 D-2)', () => {
  it('answers not-stranded for an unlisted key and moves nothing', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], []);
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(workAgent.id, 'message', deps)).toEqual({ outcome: 'not-stranded' });
    expect(log.stopAgent).toHaveLength(0);
  });

  it.each(['composer', 'message', 'resume'] as const)('a use (%s) of a pane launched on another account is not-stranded and restarts nothing (PAN-8182)', async (trigger) => {
    const workAgent = agent('agent-pan-1', 'work');
    const conversation = conv('conv-1');
    const stamps = new Map([[workAgent.id, OLD_ACCOUNT], [conversation.tmuxSession, OLD_ACCOUNT]]);
    const base = stubDeps([workAgent], [conversation], [workAgent.id], [conversation.tmuxSession], { stamps });
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(workAgent.id, trigger, deps)).toEqual({ outcome: 'not-stranded' });
    expect(await moveStrandedSessionForUse(conversation.tmuxSession, trigger, deps)).toEqual({ outcome: 'not-stranded' });
    expect(log.stopAgent).toEqual([]);
    expect(log.resumeAgent).toEqual([]);
    expect(log.restartConversationSession).toEqual([]);
  });

  it('moves an agent and a conversation refused after the cached list was read', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const conversation = conv('conv-1');
    const evidence = new Map<string, TranscriptAccountEvidence | null>();
    const base = stubDeps([workAgent], [conversation], [workAgent.id], [conversation.tmuxSession], { evidence });
    const { deps, log } = useStubDeps(base);

    for (const key of [workAgent.id, conversation.tmuxSession]) {
      expect((await listStrandedSessions(deps, { fresh: true })).sessions).toEqual([]); // cached for 5 s
      evidence.set(key, REFUSED);
      expect(await moveStrandedSessionForUse(key, 'message', deps)).toEqual({ outcome: 'moved' });
      evidence.delete(key);
    }
    expect(log.resumeAgent).toEqual([workAgent.id]);
    expect(log.restartConversationSession.map((c) => c.tmuxSession)).toEqual([conversation.tmuxSession]);
  });

  it('moves only that key, through stop and resume', async () => {
    const a = agent('agent-pan-1', 'work');
    const b = agent('agent-pan-2', 'work');
    const base = stubDeps([a, b], [], [a.id, b.id], [], refused(a.id, b.id));
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(a.id, 'message', deps)).toEqual({ outcome: 'moved' });
    expect(log.stopAgent.map((c) => c.agentId)).toEqual([a.id]);
    expect(log.resumeAgent).toEqual([a.id]);
  });

  it('reports a failed move with its error and records it on the banner row (FR-6)', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps } = useStubDeps(base, { resumeAgent: async () => ({ success: false, error: 'no session id' }) });

    expect(await moveStrandedSessionForUse(workAgent.id, 'message', deps)).toEqual({ outcome: 'failed', error: 'no session id' });
    const listed = await listStrandedSessions(base, { fresh: true });
    expect(listed.sessions).toEqual([expect.objectContaining({ key: workAgent.id, lastError: 'no session id' })]);
  });

  it('a moved conversation whose composer does not appear fails without a banner failure (FR-4a)', async () => {
    const conversation = conv('conv-stranded-1');
    const base = stubDeps([], [conversation], [], [conversation.tmuxSession], refused(conversation.tmuxSession));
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
    const base = stubDeps([runner], [], [runner.id], [], refused(runner.id));
    const { deps, log } = useStubDeps(base);

    expect(await moveStrandedSessionForUse(runner.id, 'message', deps)).toEqual({ outcome: 'failed', error: expect.stringContaining('next run') });
    expect(log.resumeAgent).toEqual([]);
  });

  it('waits for a running move, then moves its own key', async () => {
    const a = agent('agent-pan-1', 'work');
    const b = agent('agent-pan-2', 'work');
    const base = stubDeps([a, b], [], [a.id, b.id], [], refused(a.id, b.id));
    let releaseA: () => void = () => {};
    const aBlocked = new Promise<void>((resolve) => { releaseA = resolve; });
    const { deps, log } = useStubDeps(base, {
      resumeAgent: async (id) => {
        log.resumeAgent.push(id);
        if (id === a.id) await aBlocked;
        return { success: true };
      },
    });

    const first = moveStrandedSession(a.id, deps);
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
    const base = stubDeps([a, b], [], [a.id, b.id], [], refused(a.id, b.id));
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
      const first = moveStrandedSession(a.id, deps);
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

describe('ensureOnCurrentClaudeAccount with the registered mover (PAN-6360 D-1)', () => {
  it('routes through the dashboard mover once startClaudeAccountUseTriggers registered it', async () => {
    const workAgent = agent('agent-pan-1', 'work');
    const base = stubDeps([workAgent], [], [workAgent.id], [], refused(workAgent.id));
    const { deps, log } = useStubDeps(base);
    setStrandedMoveDepsForTests(deps);
    startClaudeAccountUseTriggers();

    expect(await ensureOnCurrentClaudeAccount(workAgent.id, 'message')).toEqual({ outcome: 'moved' });
    expect(log.resumeAgent).toEqual([workAgent.id]);
  });
});
