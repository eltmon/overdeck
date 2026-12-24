/**
 * PAN-6068: settleDeadAgentStates records a launch stuck at `starting` as a
 * failed launch and moves a dead non-work agent's `running` row to `stopped`.
 * Every door is injected: the routine's defaults would edit real agents.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { AgentState } from '../../../../src/lib/agents/agent-state-read.js';
import type { LivenessVerdict } from '../../../../src/lib/agents/liveness.js';
import {
  DEAD_CONFIRM_GAP_MS,
  STUCK_LAUNCH_THRESHOLD_MS,
  __resetDeadAgentSettleStateForTests,
  settleDeadAgentStates,
  type DeadAgentSettleDeps,
  type SameLaunch,
} from '../../../../src/lib/cloister/dead-agent-settle.js';

const T0 = Date.parse('2026-12-05T12:00:00.000Z');
const TICK = 60_000;
/** Launched well past the threshold. */
const OLD_LAUNCH = new Date(T0 - STUCK_LAUNCH_THRESHOLD_MS - 20 * 60_000).toISOString();
const DEAD: LivenessVerdict = { alive: false, reason: 'no-session' };
const ALIVE: LivenessVerdict = { alive: true, paneAlive: true };

function agentState(id: string, overrides: Partial<AgentState> = {}): AgentState {
  const issueId = id.replace(/^(agent|planning)-/, '').replace(/-(review|test|ship)$/, '').toUpperCase();
  return {
    id,
    issueId,
    workspace: `/repo/workspaces/feature-${issueId.toLowerCase()}`,
    role: 'work',
    model: 'claude-opus-5-5',
    status: 'starting',
    startedAt: OLD_LAUNCH,
    ...overrides,
  } as AgentState;
}

type MockDeps = { [K in keyof DeadAgentSettleDeps]: Mock<DeadAgentSettleDeps[K]> };

/** Every given agent is absent from the inventory and confirmed dead unless overridden. */
function host(agents: AgentState[], overrides: Partial<DeadAgentSettleDeps> = {}) {
  const states = new Map(agents.map((agent) => [agent.id, { ...agent }]));
  const deps = {
    liveAgentInventory: vi.fn(async () => ({ backend: 'herdr', panes: [] as Array<{ agentId: string }> })),
    listAgents: vi.fn(() => [...states.values()].map((state) => ({ ...state }))),
    readAgentState: vi.fn((agentId: string) => {
      const state = states.get(agentId);
      return state ? { ...state } : null;
    }),
    isAlive: vi.fn(async (_agentId: string) => DEAD),
    isStartInFlight: vi.fn(async (_agentId: string) => false),
    lastTranscriptWriteMs: vi.fn(async (_agentId: string): Promise<number | null> => null),
    workIdleAgeMs: vi.fn((_agentId: string): number | null => null),
    // Conditional doors, as the real ones: the check and the write see the same row.
    markLaunchFailed: vi.fn(async (agentId: string, reason: string, sameLaunch: SameLaunch) => {
      const state = states.get(agentId);
      if (!state || !sameLaunch({ ...state })) return false;
      states.set(agentId, { ...state, status: 'stopped', lastFailureReason: reason });
      return true;
    }),
    markStopped: vi.fn(async (agentId: string, sameLaunch: SameLaunch) => {
      const state = states.get(agentId);
      if (!state || !sameLaunch({ ...state })) return false;
      states.set(agentId, { ...state, status: 'stopped' });
      return true;
    }),
    markRunning: vi.fn(async (agentId: string, sameLaunch: SameLaunch) => {
      const state = states.get(agentId);
      if (!state || state.status !== 'starting' || !sameLaunch({ ...state })) return false;
      states.set(agentId, { ...state, status: 'running' });
      return true;
    }),
    closePane: vi.fn(async (_agentId: string) => true),
    logLifecycle: vi.fn((_agentId: string, _line: string) => undefined),
    notifyStatusChanged: vi.fn((_state: AgentState, _previous: AgentState['status']) => undefined),
    surfaceNeedsYou: vi.fn(async (_issueId: string, _reason: string, _details?: Record<string, unknown>) => undefined),
    ...overrides,
  } as MockDeps;
  return { deps, states };
}

