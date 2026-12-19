import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// PAN-3338: completePlanningForIssue must emit agent.status_changed(stopped)
// into the event store after a successful finalize, and must NOT do so when
// the PRD-first gate rejects the finalize. Mirrors the mocking harness in
// planning-promotion-marker-cleanup.test.ts, which is the established pattern
// for exercising completePlanningForIssue end to end.
const testState = vi.hoisted(() => ({
  projectPath: '',
  agentState: null as null | Record<string, unknown>,
  sessionAlive: false,
  prdGateOk: true,
  // PAN-3953: how the mocked spec write behaves — 'write' puts the spec on
  // disk at specPath, 'phantom' reports success without a file, 'fail' throws.
  specWrite: 'write' as 'write' | 'phantom' | 'fail',
  specPath: '',
  // PAN-4341: the plan critique gate's verdict; null passes as not-required.
  critiqueRefusal: null as null | string,
}));

vi.mock('../../../dashboard/server/routes/agents.js', () => ({
  invalidateAgentsCache: vi.fn(),
}));
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ patchIssue: vi.fn() }),
}));
vi.mock('../../../dashboard/server/services/tracker-config.js', () => ({
  getGitHubConfig: () => null,
}));
vi.mock('../../agent-enrichment.js', () => ({
  countPendingAskUserQuestionsForAgent: async () => 0,
}));
vi.mock('../../agents.js', () => ({
  getAgentState: vi.fn(() => testState.agentState),
}));
vi.mock('../../../dashboard/server/services/agent-projection.js', () => ({
  saveAgentStateAndEmitEvent: vi.fn(),
}));
vi.mock('../../activity-logger.js', () => ({
  emitActivityEntry: vi.fn(),
  emitActivityTts: vi.fn(),
  emitFinalFailure: vi.fn(async () => true),
}));
vi.mock('../../pan-dir/index.js', () => ({
  WORKSPACE_RUNTIME_DIRNAME: '.overdeck',
  asPanSpecDocument: (doc: Record<string, unknown>) => doc,
  checkPrdGate: vi.fn(() => (testState.prdGateOk
    ? { ok: true, path: '/workspace/.overdeck/drafts/test.md', lineCount: 42 }
    : { ok: false, reason: 'missing' })),
  findSpecByIssue: () => Effect.succeed(null),
  promoteWorkspacePrdDraft: () => Effect.succeed({ promoted: false, reason: 'no draft' }),
  writeSpecDocument: () => Effect.void,
  writeSpecForIssue: () => {
    if (testState.specWrite === 'fail') return Effect.fail(new Error('simulated spec write failure'));
    return Effect.sync(() => {
      const path = testState.specPath || '/state/specs/2026-08-01-PAN-3230-test.xbrief.json';
      if (testState.specWrite === 'write') {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, '{}');
      }
      return { path, filename: '2026-08-01-PAN-3230-test.xbrief.json' };
    });
  },
}));
vi.mock('../../planning/planner-handoff.js', () => ({
  recordPlanningFinalized: vi.fn(),
}));
vi.mock('../../planning/plan-critique-io.js', () => ({
  applyCritiqueGateForPromotion: vi.fn(async () => (testState.critiqueRefusal
    ? { ok: false, message: testState.critiqueRefusal, result: { ok: false, kind: 'missing', nextRound: 1, reason: testState.critiqueRefusal } }
    : { ok: true, result: { ok: true, kind: 'not-required' } })),
}));
vi.mock('../../planning/spawn-planning-session.js', () => ({
  resolveAutoSpawnOnFinalize: async (requested: unknown) => requested === true,
}));
vi.mock('../../projects.js', () => ({
  extractTeamPrefix: () => 'PAN',
  findProjectByPath: () => null,
  findProjectByTeam: () => null,
  resolveProjectFromIssueSync: () => null,
}));
vi.mock('../../remote/remote-agents.js', () => ({
  loadRemoteAgentState: () => null,
}));
const trackerRouting = vi.hoisted(() => ({ jira: false }));
vi.mock('../../tracker-utils.js', () => ({
  resolveGitHubIssue: () => (trackerRouting.jira
    ? { isGitHub: false }
    : { isGitHub: true, owner: 'eltmon', repo: 'overdeck', number: 3230 }),
  resolveTrackerType: () => (trackerRouting.jira ? 'jira' : 'github'),
}));
vi.mock('../../tmux.js', () => ({
  // Killing the session actually clears sessionAlive so the follow-up
  // sessionExists() read (immediate or deferred) observes the true post-kill
  // state, exercising the PAN-3338 correctness fix under test below.
  killSession: vi.fn(() => { testState.sessionAlive = false; return Effect.void; }),
  sessionExists: vi.fn(() => Effect.succeed(testState.sessionAlive)),
}));
// PAN-5652: the "work agent already running" check asks the liveness oracle.
// These tests run with no work agent.
vi.mock('../../agents/liveness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../agents/liveness.js')>()),
  isAlive: vi.fn(async () => ({ alive: false, reason: 'no-session' })),
}));
vi.mock('../../xbrief/quality-lint.js', () => ({
  assertPlanQuality: vi.fn(),
  PlanQualityLintError: class PlanQualityLintError extends Error {},
}));
vi.mock('../issue-reads.js', () => ({
  resolveIssueProjectPath: () => testState.projectPath,
}));

