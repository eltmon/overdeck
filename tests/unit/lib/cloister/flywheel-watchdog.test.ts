/**
 * PAN-5667: the Flywheel watchdog. Fake timers drive the clock: each
 * `patrol()` is one deacon-lite tick, and `vi.advanceTimersByTime` moves the
 * host clock between ticks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/lib/activity-logger.js', () => ({ emitActivityEntry: vi.fn() }));
vi.mock('../../../../src/lib/agents/liveness.js', () => ({ isAlive: vi.fn() }));
vi.mock('../../../../src/lib/agents/delivery.js', () => ({ deliverAgentMessage: vi.fn() }));
const flywheelActions = vi.hoisted(() => ({ resumeFlywheel: vi.fn(async () => ({ session: 'conv-flywheel' })) }));
vi.mock('../../../../src/lib/flywheel/actions.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/flywheel/actions.js')>()),
  resumeFlywheel: flywheelActions.resumeFlywheel,
}));

import {
  __resetFlywheelWatchdogStateForTests,
  FLYWHEEL_RESUME_MAX_ATTEMPTS,
  FLYWHEEL_RESUME_RETRY_MS,
  resumeFlywheelThroughRoute,
  watchFlywheelLoop,
  type FlywheelPaneState,
  type FlywheelResumeOutcome,
  type FlywheelTranscriptRead,
  type FlywheelWatchdogDeps,
} from '../../../../src/lib/cloister/flywheel-watchdog.js';
import { beginStartHold, heldStart, releaseStartHold, resetStartHoldForTests } from '../../../../src/lib/network/start-hold.js';
import type { TickMarkerMessage } from '../../../../src/lib/flywheel/tick-marker.js';
import type { LegacyConversation } from '../../../../src/lib/overdeck/conversations.js';

const MIN = 60_000;
const BOOT = Date.parse('2026-11-25T11:31:00Z');
const START = Date.parse('2026-11-25T12:00:00Z');

function conv(overrides: Partial<LegacyConversation> = {}): LegacyConversation {
  return {
    name: 'conv-flywheel',
    tmuxSession: 'conv-flywheel',
    status: 'active',
    createdAt: '2026-11-20T00:00:00.000Z',
    endedAt: null,
    forkStatus: null,
    harness: 'claude-code',
    archivedAt: null,
    ...overrides,
  } as LegacyConversation;
}

function tickMessage(at: number, phase = 'idle', needsYou = 'none'): TickMarkerMessage {
  return {
    role: 'assistant',
    text: `Done.\nflywheel-tick: tick=131 pick=none phase=${phase} in-flight=none needs-you=${needsYou}`,
    createdAt: new Date(at).toISOString(),
  };
}

interface Harness {
  deps: Partial<FlywheelWatchdogDeps>;
  nudge: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  set: (next: { run?: 'running' | 'paused' | 'idle'; conv?: LegacyConversation | null; transcript?: FlywheelTranscriptRead | null; pane?: FlywheelPaneState; broke?: boolean; noResume?: boolean; draining?: boolean }) => void;
}

function harness(): Harness {
  const state: {
    run: 'running' | 'paused' | 'idle';
    conv: LegacyConversation | null;
    transcript: FlywheelTranscriptRead | null;
    pane: FlywheelPaneState;
    broke: boolean;
    noResume: boolean;
    draining: boolean;
  } = { run: 'running', conv: conv(), transcript: null, pane: 'idle', broke: false, noResume: false, draining: false };
  const nudge = vi.fn(async () => undefined);
  const resume = vi.fn(async (): Promise<FlywheelResumeOutcome> => ({ kind: 'resumed' }));
  const log = vi.fn();
  return {
    nudge,
    resume,
    log,
    set: (next) => Object.assign(state, next),
    deps: {
      readRun: async () => ({ conv: state.conv, run: state.run }),
      readTranscript: async () => state.transcript,
      paneState: async () => state.pane,
      connectionBroke: async () => state.broke,
      nudge,
      resume,
      isNoResumeBoot: () => state.noResume,
      isDraining: () => state.draining,
      bootTimeMs: () => BOOT,
      log,
      now: () => Date.now(),
    },
  };
}

describe('watchFlywheelLoop (PAN-5667)', () => {
  let h: Harness;
  const patrol = () => watchFlywheelLoop(h.deps);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    __resetFlywheelWatchdogStateForTests();
    h = harness();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('nudge', () => {
    it('leaves a loop alone whose connection to Claude broke, until the break is over (PAN-7651)', async () => {
      h.set({ transcript: { messages: [tickMessage(START)], atTurnBoundary: true }, broke: true });
      vi.advanceTimersByTime(30 * MIN);
      expect(await patrol()).toEqual([]);
      expect(h.nudge).not.toHaveBeenCalled();
      h.set({ broke: false });
      expect(await patrol()).toHaveLength(1);
      expect(h.nudge).toHaveBeenCalledTimes(1);
    });

    it('stale tick + idle conversation → exactly one /pan-flywheel nudge for that stall', async () => {
      h.set({ transcript: { messages: [tickMessage(START)], atTurnBoundary: true } });

      // Patrols every minute; the tick goes stale after 20 minutes.
      for (let i = 0; i < 20; i += 1) {
        expect(await patrol()).toEqual([]);
        vi.advanceTimersByTime(MIN);
      }
      expect(h.nudge).not.toHaveBeenCalled();

      vi.advanceTimersByTime(MIN); // 21 min after the tick, inside the 25-minute bound
      const lines = await patrol();
      expect(h.nudge).toHaveBeenCalledTimes(1);
      expect(lines[0]).toMatch(/sent \/pan-flywheel to conv-flywheel/);
      expect(h.log).toHaveBeenCalledWith(expect.stringContaining('restarted the loop'), 'info', { id: `flywheel-nudge:${new Date(START).toISOString()}`, audience: 'diagnostic' });

      // The next patrols see the same stale tick and stay quiet.
      for (let i = 0; i < 5; i += 1) {
        vi.advanceTimersByTime(MIN);
        expect(await patrol()).toEqual([]);
      }
      expect(h.nudge).toHaveBeenCalledTimes(1);
    });

    it('nudges the same stall again only after another 20 minutes', async () => {
      h.set({ transcript: { messages: [tickMessage(START - 25 * MIN)], atTurnBoundary: true } });
      await patrol();
      vi.advanceTimersByTime(19 * MIN);
      await patrol();
      expect(h.nudge).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(2 * MIN);
      await patrol();
      expect(h.nudge).toHaveBeenCalledTimes(2);
    });

    it('a new stale tick after a nudge is a new stall', async () => {
      h.set({ transcript: { messages: [tickMessage(START - 25 * MIN)], atTurnBoundary: true } });
      await patrol();
      h.set({ transcript: { messages: [tickMessage(START - 25 * MIN), tickMessage(START)], atTurnBoundary: true } });
      vi.advanceTimersByTime(21 * MIN);
      await patrol();
      expect(h.nudge).toHaveBeenCalledTimes(2);
    });

    it('stale tick + mid-turn conversation → no nudge', async () => {
      h.set({ transcript: { messages: [tickMessage(START - 40 * MIN)], atTurnBoundary: false } });
      for (let i = 0; i < 10; i += 1) {
        expect(await patrol()).toEqual([]);
        vi.advanceTimersByTime(MIN);
      }
      expect(h.nudge).not.toHaveBeenCalled();
    });

    it('stale tick + a Herdr pane that is working or blocked → no nudge', async () => {
      h.set({ transcript: { messages: [tickMessage(START - 40 * MIN)], atTurnBoundary: true }, pane: 'busy' });
      expect(await patrol()).toEqual([]);
      expect(h.nudge).not.toHaveBeenCalled();
    });

    it('a fresh tick, no tick, a stopping tick or an unreadable transcript → no nudge', async () => {
      h.set({ transcript: { messages: [tickMessage(START - 5 * MIN)], atTurnBoundary: true } });
      await patrol();
      h.set({ transcript: { messages: [], atTurnBoundary: true } });
      await patrol();
      h.set({ transcript: { messages: [tickMessage(START - 40 * MIN, 'stopping')], atTurnBoundary: true } });
      await patrol();
      h.set({ transcript: null });
      await patrol();
      expect(h.nudge).not.toHaveBeenCalled();
    });

    it('PAN-6346: an idle stop (phase=stopping, pipeline idle) is never nudged, but a stale phase=idle tick is', async () => {
      // The skill ends a loop with nothing pickable and nothing in flight with this marker.
      h.set({ transcript: { messages: [tickMessage(START, 'stopping', 'pipeline idle — nothing pickable')], atTurnBoundary: true } });
      for (let i = 0; i < 90; i += 1) {
        expect(await patrol()).toEqual([]);
        vi.advanceTimersByTime(MIN);
      }
      expect(h.nudge).not.toHaveBeenCalled();

      // The same stale tick with phase=idle reads as a loop that should still be ticking.
      h.set({ transcript: { messages: [tickMessage(Date.now() - 40 * MIN, 'idle', 'pipeline idle — nothing pickable')], atTurnBoundary: true } });
      await patrol();
      expect(h.nudge).toHaveBeenCalledTimes(1);
    });

    it('paused flywheel → no nudge', async () => {
      h.set({
        run: 'paused',
        conv: conv({ status: 'ended', endedAt: new Date(BOOT - 60 * MIN).toISOString() }),
        transcript: { messages: [tickMessage(BOOT - 61 * MIN)], atTurnBoundary: true },
      });
      for (let i = 0; i < 30; i += 1) {
        expect(await patrol()).toEqual([]);
        vi.advanceTimersByTime(MIN);
      }
      expect(h.nudge).not.toHaveBeenCalled();
      expect(h.resume).not.toHaveBeenCalled();
    });

    it('a failed delivery is reported once and not retried every minute', async () => {
      h.set({ transcript: { messages: [tickMessage(START - 25 * MIN)], atTurnBoundary: true } });
      h.nudge.mockRejectedValueOnce(new Error('herdr refused'));
      const lines = await patrol();
      expect(lines[0]).toMatch(/could not deliver.*herdr refused/);
      expect(h.log).toHaveBeenCalledWith(expect.stringContaining('herdr refused'), 'warn', { id: `flywheel-nudge:${new Date(START - 25 * MIN).toISOString()}`, audience: 'feed' });
      vi.advanceTimersByTime(MIN);
      expect(await patrol()).toEqual([]);
      expect(h.nudge).toHaveBeenCalledTimes(1);
    });
  });

  describe('resume after a host reboot', () => {
    const beforeBoot = { messages: [tickMessage(BOOT - 30 * MIN)], atTurnBoundary: true };

    it('a row the reboot left active (or the post-boot sweep ended) is resumed once', async () => {
      h.set({ run: 'paused', conv: conv({ status: 'active' }), transcript: beforeBoot });
      expect(await patrol()).toEqual(['watchFlywheelLoop: resumed conv-flywheel after the host reboot']);
      expect(h.resume).toHaveBeenCalledWith(BOOT);

      h.set({ conv: conv({ status: 'ended', endedAt: new Date(BOOT + 2 * MIN).toISOString() }) });
      vi.advanceTimersByTime(10 * MIN);
      expect(await patrol()).toEqual([]);
      expect(h.resume).toHaveBeenCalledTimes(1);
    });

    it('a start in low-data mode holds it, without spending an attempt, until the release (PAN-7396)', async () => {
      h.set({ run: 'paused', conv: conv({ status: 'active' }), transcript: beforeBoot });
      beginStartHold('iPhone hotspot');
      try {
        expect(await patrol()).toEqual([]);
        expect(await patrol()).toEqual([]);
        expect(heldStart()?.items).toMatchObject([{ kind: 'flywheel' }]);
        releaseStartHold();
        expect(await patrol()).toEqual(['watchFlywheelLoop: resumed conv-flywheel after the host reboot']);
        expect(await patrol()).toEqual([]);
      } finally {
        resetStartHoldForTests();
      }
    });

    it('a row ended by the post-boot sweep is resumed', async () => {
      h.set({ run: 'paused', conv: conv({ status: 'ended', endedAt: new Date(BOOT + 2 * MIN).toISOString() }), transcript: beforeBoot });
      await patrol();
      expect(h.resume).toHaveBeenCalledTimes(1);
    });

    it('an operator pause before the boot is left alone', async () => {
      h.set({ run: 'paused', conv: conv({ status: 'ended', endedAt: new Date(BOOT - 5 * MIN).toISOString() }), transcript: beforeBoot });
      await patrol();
      expect(h.resume).not.toHaveBeenCalled();
    });

    it('an operator pause after the boot is left alone: the transcript moved after the boot', async () => {
      h.set({
        run: 'paused',
        conv: conv({ status: 'ended', endedAt: new Date(START).toISOString() }),
        transcript: { messages: [...beforeBoot.messages, tickMessage(BOOT + 10 * MIN)], atTurnBoundary: true },
      });
      await patrol();
      expect(h.resume).not.toHaveBeenCalled();
    });

    it('a stop the dashboard recorded since the boot ends the attempts', async () => {
      h.set({ run: 'paused', conv: conv({ status: 'active' }), transcript: beforeBoot });
      h.resume.mockResolvedValue({ kind: 'refused', reason: 'stopped on purpose' });
      expect((await patrol())[0]).toMatch(/did not resume.*stopped on purpose/);
      vi.advanceTimersByTime(FLYWHEEL_RESUME_RETRY_MS * 3);
      await patrol();
      expect(h.resume).toHaveBeenCalledTimes(1);
    });

    it('a graceful stop, a --no-resume boot, a mid-fork row or a row created after the boot → no resume', async () => {
      h.set({ run: 'paused', conv: conv(), transcript: { messages: [tickMessage(BOOT - 30 * MIN, 'stopping')], atTurnBoundary: true } });
      await patrol();
      h.set({ transcript: beforeBoot, noResume: true });
      await patrol();
      h.set({ noResume: false, conv: conv({ forkStatus: 'pending' }) });
      await patrol();
      h.set({ conv: conv({ createdAt: new Date(BOOT + MIN).toISOString() }), transcript: { messages: [], atTurnBoundary: true } });
      await patrol();
      expect(h.resume).not.toHaveBeenCalled();
    });

    it('never auto-resumes after a safe shutdown: the drain ended the row just before the reboot (D-9)', async () => {
      // `pan shutdown` stopped the idle loop 30 s before the host went down; the
      // next boot consumed the shutdown record and offered the loop in Needs you
      // (PAN-5671). Every other resume rule holds, and the offer is the only way back.
      h.set({
        run: 'paused',
        conv: conv({ status: 'ended', endedAt: new Date(BOOT - 30_000).toISOString() }),
        transcript: beforeBoot,
        draining: false,
      });
      for (let i = 0; i < 30; i += 1) {
        expect(await patrol()).toEqual([]);
        vi.advanceTimersByTime(MIN);
      }
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.nudge).not.toHaveBeenCalled();
    });

    it('does nothing while the shutdown record exists (a drain in progress)', async () => {
      // A loop that would otherwise be resumed, then one that would otherwise be nudged.
      h.set({ run: 'paused', conv: conv({ status: 'active' }), transcript: beforeBoot, draining: true });
      expect(await patrol()).toEqual([]);
      h.set({ run: 'running', transcript: { messages: [tickMessage(START - 40 * MIN)], atTurnBoundary: true } });
      expect(await patrol()).toEqual([]);
      expect(h.resume).not.toHaveBeenCalled();
      expect(h.nudge).not.toHaveBeenCalled();
    });

    it('a resume whose /pan-flywheel delivery failed is nudged on the next patrol', async () => {
      // The conversation respawned, but sending the skill threw, so the route answered 500.
      h.set({ run: 'paused', conv: conv({ status: 'active' }), transcript: beforeBoot });
      h.resume.mockResolvedValueOnce({ kind: 'failed', reason: 'Flywheel message not delivered' });
      await patrol();
      expect(h.resume).toHaveBeenCalledTimes(1);

      // Now running, idle, and its newest tick is from before the boot.
      h.set({ run: 'running' });
      vi.advanceTimersByTime(MIN);
      expect((await patrol())[0]).toMatch(/sent \/pan-flywheel/);
      expect(h.nudge).toHaveBeenCalledTimes(1);
      expect(h.resume).toHaveBeenCalledTimes(1);
    });

    it('a loop that never printed a tick is not resumed after a reboot', async () => {
      h.set({
        run: 'paused',
        conv: conv({ status: 'active' }),
        transcript: { messages: [{ role: 'user', text: '/pan-flywheel', createdAt: new Date(BOOT - 30 * MIN).toISOString() }], atTurnBoundary: false },
      });
      await patrol();
      expect(h.resume).not.toHaveBeenCalled();
    });

    it('a failed resume is retried after the retry delay, at most the attempt limit', async () => {
      h.set({ run: 'paused', conv: conv(), transcript: beforeBoot });
      h.resume.mockResolvedValue({ kind: 'failed', reason: 'dashboard unreachable' });
      await patrol();
      vi.advanceTimersByTime(MIN);
      await patrol();
      expect(h.resume).toHaveBeenCalledTimes(1);
      for (let i = 1; i < FLYWHEEL_RESUME_MAX_ATTEMPTS + 2; i += 1) {
        vi.advanceTimersByTime(FLYWHEEL_RESUME_RETRY_MS);
        await patrol();
      }
      expect(h.resume).toHaveBeenCalledTimes(FLYWHEEL_RESUME_MAX_ATTEMPTS);
      expect(h.log).toHaveBeenLastCalledWith(
        expect.stringContaining('stopped trying'), 'warn', { id: 'flywheel-resume', audience: 'feed', needsYou: true },
      );
      // PAN-6732: an attempt that is retried is not news, and the loop running again unpins the give-up.
      expect(h.log.mock.calls.slice(0, -1).map(([, , row]) => row))
        .toEqual(Array(FLYWHEEL_RESUME_MAX_ATTEMPTS - 1).fill({ id: 'flywheel-resume', audience: 'diagnostic' }));
      h.set({ run: 'running', transcript: null });
      await patrol();
      expect(h.log).toHaveBeenLastCalledWith('Flywheel loop is running again', 'info', { id: 'flywheel-resume', audience: 'diagnostic' });
    });
  });
});

describe('watchFlywheelLoop and a deliberate pause across a dashboard restart (PAN-5673)', () => {
  const DASHBOARD = 'http://127.0.0.1:3011';
  let home: string;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    __resetFlywheelWatchdogStateForTests();
    flywheelActions.resumeFlywheel.mockClear();
    const { mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    home = join(tmpdir(), `pan-5673-watchdog-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(home, 'projects', 'fixture'), { recursive: true });
    process.env.OVERDECK_HOME = home;
    vi.resetModules();
    // The deacon's resume reaches the dashboard's route handler, in this process.
    vi.stubGlobal('fetch', async (_url: URL, init: RequestInit) => {
      const { postFlywheelResumePayload } = await import('../../../../src/dashboard/server/routes/flywheel.js');
      const result = await postFlywheelResumePayload(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(result.body), { status: result.status });
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    const { closeOverdeckDatabase } = await import('../../../../src/lib/overdeck/infra.js');
    closeOverdeckDatabase();
    const { rmSync } = await import('node:fs');
    rmSync(home, { recursive: true, force: true });
    delete process.env.OVERDECK_HOME;
  });

  /** The operator pauses the dead loop after the reboot; then the dashboard restarts (`pan reload`). */
  async function pauseThenRestartDashboard(paused: boolean): Promise<void> {
    const { join } = await import('node:path');
    const conversations = await import('../../../../src/lib/overdeck/conversations.js');
    const marks = await import('../../../../src/lib/overdeck/conversation-stop-marks.js');
    const infra = await import('../../../../src/lib/overdeck/infra.js');
    conversations.createConversation({ name: 'conv-flywheel', tmuxSession: 'conv-flywheel', cwd: join(home, 'projects', 'fixture'), harness: 'claude-code' });
    if (paused) marks.recordConversationStop('conv-flywheel', BOOT + 2 * MIN);
    conversations.markConversationEnded('conv-flywheel', BOOT + 2 * MIN);
    infra.closeOverdeckDatabase();
    vi.resetModules();
  }

  function rebootedRun(): Partial<FlywheelWatchdogDeps> {
    return {
      readRun: async () => ({ run: 'paused', conv: conv({ status: 'ended', endedAt: new Date(BOOT + 2 * MIN).toISOString() }) }),
      readTranscript: async () => ({ messages: [tickMessage(BOOT - 30 * MIN)], atTurnBoundary: true }),
      paneState: async () => 'unknown',
      nudge: vi.fn(async () => undefined),
      resume: (sinceMs) => resumeFlywheelThroughRoute(sinceMs, DASHBOARD),
      isNoResumeBoot: () => false,
      isDraining: () => false,
      bootTimeMs: () => BOOT,
      log: vi.fn(),
      now: () => Date.now(),
    };
  }

  it('does not resume a Flywheel the operator paused before the dashboard restarted', async () => {
    await pauseThenRestartDashboard(true);
    const deps = rebootedRun();

    expect((await watchFlywheelLoop(deps))[0]).toMatch(/did not resume.*stopped on purpose/);
    vi.advanceTimersByTime(FLYWHEEL_RESUME_RETRY_MS * 3);
    expect(await watchFlywheelLoop(deps)).toEqual([]);
    expect(flywheelActions.resumeFlywheel).not.toHaveBeenCalled();
  });

  it('still resumes a Flywheel the reboot stopped (no deliberate pause)', async () => {
    await pauseThenRestartDashboard(false);
    expect(await watchFlywheelLoop(rebootedRun())).toEqual(['watchFlywheelLoop: resumed conv-flywheel after the host reboot']);
    expect(flywheelActions.resumeFlywheel).toHaveBeenCalledTimes(1);
  });
});

