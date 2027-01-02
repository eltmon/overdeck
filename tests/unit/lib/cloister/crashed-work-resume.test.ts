import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } from '../../../../src/lib/network/start-hold.js';

import type { AgentState } from '../../../../src/lib/agents/agent-state-read.js';
import {
  CRASH_CONFIRM_GAP_MS,
  CRASH_RESUME_MIN_INTERVAL_MS,
  __resetCrashedWorkResumeStateForTests,
  isMergedForResume,
  resumeCrashedWorkAgents,
  type CrashedWorkResumeDeps,
} from '../../../../src/lib/cloister/crashed-work-resume.js';
// Imported here so that the first tick's lazy import of the governor is quick.
import { readGovernorReserves, resetGovernorModeForTests } from '../../../../src/lib/cloister/memory-governor.js';
import { appendPipelineEntry } from '../../../../src/lib/cloister/pipeline-journal.js';
import { buildSuspendedAgentEvents } from '../../../../src/lib/cloister/agent-status-events.js';
import { setupOverdeckTestDb, teardownOverdeckTestDb, type OverdeckTestDb } from '../../../helpers/overdeck-test-db.js';

// PAN-8466: a merged issue, and where its journal is.
const mergedIssue = vi.hoisted(() => ({ workspace: null as string | null }));
vi.mock('../../../../src/lib/cloister/merge-verification.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/merge-verification.js')>()),
  shouldSkipDispatchAsMerged: async () => ({ skip: true, reason: 'PR #8420 merged' }),
}));
vi.mock('../../../../src/lib/overdeck/issue-projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/issue-projects.js')>()),
  getIssueWorkspacePath: () => mergedIssue.workspace,
}));

// PAN-8335: a test can turn the host into Windows: its reading, no CPU PSI, no load.
const windows = vi.hoisted(() => ({ reading: null as { totalBytes: number; freeBytes: number } | null }));
vi.mock('../../../../src/dashboard/server/services/proc-memory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/dashboard/server/services/proc-memory.js')>();
  return {
    ...actual,
    readProcMemory: async () => (windows.reading
      ? actual.windowsMemorySnapshot(windows.reading.totalBytes, windows.reading.freeBytes)
      : actual.readProcMemory()),
  };
});
vi.mock('../../../../src/lib/system-health/cpu-psi.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/system-health/cpu-psi.js')>();
  return { ...actual, readCpuPsi: async () => (windows.reading ? { someAvg10: null, someAvg60: null } : actual.readCpuPsi()) };
});
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, platform: () => (windows.reading ? 'win32' : actual.platform()) };
});

const T0 = Date.parse('2026-11-15T12:02:49.000Z');
const TICK = 60_000;

function workAgent(id: string, overrides: Partial<AgentState> = {}): AgentState {
  const issueId = id.replace(/^agent-/, '').toUpperCase();
  return {
    id,
    issueId,
    workspace: `/repo/workspaces/feature-${issueId.toLowerCase()}`,
    role: 'work',
    model: 'claude',
    status: 'running',
    startedAt: '2026-11-15T11:23:00.000Z',
    lastActivity: '2026-11-15T11:57:00.000Z',
    ...overrides,
  } as AgentState;
}

type MockDeps = { [K in keyof CrashedWorkResumeDeps]: Mock<CrashedWorkResumeDeps[K]> };