import { getAgentState } from '../../agents.js';
import { isAlive } from '../../agents/liveness.js';
import { saveAgentStateAndEmitEvent } from '../../../dashboard/server/services/agent-projection.js';
import { readPipelineJournal } from '../../cloister/pipeline-journal.js';
import { recordPlanningFinalized } from '../../planning/planner-handoff.js';
import { completePlanningForIssue } from '../planning-promotion.js';

const roots: string[] = [];

function createWorkspace(): { workspacePath: string } {
  const root = mkdtempSync(join(tmpdir(), 'planning-promotion-status-event-'));
  roots.push(root);
  testState.projectPath = root;
  const workspacePath = join(root, 'workspaces', 'feature-pan-3230');
  testState.specPath = join(workspacePath, '.pan', 'specs', '2026-08-01-PAN-3230-test.xbrief.json');
  const runtimeDir = join(workspacePath, '.overdeck');
  mkdirSync(runtimeDir, { recursive: true });
  writeFileSync(join(runtimeDir, 'spec.vbrief.json'), JSON.stringify({
    xBRIEFInfo: {
      version: '0.8',
      created: '2026-08-01T00:00:00.000Z',
      author: 'test',
      description: 'Status event test',
    },
    plan: {
      id: 'pan-3230',
      title: 'Status event test',
      status: 'proposed',
      sequence: 0,
      created: '2026-08-01T00:00:00.000Z',
      updated: '2026-08-01T00:00:00.000Z',
      items: [{
        id: 'item-1',
        title: 'An item',
        status: 'pending',
        metadata: {
          files_scope: ['src/lib/overdeck/planning-promotion.ts'],
          files_scope_confidence: 'high',
          readiness: 'ready',
          verify_commands: ['npm test'],
          expected_outputs: ['ok'],
        },
      }],
      edges: [],
    },
  }, null, 2));
  return { workspacePath };
}