/** Run `count` ticks one deacon-lite interval apart. Returns every tick's action lines. */
async function runTicks(deps: Partial<DeadAgentSettleDeps>, count: number, start = T0): Promise<string[][]> {
  const lines: string[][] = [];
  for (let i = 0; i < count; i++) {
    vi.setSystemTime(start + i * TICK);
    lines.push(await settleDeadAgentStates(start + i * TICK, deps));
  }
  return lines;
}

describe('settleDeadAgentStates (PAN-6068)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    __resetDeadAgentSettleStateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('a launch stuck at starting', () => {
    it('is settled as a failed launch and surfaced once when it has no transcript and no live process past the threshold', async () => {
      const { deps, states } = host([agentState('agent-pan-5986')]);

      const [first, second, third] = await runTicks(deps, 3);

      // Tick 1 starts the dead streak; tick 2 confirms it.
      expect(first).toEqual([]);
      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(1);
      const reason = deps.markLaunchFailed.mock.calls[0]![1];
      expect(reason).toContain('launch failed: its harness never started');
      expect(reason).toContain(`no transcript since the launch at ${OLD_LAUNCH}`);
      expect(states.get('agent-pan-5986')?.status).toBe('stopped');
      expect(second).toEqual([expect.stringContaining('agent-pan-5986 launch failed')]);

      expect(deps.notifyStatusChanged).toHaveBeenCalledTimes(1);
      expect(deps.notifyStatusChanged.mock.calls[0]![0].status).toBe('stopped');
      expect(deps.notifyStatusChanged.mock.calls[0]![1]).toBe('starting');
      expect(deps.surfaceNeedsYou).toHaveBeenCalledTimes(1);
      expect(deps.surfaceNeedsYou.mock.calls[0]![0]).toBe('PAN-5986');
      expect(deps.surfaceNeedsYou.mock.calls[0]![1]).toContain('Run pan start PAN-5986 to launch it again.');
      expect(deps.logLifecycle).toHaveBeenCalledWith('agent-pan-5986', expect.stringContaining('settled starting → stopped'));

      // Settled: no longer a candidate, nothing is repeated.
      expect(third).toEqual([]);
      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(1);
      expect(deps.surfaceNeedsYou).toHaveBeenCalledTimes(1);
    });

    it('is left alone inside the threshold, without probing liveness', async () => {
      const launched = new Date(T0 - 5 * 60_000).toISOString();
      const { deps, states } = host([agentState('agent-pan-6068', { startedAt: launched })]);

      // Five ticks still end inside the 15-minute threshold.
      await runTicks(deps, 5);

      expect(deps.isAlive).not.toHaveBeenCalled();
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
      expect(states.get('agent-pan-6068')?.status).toBe('starting');
    });

    it('measures the threshold from the current launch (launchStartedAt), not the first spawn', async () => {
      // A resume of an old agent: startedAt is days old, the relaunch began a minute ago.
      const relaunched = new Date(T0 - 60_000).toISOString();
      const { deps } = host([agentState('agent-pan-6068', { launchStartedAt: relaunched })]);

      await runTicks(deps, 3);

      expect(deps.isAlive).not.toHaveBeenCalled();
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
    });

    it('restarts the dead streak when a relaunch stamps a new launch time between ticks', async () => {
      const { deps, states } = host([agentState('agent-pan-6068', { launchStartedAt: OLD_LAUNCH })]);

      await runTicks(deps, 1);
      // A resume that died again before its pane: a new launch, already past the threshold by tick 2.
      const relaunch = new Date(Date.parse(OLD_LAUNCH) + 60_000).toISOString();
      states.set('agent-pan-6068', { ...states.get('agent-pan-6068')!, launchStartedAt: relaunch });
      await runTicks(deps, 1, T0 + TICK);
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();

      await runTicks(deps, 1, T0 + 2 * TICK);
      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(1);
    });

    it('is left alone while its harness process is live', async () => {
      const { deps, states } = host([agentState('agent-pan-6068')], {
        isAlive: vi.fn(async () => ALIVE),
      });

      await runTicks(deps, 4);

      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
      expect(states.get('agent-pan-6068')?.status).toBe('starting');
    });

    it('is left alone while the backend inventory lists it or cannot answer', async () => {
      const listed = host([agentState('agent-pan-6068')], {
        liveAgentInventory: vi.fn(async () => ({ backend: 'herdr', panes: [{ agentId: 'agent-pan-6068' }] })),
      });
      await runTicks(listed.deps, 4);
      expect(listed.deps.isAlive).not.toHaveBeenCalled();
      expect(listed.deps.markLaunchFailed).not.toHaveBeenCalled();

      __resetDeadAgentSettleStateForTests();
      const unreadable = host([agentState('agent-pan-6068')], { liveAgentInventory: vi.fn(async () => null) });
      await runTicks(unreadable.deps, 4);
      expect(unreadable.deps.markLaunchFailed).not.toHaveBeenCalled();
    });

    it('is left alone while a live start claim says the launch is in flight', async () => {
      const { deps } = host([agentState('agent-pan-6068')], { isStartInFlight: vi.fn(async () => true) });

      await runTicks(deps, 4);

      expect(deps.isAlive).not.toHaveBeenCalled();
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
    });

    it('needs two dead verdicts at least the confirm gap apart; an indeterminate verdict breaks the streak', async () => {
      const verdicts: LivenessVerdict[] = [DEAD, { alive: false, reason: 'runtime-indeterminate' }, DEAD];
      const { deps } = host([agentState('agent-pan-6068')], {
        isAlive: vi.fn(async () => verdicts.shift() ?? DEAD),
      });

      await runTicks(deps, 3);
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();

      // A manual patrol run inside the confirm gap does not count as a second tick.
      vi.setSystemTime(T0 + 2 * TICK + DEAD_CONFIRM_GAP_MS - 1_000);
      await settleDeadAgentStates(T0 + 2 * TICK + DEAD_CONFIRM_GAP_MS - 1_000, deps);
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();

      await runTicks(deps, 1, T0 + 3 * TICK);
      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(1);
    });

    it('does not stamp stopped over a new launch that a pan start writes while the routine awaits', async () => {
      const { deps, states } = host([agentState('agent-pan-6068')]);
      deps.lastTranscriptWriteMs.mockImplementation(async (agentId: string) => {
        // pan start writes a fresh `starting` row during this await.
        states.set(agentId, { ...states.get(agentId)!, startedAt: new Date(T0 + TICK).toISOString(), launchStartedAt: new Date(T0 + TICK).toISOString() });
        return null;
      });

      const [, second] = await runTicks(deps, 2);

      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(1);
      expect(states.get('agent-pan-6068')?.status).toBe('starting');
      expect(second).toEqual([expect.stringContaining('did not settle agent-pan-6068: its row changed')]);
      expect(deps.notifyStatusChanged).not.toHaveBeenCalled();
      expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();
    });

    it('passes the write a check that refuses any other launch generation', async () => {
      const { deps } = host([agentState('agent-pan-6068')]);

      await runTicks(deps, 2);

      const sameLaunch = deps.markLaunchFailed.mock.calls[0]![2];
      const probed = agentState('agent-pan-6068');
      expect(sameLaunch(probed)).toBe(true);
      expect(sameLaunch({ ...probed, launchStartedAt: new Date(T0).toISOString() })).toBe(false);
      expect(sameLaunch({ ...probed, status: 'running' })).toBe(false);
    });

    it('names pan resume when the harness wrote a transcript after the launch', async () => {
      const { deps } = host([agentState('agent-pan-6068')], {
        lastTranscriptWriteMs: vi.fn(async () => Date.parse(OLD_LAUNCH) + 30_000),
      });

      await runTicks(deps, 2);

      expect(deps.markLaunchFailed.mock.calls[0]![1]).toContain('its harness wrote a transcript but has no live pane');
      expect(deps.surfaceNeedsYou.mock.calls[0]![1]).toContain('Run pan resume agent-pan-6068 to continue its session');
    });

    it('treats a transcript older than the launch as no transcript', async () => {
      const { deps } = host([agentState('agent-pan-6068')], {
        lastTranscriptWriteMs: vi.fn(async () => Date.parse(OLD_LAUNCH) - 60_000),
      });

      await runTicks(deps, 2);

      expect(deps.markLaunchFailed.mock.calls[0]![1]).toContain('its harness never started');
    });

    it('names pan plan for a planning agent', async () => {
      const { deps } = host([agentState('planning-botstogether-1', { role: 'plan', model: '' })]);

      await runTicks(deps, 2);

      expect(deps.surfaceNeedsYou.mock.calls[0]![0]).toBe('BOTSTOGETHER-1');
      expect(deps.surfaceNeedsYou.mock.calls[0]![1]).toContain('Run pan plan BOTSTOGETHER-1 to start planning again.');
    });

    it('surfaces nothing and retries later when the failed-launch write did not land', async () => {
      const { deps } = host([agentState('agent-pan-6068')], {
        markLaunchFailed: vi.fn(async () => false),
      });

      const [, second, third] = await runTicks(deps, 4);

      expect(second).toEqual([expect.stringContaining('did not settle agent-pan-6068')]);
      expect(third).toEqual([]);
      expect(deps.notifyStatusChanged).not.toHaveBeenCalled();
      expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();
      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(2);
    });

    it('never settles a row with no launch time', async () => {
      const { deps } = host([agentState('agent-pan-6068', { startedAt: undefined as unknown as string })]);

      await runTicks(deps, 3);

      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
    });
  });

  describe('a stored running row', () => {
    it('is settled to stopped when a non-work agent is confirmed dead, without a Needs-you item', async () => {
      const { deps, states } = host([
        agentState('planning-min-1072', { role: 'plan', status: 'running' }),
        agentState('agent-min-1201-review', { role: 'review', status: 'running' }),
      ]);

      const [first, second] = await runTicks(deps, 2);

      expect(first).toEqual([]);
      expect(states.get('planning-min-1072')?.status).toBe('stopped');
      expect(states.get('agent-min-1201-review')?.status).toBe('stopped');
      expect(second).toEqual([
        'settleDeadAgentStates: settled planning-min-1072 running → stopped (harness confirmed dead (no-session; absent from the herdr inventory))',
        'settleDeadAgentStates: settled agent-min-1201-review running → stopped (harness confirmed dead (no-session; absent from the herdr inventory))',
      ]);
      expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
    });

    it('is not stamped stopped when a resume moved the row to starting after the probe', async () => {
      const { deps, states } = host([agentState('planning-min-1072', { role: 'plan', status: 'running' })]);
      let probes = 0;
      deps.isAlive.mockImplementation(async (agentId: string) => {
        probes++;
        if (probes === 2) states.set(agentId, { ...states.get(agentId)!, status: 'starting', launchStartedAt: new Date(T0 + TICK).toISOString() });
        return DEAD;
      });

      const [, second] = await runTicks(deps, 2);

      expect(states.get('planning-min-1072')?.status).toBe('starting');
      expect(second).toEqual([expect.stringContaining('did not settle planning-min-1072: its row changed')]);
    });

    it('is left alone while the agent is live', async () => {
      const { deps, states } = host([agentState('planning-pan-6067', { role: 'plan', status: 'running' })], {
        isAlive: vi.fn(async () => ALIVE),
      });

      await runTicks(deps, 4);

      expect(deps.markStopped).not.toHaveBeenCalled();
      expect(states.get('planning-pan-6067')?.status).toBe('running');
    });

    it('leaves a running work agent to resumeCrashedWorkAgents and a supervisor-launched agent (either marker) to its exit event', async () => {
      const { deps } = host([
        agentState('agent-pan-5754', { role: 'work', status: 'running' }),
        agentState('agent-pan-5754-review', { role: 'review', status: 'running', supervisorEnabled: true }),
        agentState('agent-pan-5754-test', { role: 'test', status: 'running', deliveryMethod: 'supervisor' }),
      ]);

      await runTicks(deps, 4);

      expect(deps.isAlive).not.toHaveBeenCalled();
      expect(deps.markStopped).not.toHaveBeenCalled();
    });
  });

  describe('a launch whose launcher died after its pane came up (PAN-6982)', () => {
    /** The 2026-12-20 sequencer: pane up and idle, kickoff never submitted, row `starting`. */
    function sequencer(overrides: Partial<AgentState> = {}): AgentState {
      return agentState('sequencer-pan', { issueId: 'sequencer-pan', workspace: '/repo', role: 'sequencer', ...overrides });
    }
    const listed = (...agentIds: string[]) => vi.fn(async () => ({ backend: 'herdr', panes: agentIds.map((agentId) => ({ agentId })) }));

    it('closes the pane, then records a failed launch, when its harness never took a turn', async () => {
      const { deps, states } = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
      });

      const [first, second, third] = await runTicks(deps, 3);

      // Tick 1 starts the streak; tick 2 settles it.
      expect(first).toEqual([]);
      expect(deps.closePane).toHaveBeenCalledWith('sequencer-pan');
      expect(deps.closePane.mock.invocationCallOrder[0]).toBeLessThan(deps.markLaunchFailed.mock.invocationCallOrder[0]!);
      const reason = deps.markLaunchFailed.mock.calls[0]![1];
      expect(reason).toContain('launch abandoned: the process running its start ended before the agent reached running');
      expect(reason).toContain(`no transcript or work activity since the launch at ${OLD_LAUNCH}`);
      expect(states.get('sequencer-pan')?.status).toBe('stopped');
      expect(second).toEqual([expect.stringContaining('sequencer-pan launch abandoned')]);
      expect(deps.logLifecycle).toHaveBeenCalledWith('sequencer-pan', expect.stringContaining('settled starting → stopped: launch abandoned'));
      expect(deps.notifyStatusChanged.mock.calls[0]![1]).toBe('starting');
      // The sequencer belongs to no issue: no Needs-you item.
      expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();

      expect(third).toEqual([]);
      expect(deps.closePane).toHaveBeenCalledTimes(1);
      expect(deps.markLaunchFailed).toHaveBeenCalledTimes(1);
    });

    it('marks it running, and leaves the pane, when its harness wrote a transcript after the launch', async () => {
      const { deps, states } = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
        lastTranscriptWriteMs: vi.fn(async () => Date.parse(OLD_LAUNCH) + 30_000),
      });

      const [, second] = await runTicks(deps, 2);

      expect(states.get('sequencer-pan')?.status).toBe('running');
      expect(second).toEqual([expect.stringContaining('settled sequencer-pan starting → running')]);
      expect(deps.logLifecycle).toHaveBeenCalledWith('sequencer-pan', expect.stringContaining('settled starting → running'));
      expect(deps.closePane).not.toHaveBeenCalled();
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
    });

    it('marks it running when its harness showed work activity after the launch but indexed no transcript', async () => {
      const { deps, states } = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
        // Last activity two minutes ago, long after the launch.
        workIdleAgeMs: vi.fn(() => 2 * 60_000),
      });

      const [, second] = await runTicks(deps, 2);

      expect(states.get('sequencer-pan')?.status).toBe('running');
      expect(second).toEqual([expect.stringContaining('showed work activity')]);
      expect(deps.closePane).not.toHaveBeenCalled();
    });

    it('decides nothing while the transcript index cannot be read', async () => {
      const { deps, states } = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
        lastTranscriptWriteMs: vi.fn(async () => { throw new Error('EIO'); }),
      });

      await runTicks(deps, 4);

      expect(states.get('sequencer-pan')?.status).toBe('starting');
      expect(deps.closePane).not.toHaveBeenCalled();
      expect(deps.markRunning).not.toHaveBeenCalled();
    });

    it('raises a Needs-you item for an issue role run', async () => {
      const { deps, states } = host([agentState('agent-pan-6982-review', { role: 'review' })], {
        liveAgentInventory: listed('agent-pan-6982-review'),
        isAlive: vi.fn(async () => ALIVE),
      });

      await runTicks(deps, 2);

      expect(states.get('agent-pan-6982-review')?.status).toBe('stopped');
      expect(deps.surfaceNeedsYou).toHaveBeenCalledTimes(1);
      expect(deps.surfaceNeedsYou.mock.calls[0]![1]).toContain('Request the review step for PAN-6982 again.');
    });

    it('writes nothing and tries again later when the pane does not close', async () => {
      const closes = [false, true];
      const { deps, states } = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
        closePane: vi.fn(async () => closes.shift() ?? true),
      });

      const [, second] = await runTicks(deps, 2);
      expect(second).toEqual([expect.stringContaining('its pane could not be closed')]);
      expect(deps.markLaunchFailed).not.toHaveBeenCalled();
      expect(states.get('sequencer-pan')?.status).toBe('starting');

      // The streak starts over: two more ticks settle it.
      await runTicks(deps, 2, T0 + 2 * TICK);
      expect(states.get('sequencer-pan')?.status).toBe('stopped');
    });

    it('is left alone inside the threshold, while a start claim is in flight, or on an indeterminate verdict', async () => {
      const recent = host([sequencer({ startedAt: new Date(T0 - 5 * 60_000).toISOString() })], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
      });
      await runTicks(recent.deps, 4);
      expect(recent.states.get('sequencer-pan')?.status).toBe('starting');

      __resetDeadAgentSettleStateForTests();
      const claimed = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async () => ALIVE),
        isStartInFlight: vi.fn(async () => true),
      });
      await runTicks(claimed.deps, 4);
      expect(claimed.states.get('sequencer-pan')?.status).toBe('starting');

      __resetDeadAgentSettleStateForTests();
      const unprobeable = host([sequencer()], {
        liveAgentInventory: listed('sequencer-pan'),
        isAlive: vi.fn(async (): Promise<LivenessVerdict> => ({ alive: false, reason: 'runtime-indeterminate' })),
      });
      await runTicks(unprobeable.deps, 4);
      expect(unprobeable.states.get('sequencer-pan')?.status).toBe('starting');

      for (const deps of [recent.deps, claimed.deps, unprobeable.deps]) {
        expect(deps.closePane).not.toHaveBeenCalled();
        expect(deps.markLaunchFailed).not.toHaveBeenCalled();
      }
    });

    it('leaves a live work agent to recoverNeverStartedWorkAgents', async () => {
      const { deps, states } = host([agentState('agent-pan-6982')], {
        liveAgentInventory: listed('agent-pan-6982'),
        isAlive: vi.fn(async () => ALIVE),
      });

      await runTicks(deps, 4);

      expect(deps.isAlive).not.toHaveBeenCalled();
      expect(deps.closePane).not.toHaveBeenCalled();
      expect(states.get('agent-pan-6982')?.status).toBe('starting');
    });
  });

  it('never touches conversations or agents outside the issue roles', async () => {
    const { deps } = host([
      agentState('conv-flywheel', { role: 'plan', status: 'starting' }),
      agentState('sequencer-runner', { role: 'sequencer', status: 'running' }),
      agentState('agent-pan-6068-strike', { role: 'strike', status: 'starting' }),
      agentState('agent-pan-6068-worker', { role: 'worker', status: 'running' }),
    ]);

    await runTicks(deps, 4);

    expect(deps.isAlive).not.toHaveBeenCalled();
    expect(deps.markLaunchFailed).not.toHaveBeenCalled();
    expect(deps.markStopped).not.toHaveBeenCalled();
  });
});