/** A host where every given agent is running in state.json and absent from the inventory (all dead). */
function deadHost(agents: AgentState[], overrides: Partial<CrashedWorkResumeDeps> = {}) {
  const states = new Map(agents.map((agent) => [agent.id, agent]));
  const deps = {
    isDeaconPaused: vi.fn(() => false),
    isNoResumeBoot: vi.fn(() => false),
    liveAgentInventory: vi.fn(async () => ({ backend: 'herdr', panes: [] as Array<{ agentId: string }> })),
    listRunningAgents: vi.fn(() => [...states.values()]),
    detectCrashedAgents: vi.fn(async (candidates: AgentState[]) => candidates),
    readAgentState: vi.fn((agentId: string) => states.get(agentId) ?? null),
    readRecordedStopAt: vi.fn((_agent: AgentState): number | null => null),
    askIssueState: vi.fn(async (_issueId: string): Promise<'open' | 'closed' | 'unknown'> => 'open'),
    isIssueMerged: vi.fn(async (_issueId: string) => ({ skip: false, reason: 'not merged' })),
    memoryAdmits: vi.fn(async () => ({ admits: true, detail: 'band ok' })),
    resumeAgent: vi.fn(async (_agentId: string) => ({ success: true })),
    surfaceNeedsYou: vi.fn(async (_issueId: string, _reason: string, _details?: Record<string, unknown>) => undefined),
    ...overrides,
  } as MockDeps;
  return { deps, states };
}

/** Run `count` ticks one deacon-lite interval apart, starting at `start`. Returns every action line. */
async function runTicks(deps: Partial<CrashedWorkResumeDeps>, count: number, start = T0): Promise<string[][]> {
  const lines: string[][] = [];
  for (let i = 0; i < count; i++) {
    vi.setSystemTime(start + i * TICK);
    lines.push(await resumeCrashedWorkAgents(start + i * TICK, deps));
  }
  return lines;
}