function responseJson(response: { body: unknown; status: number }): Record<string, unknown> {
  const payload = response.body as { body?: Uint8Array } | null;
  const text = payload?.body ? new TextDecoder().decode(payload.body) : '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

function serviceDependencies() {
  return {
    // bodyAutoSpawn:true routes through validateOrigin(), which reads
    // headers/method off this object — give it a minimal trusted shape.
    request: { headers: { origin: 'http://127.0.0.1:3011' }, method: 'POST' },
    id: 'PAN-3230',
    body: { noPrd: false, skipKill: true, autoSpawn: false },
    eventStore: { append: vi.fn(() => Effect.void) },
    linear: {},
    lifecycle: {
      removeLabel: vi.fn(() => Effect.void),
      addLabel: vi.fn(() => Effect.void),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  testState.agentState = {
    id: 'planning-pan-3230',
    issueId: 'PAN-3230',
    workspace: '/tmp/planning-pan-3230',
    role: 'plan',
    model: 'test-model',
    status: 'running',
    startedAt: '2026-08-01T00:00:00.000Z',
  };
  testState.sessionAlive = false;
  testState.prdGateOk = true;
  testState.specWrite = 'write';
  testState.specPath = '';
  testState.critiqueRefusal = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('completePlanningForIssue status event (PAN-3338)', () => {
  it('routes the stopped projection through the atomic write door with hasLiveTmuxSession:true when the skipKill session survives finalize', async () => {
    createWorkspace();
    testState.sessionAlive = true;
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(responseJson(response)).toMatchObject({ success: true, issueId: 'PAN-3230' });
    expect(getAgentState).toHaveBeenCalledWith('planning-pan-3230');
    expect(saveAgentStateAndEmitEvent).toHaveBeenCalledTimes(1);
    expect(saveAgentStateAndEmitEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'planning-pan-3230', status: 'stopped', stoppedAt: expect.any(String) }),
      expect.objectContaining({
        type: 'agent.status_changed',
        payload: {
          agentId: 'planning-pan-3230',
          status: 'stopped',
          previousStatus: 'running',
          hasLivePane: true,
          hasLiveTmuxSession: true,
        },
      }),
    );
    // No separate row write exists any more — the atomic door is the only
    // status-mutating call, so a failure in it can never leave a split state.
    expect(deps.eventStore.append).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'agent.status_changed' }));
  });

  it('appends hasLiveTmuxSession:false when the planning session is already gone', async () => {
    createWorkspace();
    testState.sessionAlive = false;
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(saveAgentStateAndEmitEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        type: 'agent.status_changed',
        payload: expect.objectContaining({ status: 'stopped', hasLiveTmuxSession: false }),
      }),
    );
  });

  it('leaves the planning agent running and appends no stopped event when the PRD gate rejects the finalize', async () => {
    createWorkspace();
    testState.prdGateOk = false;
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(422);
    expect(saveAgentStateAndEmitEvent).not.toHaveBeenCalled();
  });

  it('journals planning.finalized once after a successful finalize (PAN-6144)', async () => {
    const { workspacePath } = createWorkspace();
    const deps = serviceDependencies();

    await completePlanningForIssue(deps);

    expect(recordPlanningFinalized).toHaveBeenCalledTimes(1);
    expect(recordPlanningFinalized).toHaveBeenCalledWith(workspacePath, 'PAN-3230', 'planning-pan-3230');
  });

  it('does not journal planning.finalized when the PRD gate rejects the finalize (PAN-6144)', async () => {
    createWorkspace();
    testState.prdGateOk = false;
    const deps = serviceDependencies();

    await completePlanningForIssue(deps);

    expect(recordPlanningFinalized).not.toHaveBeenCalled();
  });

  it('returns 422 before writing the spec when the plan critique gate refuses (PAN-4341)', async () => {
    createWorkspace();
    testState.critiqueRefusal = 'no critique for round 1; pan plan finalize dispatches the critic';
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(422);
    const payload = responseJson(response);
    expect(String(payload.error)).toMatch(/^Plan critique gate: /);
    expect(payload.critiqueGate).toMatchObject({ kind: 'missing' });
    expect(existsSync(testState.specPath)).toBe(false);
    expect(saveAgentStateAndEmitEvent).not.toHaveBeenCalled();
  });

  /**
   * [correctness] review finding — sampling sessionExists() before the
   * auto-spawn/kill decision recorded a pre-kill snapshot that went stale the
   * instant the immediate-kill path (autoSpawn:true, skipKill:false) actually
   * killed the session, and nothing ever corrected it (the enrichment poller
   * only processes tmux-active agents). The projection must run AFTER the
   * kill has already been awaited.
   */
  it('the immediate-kill path (autoSpawn:true) records hasLiveTmuxSession:false, not the pre-kill snapshot', async () => {
    createWorkspace();
    testState.sessionAlive = true;
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, agentId: 'agent-pan-3230' }), { status: 200 })) as unknown as typeof fetch;
    try {
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: true };

      const response = await completePlanningForIssue(deps);

      expect(response.status).toBe(200);
      expect(saveAgentStateAndEmitEvent).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'stopped' }),
        expect.objectContaining({
          type: 'agent.status_changed',
          payload: expect.objectContaining({ status: 'stopped', hasLiveTmuxSession: false }),
        }),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  // PAN-4399: an accepted auto-start journals handoff.started so the
  // dashboard's derived work-start state can tell "spawn requested" from
  // "nothing ever ran" without polling the terminal backend.
  it('journals handoff.started when the auto-start is accepted', async () => {
    const { workspacePath } = createWorkspace();
    testState.sessionAlive = true;
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, agentId: 'agent-pan-3230' }), { status: 200 })) as unknown as typeof fetch;
    try {
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: true };

      const response = await completePlanningForIssue(deps);

      expect(response.status).toBe(200);
      const entries = readPipelineJournal(workspacePath).filter((entry) => entry.type.startsWith('handoff.'));
      // PAN-5498: the request is journaled before the POST, then the outcome.
      expect(entries.map((entry) => entry.type)).toEqual(['handoff.requested', 'handoff.started']);
      expect(entries[1]).toMatchObject({
        type: 'handoff.started',
        issueId: 'PAN-3230',
        source: 'complete-planning',
        data: { agentId: 'agent-pan-3230' },
      });
      // PAN-4399 review fix: requestedAt is stamped before the spawn POST,
      // so deriveWorkStart can tell a real start apart from a never-started one.
      expect(typeof entries[1]!.data!['requestedAt']).toBe('string');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // PAN-5498 (PAN-5469): the spawn request ran a slow stack rebuild, and the
  // dashboard restarted before it answered. The request must already be in
  // the journal, as a pending entry deacon-lite resumes.
  it('journals handoff.requested before the spawn POST, so a request that never answers stays resumable', async () => {
    const { workspacePath } = createWorkspace();
    testState.sessionAlive = true;
    const originalFetch = global.fetch;
    let requestSent!: () => void;
    const sent = new Promise<void>((resolve) => { requestSent = resolve; });
    let dropRequest!: (error: Error) => void;
    global.fetch = vi.fn(() => {
      requestSent();
      return new Promise<Response>((_resolve, reject) => { dropRequest = reject; });
    }) as unknown as typeof fetch;
    let completion: Promise<unknown> | undefined;
    try {
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: true };

      completion = completePlanningForIssue(deps);
      // Fail at once, with the outcome, if finalize settles without sending the POST.
      const early = await Promise.race([
        sent.then(() => null),
        completion.then(
          (response) => ({ settled: 'resolved', response }),
          (error: unknown) => ({ settled: 'rejected', error: String(error) }),
        ),
      ]);
      expect(early).toBeNull();

      const entries = readPipelineJournal(workspacePath).filter((entry) => entry.type.startsWith('handoff.'));
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        type: 'handoff.requested',
        issueId: 'PAN-3230',
        source: 'complete-planning',
        data: { attempt: 0, reason: 'interrupted' },
      });
      const data = entries[0]!.data as { deferredAt: string; nextRetryAt: string };
      expect(Date.parse(data.nextRetryAt) - Date.parse(data.deferredAt)).toBe(10 * 60_000);
    } finally {
      // Settle the request so the finalize lease is released for later tests.
      dropRequest?.(new Error('dashboard restarted'));
      await completion?.catch(() => undefined);
      global.fetch = originalFetch;
    }
  });

  it('closes the journaled request when the spawn fails in a way no wait fixes', async () => {
    const { workspacePath } = createWorkspace();
    testState.sessionAlive = true;
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({ success: false, error: 'boom' }), { status: 500 })) as unknown as typeof fetch;
    try {
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: true };

      await completePlanningForIssue(deps);

      const entries = readPipelineJournal(workspacePath).filter((entry) => entry.type.startsWith('handoff.'));
      expect(entries.map((entry) => entry.type)).toEqual(['handoff.requested', 'handoff.abandoned']);
      expect(entries[1]).toMatchObject({ data: { outcome: 'failed', skipReason: 'spawn-failed', error: 'boom' } });
    } finally {
      global.fetch = originalFetch;
    }
  });

  // PAN-6320: the operator or the Flywheel started the work agent before
  // finalize's auto-start reached the start gate. The gate's 409 says the
  // record is running: no retry, no planning.failed, no stall on the board.
  it('stands down, without a failure or a retry, when the start gate says the work agent is already running', async () => {
    const { workspacePath } = createWorkspace();
    const originalFetch = global.fetch;
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      error: 'Agent agent-pan-3230 is already running. Use \'pan tell\' to message it.',
      lifecycle: { agentId: 'agent-pan-3230', agentStatus: 'running', hasLivePane: true, canStartFresh: false },
    }), { status: 409 }));
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: true };

      const response = await completePlanningForIssue(deps);

      expect(response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const body = responseJson(response as never);
      expect(body).toMatchObject({ workAgentSkipReason: 'already-running', message: 'Planning complete; a work agent is already running for this issue' });
      const entries = readPipelineJournal(workspacePath).filter((entry) => entry.type.startsWith('handoff.'));
      expect(entries.map((entry) => entry.type)).toEqual(['handoff.requested', 'handoff.abandoned']);
      expect(entries[1]).toMatchObject({ data: { outcome: 'stood-down' } });
      const appended = deps.eventStore.append.mock.calls.map((call) => (call as unknown as [{ type: string }])[0].type);
      expect(appended).not.toContain('planning.failed');
    } finally {
      global.fetch = originalFetch;
    }
  });

  // PAN-6320: a live pane with no running record is deferred to deacon-lite,
  // which retries after the finalize response is sent.
  it('defers a live-pane start-gate refusal to deacon-lite instead of failing it', async () => {
    const { workspacePath } = createWorkspace();
    const originalFetch = global.fetch;
    global.fetch = vi.fn(async () => new Response(JSON.stringify({
      error: 'Agent agent-pan-3230 cannot start fresh: its pane is still live (no agent record).',
      lifecycle: { agentId: 'agent-pan-3230', agentStatus: 'unknown', hasLivePane: true, canStartFresh: false },
    }), { status: 409 })) as unknown as typeof fetch;
    try {
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: true };

      const response = await completePlanningForIssue(deps);

      expect(responseJson(response as never)).toMatchObject({ workAgentSkipReason: 'start-blocked', workAgentDeferred: true });
      const entries = readPipelineJournal(workspacePath).filter((entry) => entry.type.startsWith('handoff.'));
      expect(entries.map((entry) => entry.type)).toEqual(['handoff.requested', 'handoff.deferred']);
      expect(entries[1]).toMatchObject({ data: { reason: 'start-blocked' } });
      const appended = deps.eventStore.append.mock.calls.map((call) => (call as unknown as [{ type: string }])[0].type);
      expect(appended).not.toContain('planning.failed');
    } finally {
      global.fetch = originalFetch;
    }
  });

  /**
   * [correctness] review finding — the deferred-kill path (autoSpawn:false,
   * skipKill:false) kills the session 1.5s after the HTTP response, outside
   * the request lifecycle entirely. The first projection truthfully reports
   * the session as still alive at that moment; a second corrective
   * projection must fire once the deferred kill actually runs, or the read
   * model is stuck at hasLiveTmuxSession:true forever.
   */
  it('the deferred-kill path (autoSpawn:false, skipKill:false) corrects hasLiveTmuxSession once the scheduled kill runs', async () => {
    vi.useFakeTimers();
    try {
      createWorkspace();
      testState.sessionAlive = true;
      const deps = serviceDependencies();
      deps.body = { noPrd: false, skipKill: false, autoSpawn: false };

      const response = await completePlanningForIssue(deps);
      expect(response.status).toBe(200);

      expect(saveAgentStateAndEmitEvent).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ payload: expect.objectContaining({ hasLiveTmuxSession: true }) }),
      );

      await vi.advanceTimersByTimeAsync(1500);

      expect(saveAgentStateAndEmitEvent).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ payload: expect.objectContaining({ hasLiveTmuxSession: false }) }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * [requirements] review finding — the previous split write (row write, then
   * a SEPARATE eventStore.append) let a transient failure leave the
   * agents-table row stopped with no matching event: the exact DB/read-model
   * divergence this issue exists to fix. Routing through the transactional
   * write door means a failure here touches neither the row nor the event —
   * this test proves the failure is swallowed non-fatally and there is no
   * fallback path that would perform a partial write.
   */
  it('a write-door failure is non-fatal to finalize and has no fallback split-write path', async () => {
    createWorkspace();
    testState.sessionAlive = true;
    vi.mocked(saveAgentStateAndEmitEvent).mockImplementationOnce(() => {
      throw new Error('simulated transactional failure');
    });
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(saveAgentStateAndEmitEvent).toHaveBeenCalledTimes(1);
  });
});

