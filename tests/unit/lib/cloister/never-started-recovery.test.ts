import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { AgentState } from '../../../../src/lib/agents/agent-state-read.js';
import {
  MAX_SUBMIT_PRESSES,
  TURN_START_POLL_MS,
  TURN_START_TIMEOUT_MS,
  __resetNeverStartedRecoveryStateForTests,
  recoverNeverStartedWorkAgents,
  resubmitKickoff,
  type KickoffResubmitDeps,
  type NeverStartedRecoveryDeps,
} from '../../../../src/lib/cloister/never-started-recovery.js';

const NOW = Date.parse('2026-12-18T18:40:00.000Z');
const KICKOFF = 'You are the work agent for PAN-6476.\n\nRead the plan, then implement every item.\n';

/** PAN-6476's record: the launcher died after the paste and before Enter. */
function unstarted(overrides: Partial<AgentState> = {}): AgentState {
  return {
    id: 'agent-pan-6476',
    issueId: 'PAN-6476',
    workspace: '/ws/feature-pan-6476',
    role: 'work',
    model: 'claude-sonnet-5',
    status: 'starting',
    kickoffDelivered: false,
    startedAt: '2026-12-18T18:27:48.551Z',
    launchStartedAt: '2026-12-18T18:27:48.552Z',
    ...overrides,
  } as AgentState;
}

/** Claude Code's input box between its two rules. */
function claudeScreen(composer: string): string {
  return [
    ' ▐▛███▜▌   Claude Code',
    '',
    '────────────────────────────────────────────────',
    `❯ ${composer}`,
    '────────────────────────────────────────────────',
    '  ctx 0%  0/1.0M  out 0  cost $0.0000',
  ].join('\n');
}

const HELD_PASTE = claudeScreen('[Pasted text #1 +431 lines]');
const EMPTY_BOX = claudeScreen('');
const PERMISSION_MENU = [
  'Do you want to allow this Bash command?',
  '',
  '❯ 1. Yes',
  "  2. Yes, and don't ask again",
  '  3. No',
  '',
  'Esc to cancel · Tab to amend',
].join('\n');

describe('resubmitKickoff (PAN-6792)', () => {
  /** A fake clock the poll loop advances through `sleep`, so no real time passes. */
  function pane(screens: string[], overrides: Partial<KickoffResubmitDeps> = {}) {
    let clock = 0;
    const reads = [...screens];
    const deps = {
      readScreen: vi.fn(async () => (reads.length > 1 ? reads.shift()! : reads[0]!)),
      pressEnter: vi.fn(async () => undefined),
      hasTranscript: vi.fn(async () => false),
      redeliver: vi.fn(async () => ({ ok: true })),
      sleep: vi.fn(async (ms: number) => { clock += ms; }),
      now: vi.fn(() => clock),
      ...overrides,
    } satisfies KickoffResubmitDeps;
    return deps;
  }

  it('submits a kickoff held in the input box with Enter, never a second paste, and confirms the turn started', async () => {
    let transcriptAfter = 3;
    const deps = pane([HELD_PASTE], { hasTranscript: vi.fn(async () => --transcriptAfter <= 0) });

    await expect(resubmitKickoff(unstarted(), KICKOFF, deps)).resolves.toEqual({ ok: true, via: 'enter' });

    expect(deps.pressEnter).toHaveBeenCalledTimes(1);
    expect(deps.pressEnter).toHaveBeenCalledWith('agent-pan-6476');
    expect(deps.redeliver).not.toHaveBeenCalled();
    // Only a transcript written since the launch counts.
    expect(deps.hasTranscript).toHaveBeenCalledWith('agent-pan-6476', '/ws/feature-pan-6476', Date.parse('2026-12-18T18:27:48.552Z'));
  });

  it('retries a dropped submit: presses Enter again while the kickoff still sits in the input box', async () => {
    let started = false;
    const deps = pane([HELD_PASTE, HELD_PASTE], {
      hasTranscript: vi.fn(async () => started),
    });
    deps.pressEnter.mockImplementationOnce(async () => undefined); // the first Enter is swallowed
    deps.pressEnter.mockImplementationOnce(async () => { started = true; });

    await expect(resubmitKickoff(unstarted(), KICKOFF, deps)).resolves.toEqual({ ok: true, via: 'enter' });

    expect(deps.pressEnter).toHaveBeenCalledTimes(2);
    expect(deps.redeliver).not.toHaveBeenCalled();
  });

  it('gives up after the last press when the kickoff is still in the input box', async () => {
    const deps = pane([HELD_PASTE, HELD_PASTE]);
    await expect(resubmitKickoff(unstarted(), KICKOFF, deps)).resolves.toEqual({
      ok: false,
      failure: `the kickoff is still in the input box after ${MAX_SUBMIT_PRESSES} Enter presses`,
    });
    expect(deps.pressEnter).toHaveBeenCalledTimes(MAX_SUBMIT_PRESSES);
    expect(deps.sleep).toHaveBeenCalledWith(TURN_START_POLL_MS);
  });

  it('once the input box takes the kickoff, keeps waiting for a late transcript and never presses again', async () => {
    let polls = 0;
    // The transcript lands only after the first window has passed.
    const late = pane([HELD_PASTE, EMPTY_BOX], {
      hasTranscript: vi.fn(async () => ++polls > TURN_START_TIMEOUT_MS / TURN_START_POLL_MS + 3),
    });
    await expect(resubmitKickoff(unstarted(), KICKOFF, late)).resolves.toEqual({ ok: true, via: 'enter' });
    expect(late.pressEnter).toHaveBeenCalledTimes(1);

    const never = pane([HELD_PASTE, EMPTY_BOX]);
    await expect(resubmitKickoff(unstarted(), KICKOFF, never)).resolves.toEqual({
      ok: false,
      failure: `the input box took the kickoff but no transcript appeared within ${(2 * TURN_START_TIMEOUT_MS) / 1000} s`,
    });
    expect(never.pressEnter).toHaveBeenCalledTimes(1);
  });

  it('presses nothing more when a menu appears after Enter', async () => {
    const deps = pane([HELD_PASTE, PERMISSION_MENU]);
    await expect(resubmitKickoff(unstarted(), KICKOFF, deps)).resolves.toEqual({
      ok: false,
      failure: 'a menu or permission prompt appeared after Enter; no further key was pressed',
    });
    expect(deps.pressEnter).toHaveBeenCalledTimes(1);
  });

  it('redelivers the kickoff when the input box is empty', async () => {
    const deps = pane([EMPTY_BOX]);
    await expect(resubmitKickoff(unstarted(), KICKOFF, deps)).resolves.toEqual({ ok: true, via: 'redeliver' });
    expect(deps.redeliver).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-pan-6476' }), KICKOFF);
    expect(deps.pressEnter).not.toHaveBeenCalled();

    const failing = pane([EMPTY_BOX], { redeliver: vi.fn(async () => ({ ok: false, failure: 'kickoff-not-confirmed' })) });
    await expect(resubmitKickoff(unstarted(), KICKOFF, failing)).resolves.toEqual({
      ok: false,
      failure: 'redelivering the kickoff failed: kickoff-not-confirmed',
    });
  });

  it('types nothing when a menu is on screen, the input box cannot be found, or the pane cannot be read', async () => {
    for (const deps of [
      pane([PERMISSION_MENU]),
      pane(['no rules on this screen at all']),
      pane([HELD_PASTE], { readScreen: vi.fn(async () => { throw new Error('herdr holds no pane'); }) }),
    ]) {
      const result = await resubmitKickoff(unstarted(), KICKOFF, deps);
      expect(result.ok).toBe(false);
      expect(deps.pressEnter).not.toHaveBeenCalled();
      expect(deps.redeliver).not.toHaveBeenCalled();
    }
  });
});