describe('resumeCrashedWorkAgents (PAN-5354)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    __resetCrashedWorkResumeStateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resumes a work agent confirmed dead on two consecutive ticks', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);

    const [first, second] = await runTicks(deps, 2);

    expect(first).toEqual([expect.stringContaining('agent-pan-5337 is confirmed dead')]);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
    expect(deps.resumeAgent).toHaveBeenCalledWith('agent-pan-5337');
    expect(second).toContain('resumeCrashedWorkAgents: resumed agent-pan-5337');
    expect(TICK).toBeGreaterThanOrEqual(CRASH_CONFIRM_GAP_MS);
  });

  it('takes candidates from detectCrashedAgents filtered to the work role', async () => {
    const work = workAgent('agent-pan-1');
    const reviewer = workAgent('agent-pan-1-review', { role: 'review' });
    const liveWork = workAgent('agent-pan-2');
    const { deps } = deadHost([work, reviewer, liveWork], {
      liveAgentInventory: vi.fn(async () => ({ backend: 'herdr', panes: [{ agentId: 'agent-pan-2' }] })),
      // The crash door answers with a non-work agent too; the routine must filter it out.
      detectCrashedAgents: vi.fn(async () => [work, reviewer]),
    });

    await runTicks(deps, 3);

    // Only running work agents absent from the inventory are offered to the crash door.
    for (const call of deps.detectCrashedAgents.mock.calls) {
      expect(call[0].map((agent: AgentState) => agent.id)).toEqual(['agent-pan-1']);
    }
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
    expect(deps.resumeAgent).toHaveBeenCalledWith('agent-pan-1');
  });

  it('does not resume after a single dead tick', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);

    await runTicks(deps, 1);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('tolerates a second tick that runs a little under 60 s after the first', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);

    // A slow first tick: this routine ran 5 s into it, and 1 s into the next.
    await resumeCrashedWorkAgents(T0 + 5_000, deps);
    await resumeCrashedWorkAgents(T0 + TICK + 1_000, deps);

    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
  });

  it('does not resume when the second dead verdict comes sooner than the confirm gap', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);

    await resumeCrashedWorkAgents(T0, deps);
    await resumeCrashedWorkAgents(T0 + CRASH_CONFIRM_GAP_MS - 1, deps);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('restarts the streak when the agent is seen alive between dead ticks', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);
    deps.liveAgentInventory
      .mockResolvedValueOnce({ backend: 'herdr', panes: [] })
      .mockResolvedValueOnce({ backend: 'herdr', panes: [{ agentId: 'agent-pan-5337' }] })
      .mockResolvedValueOnce({ backend: 'herdr', panes: [] });

    await runTicks(deps, 3);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('honours paused, troubled and stopped-by-user gates', async () => {
    const paused = workAgent('agent-pan-1', { paused: true, pausedReason: 'operator' });
    const troubled = workAgent('agent-pan-2', { troubled: true, consecutiveFailures: 3 });
    const stoppedByUser = workAgent('agent-pan-3', { stoppedByUser: true });
    const backoff = workAgent('agent-pan-4', { consecutiveFailures: 1 });
    const { deps } = deadHost([paused, troubled, stoppedByUser, backoff]);

    const ticks = await runTicks(deps, 4);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
    // Paused and troubled are decisions the operator already made: no Needs-you.
    const needsYouIssues = deps.surfaceNeedsYou.mock.calls.map((call) => call[0]);
    expect(needsYouIssues).not.toContain('PAN-1');
    expect(needsYouIssues).not.toContain('PAN-2');
    // Each hold is logged once, not once per tick.
    const holdLines = ticks.flat().filter((line) => line.includes('agent-pan-1 not resumed'));
    expect(holdLines).toHaveLength(1);
  });

  it('skips an agent whose stop is recorded for this launch generation', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')], {
      readRecordedStopAt: vi.fn(() => T0 - 10 * TICK),
    });

    const ticks = await runTicks(deps, 3);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
    expect(ticks.flat().filter((line) => line.includes('its stop is recorded'))).toHaveLength(1);
  });

  it('does nothing while the deacon is paused or OVERDECK_NO_RESUME is set', async () => {
    const paused = deadHost([workAgent('agent-pan-5337')], { isDeaconPaused: vi.fn(() => true) });
    await runTicks(paused.deps, 3);
    expect(paused.deps.resumeAgent).not.toHaveBeenCalled();
    expect(paused.deps.liveAgentInventory).not.toHaveBeenCalled();

    __resetCrashedWorkResumeStateForTests();
    const noResume = deadHost([workAgent('agent-pan-5337')], { isNoResumeBoot: vi.fn(() => true) });
    await runTicks(noResume.deps, 3);
    expect(noResume.deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('reads OVERDECK_NO_RESUME from the environment at fire time', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);
    const { isNoResumeBoot: _drop, ...withRealNoResumeCheck } = deps;
    vi.stubEnv('OVERDECK_NO_RESUME', '1');
    try {
      await runTicks(withRealNoResumeCheck, 3);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('resumes one agent per tick, oldest lastActivity first', async () => {
    const newest = workAgent('agent-pan-5339', { lastActivity: '2026-11-15T11:57:38.000Z' });
    const oldest = workAgent('agent-pan-5290', { lastActivity: '2026-11-15T11:55:37.000Z' });
    const middle = workAgent('agent-pan-5338', { lastActivity: '2026-11-15T11:56:10.000Z' });
    const { deps, states } = deadHost([newest, oldest, middle]);
    // A successful resume stamps a new launch generation and puts the pane back.
    const live: string[] = [];
    deps.liveAgentInventory.mockImplementation(async () => ({ backend: 'herdr', panes: live.map((agentId) => ({ agentId })) }));
    deps.resumeAgent.mockImplementation(async (agentId: string) => {
      live.push(agentId);
      states.set(agentId, { ...states.get(agentId)!, lastResumeAt: new Date().toISOString() });
      return { success: true };
    });

    // Tick 1 records the streaks; ticks 2-4 each resume one agent.
    await runTicks(deps, 2);
    expect(deps.resumeAgent.mock.calls.map((call) => call[0])).toEqual(['agent-pan-5290']);
    await runTicks(deps, 1, T0 + 2 * TICK);
    expect(deps.resumeAgent.mock.calls.map((call) => call[0])).toEqual(['agent-pan-5290', 'agent-pan-5338']);
    await runTicks(deps, 1, T0 + 3 * TICK);
    expect(deps.resumeAgent.mock.calls.map((call) => call[0])).toEqual(['agent-pan-5290', 'agent-pan-5338', 'agent-pan-5339']);
  });

  it('attempts at most once per minute even when a manual patrol runs between ticks', async () => {
    const { deps } = deadHost([workAgent('agent-pan-1'), workAgent('agent-pan-2')]);

    await runTicks(deps, 2);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
    await resumeCrashedWorkAgents(T0 + TICK + 5_000, deps);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
    await resumeCrashedWorkAgents(T0 + TICK + CRASH_RESUME_MIN_INTERVAL_MS, deps);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(2);
    // The next scheduled tick, even a little early, is never held by the interval.
    expect(CRASH_RESUME_MIN_INTERVAL_MS).toBeLessThan(TICK);
  });

  it('waits while the memory governor does not admit', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')], {
      memoryAdmits: vi.fn(async () => ({ admits: false, detail: 'band soft' })),
    });

    const ticks = await runTicks(deps, 3);
    expect(deps.resumeAgent).not.toHaveBeenCalled();
    // The hold is reported once, not every tick.
    expect(ticks.flat().filter((line) => line.includes('memory governor does not admit'))).toHaveLength(1);

    // The candidate stays eligible: once memory admits, the next tick resumes it.
    deps.memoryAdmits.mockResolvedValue({ admits: true, detail: 'band ok' });
    await runTicks(deps, 1, T0 + 3 * TICK);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
  });

  it('waits while the memory governor cannot answer', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')], {
      memoryAdmits: vi.fn(async () => { throw new Error('/proc/meminfo unreadable'); }),
    });

    await runTicks(deps, 3);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('attempts once per launch generation and raises one Needs-you item on failure', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')], {
      resumeAgent: vi.fn(async () => ({ success: false, error: 'workspace stack is unhealthy' })),
    });

    const ticks = await runTicks(deps, 6);

    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
    expect(deps.surfaceNeedsYou).toHaveBeenCalledTimes(1);
    const [issueId, reason] = deps.surfaceNeedsYou.mock.calls[0]!;
    expect(issueId).toBe('PAN-5337');
    expect(reason).toContain('agent-pan-5337');
    expect(reason).toContain('workspace stack is unhealthy');
    expect(ticks.flat()).toContain(
      'resumeCrashedWorkAgents: resume of agent-pan-5337 failed (workspace stack is unhealthy); raised a Needs-you item',
    );
  });

  it('treats a thrown resume as a failed attempt and never throws itself', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')], {
      resumeAgent: vi.fn(async () => { throw new Error('herdr socket closed'); }),
    });

    await expect(runTicks(deps, 4)).resolves.toHaveLength(4);

    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
    expect(deps.surfaceNeedsYou).toHaveBeenCalledTimes(1);
    expect(deps.surfaceNeedsYou.mock.calls[0]![1]).toContain('herdr socket closed');
  });

  it('treats a null inventory and runtime-indeterminate as not dead', async () => {
    const nullInventory = deadHost([workAgent('agent-pan-5337')], {
      liveAgentInventory: vi.fn(async () => null),
    });
    await runTicks(nullInventory.deps, 3);
    expect(nullInventory.deps.resumeAgent).not.toHaveBeenCalled();
    expect(nullInventory.deps.detectCrashedAgents).not.toHaveBeenCalled();

    // detectCrashedAgents drops a runtime-indeterminate verdict, so the door returns nothing.
    __resetCrashedWorkResumeStateForTests();
    const indeterminate = deadHost([workAgent('agent-pan-5337')], {
      detectCrashedAgents: vi.fn(async () => [] as AgentState[]),
    });
    await runTicks(indeterminate.deps, 3);
    expect(indeterminate.deps.resumeAgent).not.toHaveBeenCalled();

    // A null inventory between two dead ticks breaks the streak.
    __resetCrashedWorkResumeStateForTests();
    const flapping = deadHost([workAgent('agent-pan-5337')]);
    flapping.deps.liveAgentInventory
      .mockResolvedValueOnce({ backend: 'herdr', panes: [] })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ backend: 'herdr', panes: [] });
    await runTicks(flapping.deps, 3);
    expect(flapping.deps.resumeAgent).not.toHaveBeenCalled();
  });

  it('skips closed and merged issues', async () => {
    const closed = workAgent('agent-pan-1');
    const merged = workAgent('agent-pan-2');
    const { deps } = deadHost([closed, merged], {
      askIssueState: vi.fn(async (issueId: string) => (issueId === 'PAN-1' ? 'closed' as const : 'open' as const)),
      isIssueMerged: vi.fn(async (issueId: string) => ({ skip: issueId === 'PAN-2', reason: 'PR #9 merged' })),
    });

    const ticks = await runTicks(deps, 4);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
    // Each issue is asked about once: a settled generation is not re-checked every tick.
    expect(deps.askIssueState.mock.calls.filter((call) => call[0] === 'PAN-1')).toHaveLength(1);
    expect(ticks.flat()).toContain('resumeCrashedWorkAgents: agent-pan-1 not resumed: PAN-1 is closed');
    expect(ticks.flat()).toContain('resumeCrashedWorkAgents: agent-pan-2 not resumed: PAN-2 is merged (PR #9 merged)');
  });

  it('waits while the tracker is silent about an issue, and resumes the others (PAN-8523)', async () => {
    let silent = true;
    const { deps } = deadHost([
      workAgent('agent-pan-1', { lastActivity: '2026-11-15T11:00:00.000Z' }),
      workAgent('agent-pan-2'),
    ], {
      askIssueState: vi.fn(async (issueId: string) => (issueId === 'PAN-1' && silent ? 'unknown' as const : 'open' as const)),
    });

    const ticks = await runTicks(deps, 5);

    expect(deps.resumeAgent.mock.calls).toEqual([['agent-pan-2']]);
    expect(ticks.flat().filter((line) => line.includes('agent-pan-1 not resumed yet'))).toHaveLength(1);

    silent = false;
    await runTicks(deps, 3, T0 + 5 * TICK);
    expect(deps.resumeAgent.mock.calls.filter((call) => call[0] === 'agent-pan-1')).toHaveLength(1);
  });

  it('resumes the agent of a next part, and not one whose merge ended the issue (PAN-8466)', async () => {
    mergedIssue.workspace = mkdtempSync(join(tmpdir(), 'pan-8466-crash-'));
    try {
      mkdirSync(join(mergedIssue.workspace, '.overdeck'));
      const ended = deadHost([workAgent('agent-pan-1')], { isIssueMerged: isMergedForResume });
      expect((await runTicks(ended.deps, 2)).flat()).toContain('resumeCrashedWorkAgents: agent-pan-1 not resumed: PAN-1 is merged (PR #8420 merged)');
      expect(ended.deps.resumeAgent).not.toHaveBeenCalled();

      __resetCrashedWorkResumeStateForTests();
      appendPipelineEntry(mergedIssue.workspace, { type: 'part.next-requested', issueId: 'PAN-1', data: { part: 2, mergedPart: 1, mergedPr: 8420 } });
      const goesOn = deadHost([workAgent('agent-pan-1')], { isIssueMerged: isMergedForResume });
      await runTicks(goesOn.deps, 2);
      expect(goesOn.deps.resumeAgent).toHaveBeenCalledWith('agent-pan-1');
    } finally {
      rmSync(mergedIssue.workspace, { recursive: true, force: true });
      mergedIssue.workspace = null;
    }
  });
});