// PAN-3953: `planned` means a finalized spec exists. Finalize applies the
// label only after the spec is written, and never when the spec is missing.
describe('completePlanningForIssue for a Jira issue (PAN-5152)', () => {
  afterEach(() => {
    trackerRouting.jira = false;
  });

  it('moves the issue back to To Do through the lifecycle and never asks Linear', async () => {
    trackerRouting.jira = true;
    createWorkspace();
    const deps = {
      ...serviceDependencies(),
      linear: { getIssue: vi.fn(), getTeamStates: vi.fn() },
      lifecycle: { removeLabel: vi.fn(() => Effect.void), addLabel: vi.fn(() => Effect.void), transitionTo: vi.fn(() => Effect.void) },
    };

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(deps.lifecycle.transitionTo).toHaveBeenCalledWith('PAN-3230', 'open');
    expect(deps.linear.getIssue).not.toHaveBeenCalled();
    expect(deps.lifecycle.addLabel).not.toHaveBeenCalled();
  });
});

describe('completePlanningForIssue planned label (PAN-3953)', () => {
  it('applies the planned label once the spec is written to disk', async () => {
    createWorkspace();
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(existsSync(testState.specPath)).toBe(true);
    expect(deps.lifecycle.removeLabel).toHaveBeenCalledWith('PAN-3230', 'planning');
    expect(deps.lifecycle.addLabel).toHaveBeenCalledWith('PAN-3230', 'planned');
  });

  it('does not apply the planned label when the spec write fails', async () => {
    createWorkspace();
    testState.specWrite = 'fail';
    const deps = serviceDependencies();

    await expect(completePlanningForIssue(deps)).rejects.toThrow('simulated spec write failure');

    expect(deps.lifecycle.addLabel).not.toHaveBeenCalled();
  });

  it('does not apply the planned label when the reported spec is not on disk', async () => {
    createWorkspace();
    testState.specWrite = 'phantom';
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(existsSync(testState.specPath)).toBe(false);
    expect(deps.lifecycle.addLabel).not.toHaveBeenCalledWith('PAN-3230', 'planned');
  });

  it('does not apply the planned label when the PRD gate rejects the finalize', async () => {
    createWorkspace();
    testState.prdGateOk = false;
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(422);
    expect(deps.lifecycle.addLabel).not.toHaveBeenCalled();
  });
});