describe('recoverNeverStartedWorkAgents (PAN-6792)', () => {
  type MockDeps = { [K in keyof NeverStartedRecoveryDeps]: Mock<NeverStartedRecoveryDeps[K]> };

  function host(agents: AgentState[], overrides: Partial<MockDeps> = {}): MockDeps {
    return {
      isDeaconPaused: vi.fn(() => false),
      liveAgentInventory: vi.fn(async () => ({ panes: agents.map((agent) => ({ agentId: agent.id })) })),
      listAgents: vi.fn(() => agents),
      isNeverStarted: vi.fn(async () => true),
      gateBlockReason: vi.fn(() => null),
      readKickoffPrompt: vi.fn(async () => KICKOFF),
      resubmit: vi.fn(async () => ({ ok: true as const, via: 'enter' as const })),
      markStarted: vi.fn(async () => undefined),
      surfaceNeedsYou: vi.fn(async () => undefined),
      ...overrides,
    };
  }

  beforeEach(() => {
    __resetNeverStartedRecoveryStateForTests();
  });

  it('resubmits a never-started kickoff once and marks the agent started', async () => {
    const deps = host([unstarted()]);

    const actions = await recoverNeverStartedWorkAgents(NOW, deps);

    expect(deps.resubmit).toHaveBeenCalledWith(expect.objectContaining({ id: 'agent-pan-6476' }), KICKOFF);
    expect(deps.markStarted).toHaveBeenCalledWith('agent-pan-6476');
    expect(deps.surfaceNeedsYou).not.toHaveBeenCalled();
    expect(actions).toEqual([expect.stringMatching(/agent-pan-6476 never started .*submitted the kickoff held in its input box and its turn started/)]);
  });

  it('raises Needs-you once when the resubmit fails, and never tries the same launch again', async () => {
    const deps = host([unstarted()], {
      resubmit: vi.fn(async () => ({ ok: false as const, failure: 'a menu or permission prompt is on screen; no key was pressed' })),
    });

    await recoverNeverStartedWorkAgents(NOW, deps);
    await recoverNeverStartedWorkAgents(NOW + 60_000, deps);

    expect(deps.resubmit).toHaveBeenCalledTimes(1);
    expect(deps.markStarted).not.toHaveBeenCalled();
    expect(deps.surfaceNeedsYou).toHaveBeenCalledTimes(1);
    expect(deps.surfaceNeedsYou).toHaveBeenCalledWith(
      'PAN-6476',
      expect.stringContaining('resubmitting its kickoff failed: a menu or permission prompt is on screen'),
      { agentId: 'agent-pan-6476', source: 'recoverNeverStartedWorkAgents' },
    );
  });

  it('gives a relaunch of the same agent its own attempt', async () => {
    const deps = host([unstarted()], { resubmit: vi.fn(async () => ({ ok: false as const, failure: 'x' })) });
    await recoverNeverStartedWorkAgents(NOW, deps);
    deps.listAgents.mockReturnValue([unstarted({ launchStartedAt: '2026-12-18T19:00:00.000Z' })]);
    await recoverNeverStartedWorkAgents(NOW + 60 * 60_000, deps);
    expect(deps.resubmit).toHaveBeenCalledTimes(2);
  });

  it('raises Needs-you when there is no kickoff prompt to resubmit', async () => {
    const deps = host([unstarted()], { readKickoffPrompt: vi.fn(async () => null) });
    await recoverNeverStartedWorkAgents(NOW, deps);
    expect(deps.resubmit).not.toHaveBeenCalled();
    expect(deps.surfaceNeedsYou).toHaveBeenCalledWith('PAN-6476', expect.stringContaining('its kickoff prompt is missing'), expect.anything());
  });

  it('leaves agents alone that are not never-started, have no live pane, or are held by a gate', async () => {
    const delivered = unstarted({ id: 'agent-pan-1', issueId: 'PAN-1', kickoffDelivered: true });
    const review = unstarted({ id: 'agent-pan-2-review', issueId: 'PAN-2', role: 'review' as AgentState['role'] });
    const stopped = unstarted({ id: 'agent-pan-3', issueId: 'PAN-3', status: 'stopped' });
    const deadPane = unstarted({ id: 'agent-pan-4', issueId: 'PAN-4' });
    const notYet = unstarted({ id: 'agent-pan-5', issueId: 'PAN-5' });
    const paused = unstarted({ id: 'agent-pan-6', issueId: 'PAN-6' });
    const deps = host([delivered, review, stopped, deadPane, notYet, paused], {
      liveAgentInventory: vi.fn(async () => ({ panes: [delivered, review, stopped, notYet, paused].map((agent) => ({ agentId: agent.id })) })),
      isNeverStarted: vi.fn(async (agent: AgentState) => agent.id !== 'agent-pan-5'),
      gateBlockReason: vi.fn((agent: AgentState) => (agent.id === 'agent-pan-6' ? 'agent is paused' : null)),
    });

    const first = await recoverNeverStartedWorkAgents(NOW, deps);
    const second = await recoverNeverStartedWorkAgents(NOW + 60_000, deps);

    expect(deps.resubmit).not.toHaveBeenCalled();
    expect(deps.isNeverStarted.mock.calls.map(([agent]) => agent.id)).toEqual(['agent-pan-5', 'agent-pan-6', 'agent-pan-5', 'agent-pan-6']);
    // A gate hold is logged once, not once per tick.
    expect(first).toEqual(['recoverNeverStartedWorkAgents: agent-pan-6 never started, but its kickoff is not resubmitted: agent is paused']);
    expect(second).toEqual([]);
  });

  it('acts on at most one agent per tick, oldest launch first', async () => {
    const older = unstarted({ id: 'agent-pan-10', issueId: 'PAN-10', startedAt: '2026-12-18T17:00:00.000Z', launchStartedAt: '2026-12-18T17:00:00.000Z' });
    const newer = unstarted({ id: 'agent-pan-11', issueId: 'PAN-11', startedAt: '2026-12-18T18:00:00.000Z', launchStartedAt: '2026-12-18T18:00:00.000Z' });
    const deps = host([newer, older]);

    await recoverNeverStartedWorkAgents(NOW, deps);
    expect(deps.resubmit.mock.calls.map(([agent]) => agent.id)).toEqual(['agent-pan-10']);
    await recoverNeverStartedWorkAgents(NOW + 60_000, deps);
    expect(deps.resubmit.mock.calls.map(([agent]) => agent.id)).toEqual(['agent-pan-10', 'agent-pan-11']);
  });

  it('does nothing while the deacon is paused or the inventory cannot be read', async () => {
    const paused = host([unstarted()], { isDeaconPaused: vi.fn(() => true) });
    await recoverNeverStartedWorkAgents(NOW, paused);
    expect(paused.listAgents).not.toHaveBeenCalled();

    const blind = host([unstarted()], { liveAgentInventory: vi.fn(async () => null) });
    await recoverNeverStartedWorkAgents(NOW, blind);
    expect(blind.isNeverStarted).not.toHaveBeenCalled();
    expect(blind.resubmit).not.toHaveBeenCalled();
  });
});