// PAN-5354 review: the Command Deck Pause button suspends a work agent. The
// suspend route closes the pane and leaves state.json at `running`, so the
// agent looks crashed; only the recorded stop tells the two apart.
describe('resumeCrashedWorkAgents and an operator suspend', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    __resetCrashedWorkResumeStateForTests();
    odb = setupOverdeckTestDb();
  }, 20_000);

  afterEach(() => {
    teardownOverdeckTestDb(odb);
    vi.useRealTimers();
  });

  it('does not resume a work agent the operator suspended', async () => {
    const agent = workAgent('agent-pan-5337');
    for (const event of buildSuspendedAgentEvents(agent, () => new Date(T0 - TICK).toISOString())) {
      odb.raw().prepare('INSERT INTO events (type, timestamp, payload) VALUES (?, ?, ?)')
        .run(event.type, event.timestamp, JSON.stringify(event.payload));
    }
    // The real stop reader, not a stub: it must see the suspend in the event log.
    const { deps } = deadHost([agent]);
    const { readRecordedStopAt: _stub, ...withRealStopReader } = deps;

    const ticks = await runTicks(withRealStopReader, 4);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
    expect(ticks.flat().filter((line) => line.includes('its stop is recorded'))).toHaveLength(1);
  });
});

describe('after a start in low-data mode (PAN-7396)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    __resetCrashedWorkResumeStateForTests();
    beginStartHold('iPhone hotspot', T0);
  });
  afterEach(() => {
    resetStartHoldForTests();
    vi.useRealTimers();
  });

  it('holds the dead agent, lists it, and resumes it once after the release', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337')]);

    await runTicks(deps, 10);
    expect(deps.resumeAgent).not.toHaveBeenCalled();
    expect(heldStart()?.items).toEqual([{ kind: 'agent', id: 'agent-pan-5337', label: 'Resume agent-pan-5337', issueId: 'PAN-5337' }]);

    releaseStartHold();
    await runTicks(deps, 5, T0 + 10 * TICK);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
  });

  it('resumes an agent that was launched after the start and died', async () => {
    const { deps } = deadHost([workAgent('agent-pan-5337', { startedAt: new Date(T0 + 1_000).toISOString() })]);
    await runTicks(deps, 2, T0 + TICK);
    expect(deps.resumeAgent).toHaveBeenCalledTimes(1);
  });

  it('still leaves a paused agent paused after the release', async () => {
    const { deps } = deadHost([workAgent('agent-pan-1', { paused: true })]);
    await runTicks(deps, 3);
    expect(heldStart()?.items).toEqual([]);
    releaseStartHold();
    await runTicks(deps, 3, T0 + 3 * TICK);
    expect(deps.resumeAgent).not.toHaveBeenCalled();
  });
});

describe('resumeCrashedWorkAgents on Windows (PAN-8335)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    __resetCrashedWorkResumeStateForTests();
    resetGovernorModeForTests();
  });
  afterEach(() => {
    windows.reading = null;
    resetGovernorModeForTests();
    vi.useRealTimers();
  });

  it('waits with little memory and resumes with enough, through the real governor', async () => {
    const { hardBytes, recoveryBytes } = readGovernorReserves();
    const enough = recoveryBytes + 1024 ** 3;
    windows.reading = { totalBytes: 2 * enough, freeBytes: hardBytes / 2 };
    const { deps } = deadHost([workAgent('agent-pan-5337')]);
    const { memoryAdmits: _stub, ...withRealGovernor } = deps;

    const waiting = await runTicks(withRealGovernor, 3);

    expect(deps.resumeAgent).not.toHaveBeenCalled();
    expect(waiting.flat()).toContainEqual(expect.stringContaining('the memory governor does not admit (band hard'));

    windows.reading = { totalBytes: 2 * enough, freeBytes: enough };
    await runTicks(withRealGovernor, 1, T0 + 3 * TICK);

    expect(deps.resumeAgent).toHaveBeenCalledWith('agent-pan-5337');
  });
});