describe('watchFlywheelLoop failure isolation (PAN-5667)', () => {
  it('a failing read returns no lines instead of throwing', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    __resetFlywheelWatchdogStateForTests();
    await expect(watchFlywheelLoop({ readRun: async () => { throw new Error('database locked'); } })).resolves.toEqual([]);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('readWatchdogTranscriptFile against real Claude JSONL (PAN-5667)', () => {
  let dir: string;
  beforeEach(async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    dir = await mkdtemp(join(tmpdir(), 'flywheel-watchdog-'));
  });
  afterEach(async () => {
    const { rm } = await import('node:fs/promises');
    await rm(dir, { recursive: true, force: true });
  });

  const user = (uuid: string, ts: string, text: string) =>
    JSON.stringify({ type: 'user', uuid, timestamp: ts, message: { role: 'user', content: text } });
  const assistant = (uuid: string, ts: string, content: unknown[], stopReason: string) =>
    JSON.stringify({ type: 'assistant', uuid, timestamp: ts, message: { id: `msg-${uuid}`, role: 'assistant', model: 'claude', type: 'message', stop_reason: stopReason, content } });
  const tick = 'flywheel-tick: tick=7 pick=none phase=idle in-flight=none needs-you=none';

  async function read(name: string, lines: string[]) {
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const file = join(dir, `${name}.jsonl`);
    await writeFile(file, `${lines.join('\n')}\n`);
    const { readWatchdogTranscriptFile } = await import('../../../../src/lib/cloister/flywheel-watchdog.js');
    return readWatchdogTranscriptFile(file);
  }

  it('an ended turn is a turn boundary, and its tick is found', async () => {
    const result = await read('ended', [
      user('u1', '2026-11-25T12:00:00.000Z', '/pan-flywheel'),
      assistant('a1', '2026-11-25T12:01:00.000Z', [{ type: 'text', text: `Done.\n${tick}` }], 'end_turn'),
    ]);
    expect(result?.atTurnBoundary).toBe(true);
    expect(result?.messages.at(-1)?.text).toContain('flywheel-tick:');
  });

  it('a tool call waiting on its result is not a turn boundary', async () => {
    const result = await read('pending-tool', [
      user('u1', '2026-11-25T12:00:00.000Z', '/pan-flywheel'),
      assistant('a1', '2026-11-25T12:01:00.000Z', [
        { type: 'text', text: 'Checking.' },
        { type: 'tool_use', id: 'toolu_1', name: 'AskUserQuestion', input: { questions: [] } },
      ], 'tool_use'),
    ]);
    expect(result?.atTurnBoundary).toBe(false);
  });

  it('a tool call an earlier session never finished does not hide a later turn boundary (PAN-7155)', async () => {
    const result = await read('orphaned-tool', [
      assistant('a1', '2026-11-25T12:01:00.000Z', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }], 'tool_use'),
      user('u1', '2026-11-25T12:10:00.000Z', 'resumed after a crash'),
      assistant('a2', '2026-11-25T12:11:00.000Z', [{ type: 'text', text: `Done.\n${tick}` }], 'end_turn'),
    ]);
    expect(result?.atTurnBoundary).toBe(true);
  });

  it('a user message after an ended turn is not a turn boundary', async () => {
    const result = await read('trailing-user', [
      assistant('a1', '2026-11-25T12:01:00.000Z', [{ type: 'text', text: `Done.\n${tick}` }], 'end_turn'),
      user('u2', '2026-11-25T12:30:00.000Z', 'what is in flight?'),
    ]);
    expect(result?.atTurnBoundary).toBe(false);
  });

  it('a missing file reads as null', async () => {
    const { readWatchdogTranscriptFile } = await import('../../../../src/lib/cloister/flywheel-watchdog.js');
    await expect(readWatchdogTranscriptFile('/nonexistent/flywheel.jsonl')).resolves.toBeNull();
  });
});