// PAN-6320: "work agent already running" skips the reset to Planned. An
// indeterminate probe counts as running only when the work agent's own record
// says starting or running.
describe('completePlanningForIssue work-agent-already-running check (PAN-6320)', () => {
  const planningRecord = () => testState.agentState;
  beforeEach(() => {
    vi.mocked(isAlive).mockImplementation(async (agentId: string) => (agentId === 'agent-pan-3230'
      ? { alive: false, reason: 'runtime-indeterminate' }
      : { alive: false, reason: 'no-session' }));
  });
  afterEach(() => {
    // Put back the file-level mocks' implementations for any later describe.
    vi.mocked(isAlive).mockImplementation(async () => ({ alive: false, reason: 'no-session' }));
    vi.mocked(getAgentState).mockImplementation((() => testState.agentState) as never);
  });

  it('resets the issue to Planned when the probe is indeterminate and no work-agent record exists', async () => {
    createWorkspace();
    vi.mocked(getAgentState).mockImplementation(((id: string) => (id === 'agent-pan-3230' ? null : planningRecord())) as never);
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(responseJson(response as never)['newState']).toBe('Planned');
    expect(deps.lifecycle.removeLabel).toHaveBeenCalledWith('PAN-3230', 'planning');
  });

  it('skips the reset when the probe is indeterminate and the work-agent record says running', async () => {
    createWorkspace();
    vi.mocked(getAgentState).mockImplementation(((id: string) => (id === 'agent-pan-3230'
      ? { id, issueId: 'PAN-3230', workspace: '/tmp/x', role: 'work', model: 'test-model', status: 'running', startedAt: '2026-08-01T00:00:00.000Z' }
      : planningRecord())) as never);
    const deps = serviceDependencies();

    const response = await completePlanningForIssue(deps);

    expect(response.status).toBe(200);
    expect(responseJson(response as never)['newState']).toBe('Skipped (already in progress)');
    expect(deps.lifecycle.removeLabel).not.toHaveBeenCalled();
  });
});
