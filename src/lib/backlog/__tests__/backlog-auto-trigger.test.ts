import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { usersHomeInUse } from '../../../../tests/helpers/users-home.js';

// The trigger reads the last pass from disk. A `stat` that resolves in a
// microtask keeps that read inside the fake timers' flush, and the gate holds it
// open for the test of a change that arrives during the read.
const statGate = vi.hoisted(() => ({ wait: null as Promise<void> | null }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const { statSync } = await import('node:fs');
  return {
    ...actual,
    stat: async (path: string) => {
      await statGate.wait;
      return statSync(path);
    },
  };
});

// PAN-7460: what the early-pass check reads. By default there is no readable
// sequence, so no check gives a reason and the pause holds.
const selectionInput = vi.hoisted(() => vi.fn());
vi.mock('../pickup-input.js', () => ({ loadStartSelectionInput: selectionInput }));

// The issue read model the early-pass check reads.
const mockGetIssues = vi.fn().mockReturnValue([
  { id: '1', ref: 'PAN-1', title: 'Real issue', description: '', state: 'open', labels: [], tracker: 'github', url: '' },
]);
vi.mock('../../../dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: mockGetIssues, ticketReads: { isBeingRead: () => false } }),
}));

vi.mock('../sequencer-agent.js', async () => {
  const actual = await vi.importActual<typeof import('../sequencer-agent.js')>('../sequencer-agent.js');
  return {
    ...actual,
    spawnSequencerAgent: vi.fn().mockResolvedValue({ id: 'sequencer-overdeck', role: 'sequencer' }),
  };
});

// PAN-1999: a fake registry. PAN -> overdeck (the dashboard project), MIN -> mind-your-now.
const ROOTS: Record<string, string> = {};
const PREFIXES: Record<string, string> = { PAN: 'overdeck', MIN: 'mind-your-now' };
vi.mock('../../projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../projects.js')>();
  return {
    ...actual,
    findProjectByPath: () => null,
    loadProjectsConfigSync: () => ({ projects: {} }),
    getProjectSync: (key: string) => (ROOTS[key] ? { name: key, path: ROOTS[key] } : null),
    resolveProjectKeyForCwdAsync: async () => 'overdeck',
    resolveProjectFromIssueSync: (id: string) => {
      const key = PREFIXES[id.split('-')[0]!.toUpperCase()];
      return key ? { projectKey: key, projectName: key, projectPath: ROOTS[key] } : null;
    },
  };
});

import {
  MIN_AUTO_PASS_INTERVAL_MS,
  resetBacklogAutoTriggerForTests,
  triggerDebouncedIncrementalPass,
  triggerIncrementalPassesForIssues,
} from '../backlog-auto-trigger.js';
import { resetEarlyPassForTests } from '../early-pass.js';
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { EmptyBacklogError, spawnSequencerAgent, TicketsNotReadError } from '../sequencer-agent.js';

function writeSequence(key: string): void {
  mkdirSync(join(ROOTS[key]!, '.pan', 'backlog'), { recursive: true });
  writeFileSync(join(ROOTS[key]!, '.pan', 'backlog', 'sequence.md'), '# seq\n', 'utf-8');
}

const HOUR_MS = 60 * 60_000;
const HOME_BEFORE = process.env.OVERDECK_HOME;

const rowPath = (key: string) => join(process.env.OVERDECK_HOME!, 'agents', `sequencer-${key}`, 'state.json');

/** The `sequencer-<key>` agent row, as a started pass leaves it. */
function writeRow(key: string, fields: Record<string, unknown> = {}): void {
  mkdirSync(join(process.env.OVERDECK_HOME!, 'agents', `sequencer-${key}`), { recursive: true });
  writeFileSync(rowPath(key), JSON.stringify({
    id: `sequencer-${key}`, issueId: '', workspace: ROOTS[key], role: 'sequencer', status: 'running',
    startedAt: new Date().toISOString(), ...fields,
  }), 'utf-8');
}

/** examined-manifest.json with the mtime of a submit at `atMs`; file mtimes do not follow the fake clock. */
function writeExamined(key: string, atMs: number): void {
  const path = join(ROOTS[key]!, '.pan', 'backlog', 'examined-manifest.json');
  mkdirSync(join(ROOTS[key]!, '.pan', 'backlog'), { recursive: true });
  writeFileSync(path, '[]', 'utf-8');
  utimesSync(path, new Date(atMs), new Date(atMs));
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString(); // wall-clock-ok: fake timers

describe('backlog-auto-trigger', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetBacklogAutoTriggerForTests();
    resetEarlyPassForTests();
    selectionInput.mockReset().mockResolvedValue({ sequence: 'absent' });
    // A spawned pass leaves its agent row, which is what the pause is read from.
    vi.mocked(spawnSequencerAgent).mockReset().mockImplementation((async (_pass: string, opts: { projectKey: string }) => {
      writeRow(opts.projectKey);
      return { id: `sequencer-${opts.projectKey}`, role: 'sequencer' };
    }) as never);
    statGate.wait = null;
    process.env.OVERDECK_HOME = mkdtempSync(join(tmpdir(), 'pan-7460-home-'));
    ROOTS.overdeck = mkdtempSync(join(tmpdir(), 'pan-1999-od-'));
    ROOTS['mind-your-now'] = mkdtempSync(join(tmpdir(), 'pan-1999-myn-'));
    delete process.env.OVERDECK_NO_RESUME;
    delete process.env.OVERDECK_DISABLE_DEACON;
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const root of Object.values(ROOTS)) rmSync(root, { recursive: true, force: true });
    rmSync(process.env.OVERDECK_HOME!, { recursive: true, force: true });
    if (HOME_BEFORE === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = HOME_BEFORE;
    delete process.env.OVERDECK_NO_RESUME;
    delete process.env.OVERDECK_DISABLE_DEACON;
  });

  it('PAN-7850: starts no pass in a project of another dashboard', async () => {
    vi.setSystemTime(new Date());
    const restore = usersHomeInUse();
    try {
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(spawnSequencerAgent).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('PAN-7396: waits while Overdeck saves data, and runs once afterwards', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    triggerDebouncedIncrementalPass('overdeck');
    await vi.advanceTimersByTimeAsync(3 * MIN_AUTO_PASS_INTERVAL_MS);
    expect(spawnSequencerAgent).not.toHaveBeenCalled();
    resetDataModeForTests();
    // The link retry has its own 30 minutes, not the pause between passes.
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(spawnSequencerAgent).toHaveBeenCalledOnce();
  });

  it('calls spawnSequencerAgent after debounce', async () => {
    triggerDebouncedIncrementalPass('overdeck');
    await vi.runAllTimersAsync();
    expect(spawnSequencerAgent).toHaveBeenCalledWith('incremental', {
      projectKey: 'overdeck', projectRoot: ROOTS.overdeck, skipWhenUnchanged: true,
    });
  });

  it('collapses multiple triggers within the debounce window', async () => {
    triggerDebouncedIncrementalPass('overdeck');
    triggerDebouncedIncrementalPass('overdeck');
    triggerDebouncedIncrementalPass('overdeck');
    await vi.runAllTimersAsync();
    expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
  });

  // PAN-2396: --no-resume is the full-quiescence escape hatch — no autonomous
  // sequencer pass may spawn while the boot carries OVERDECK_NO_RESUME.
  it('suppresses the incremental pass when OVERDECK_NO_RESUME is set, and starts no window', async () => {
    process.env.OVERDECK_NO_RESUME = '1';
    triggerDebouncedIncrementalPass('overdeck');
    await vi.runAllTimersAsync();
    expect(spawnSequencerAgent).not.toHaveBeenCalled();

    delete process.env.OVERDECK_NO_RESUME;
    triggerDebouncedIncrementalPass('overdeck');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
  });


  // fix10: a peer dashboard is a read/UI peer, never an orchestrator. One ran
  // this trigger and spawned a real Opus sequencer-runner into the live session.
  it('suppresses the incremental pass in a peer dashboard, and starts no window', async () => {
    process.env.OVERDECK_DISABLE_DEACON = '1';
    triggerDebouncedIncrementalPass('overdeck');
    await vi.runAllTimersAsync();
    expect(spawnSequencerAgent).not.toHaveBeenCalled();

    delete process.env.OVERDECK_DISABLE_DEACON;
    triggerDebouncedIncrementalPass('overdeck');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
  });


  // The gate is checked at FIRE time: a timer scheduled before the operator
  // exports the env is still suppressed when it fires.
  it('suppresses an already-scheduled pass when the env appears before it fires, and starts no window', async () => {
    triggerDebouncedIncrementalPass('overdeck');
    process.env.OVERDECK_NO_RESUME = '1';
    await vi.runAllTimersAsync();
    expect(spawnSequencerAgent).not.toHaveBeenCalled();

    delete process.env.OVERDECK_NO_RESUME;
    triggerDebouncedIncrementalPass('overdeck');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
  });

  describe('the 4-hour pause between automatic passes (PAN-5357, PAN-7460)', () => {
    const calls = () => vi.mocked(spawnSequencerAgent).mock.calls.length;
    /** Triggers a change now and expects the one pass after `waitMs`, not a minute sooner. */
    async function expectPassAfter(waitMs: number): Promise<void> {
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(waitMs - 60_000);
      expect(calls()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls()).toBe(1);
    }

    it('is 4 hours', () => {
      expect(MIN_AUTO_PASS_INTERVAL_MS).toBe(4 * HOUR_MS);
    });

    it('deltas inside the pause coalesce into one pass at its end', async () => {
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(calls()).toBe(1);

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(HOUR_MS);
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(3 * HOUR_MS - 1);
      expect(calls()).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(calls()).toBe(2);
      await vi.advanceTimersByTimeAsync(2 * MIN_AUTO_PASS_INTERVAL_MS);
      expect(calls()).toBe(2);
    });

    it('holds after a restart, counted from the agent row of any pass, also one a person started', async () => {
      writeRow('overdeck', { startedAt: ago(HOUR_MS), startedBy: 'operator' });
      resetBacklogAutoTriggerForTests();
      await expectPassAfter(3 * HOUR_MS);
    });

    it('holds after a restart, counted from the examined manifest when no row is left', async () => {
      writeExamined('overdeck', Date.now() - HOUR_MS);
      resetBacklogAutoTriggerForTests();
      await expectPassAfter(3 * HOUR_MS);
    });

    it('counts from the later of the row and the examined manifest', async () => {
      writeRow('overdeck', { startedAt: ago(3 * HOUR_MS) });
      writeExamined('overdeck', Date.now() - HOUR_MS);
      await expectPassAfter(3 * HOUR_MS);
    });

    it('does not count a start that failed', async () => {
      writeExamined('overdeck', Date.now() - 5 * HOUR_MS);
      writeRow('overdeck', {
        status: 'stopped', startedAt: ago(HOUR_MS), lastFailureAt: ago(HOUR_MS), lastFailureReason: 'harness never started',
      });

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);

      expect(calls()).toBe(1);
    });

    it('keeps the newer timer of a change that arrives while the last pass is being read', async () => {
      writeRow('overdeck', { startedAt: ago(HOUR_MS) });
      let release!: () => void;
      statGate.wait = new Promise<void>((resolve) => { release = resolve; });

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      triggerDebouncedIncrementalPass('overdeck');
      release();
      statGate.wait = null;
      await vi.advanceTimersByTimeAsync(0);
      expect(calls()).toBe(0);

      // The pause ends early for the newer timer only: it reads the disk again.
      rmSync(rowPath('overdeck'));
      await vi.advanceTimersByTimeAsync(30_000);

      expect(calls()).toBe(1);
    });

    it('a skipped pass does not start the window', async () => {
      vi.mocked(spawnSequencerAgent).mockResolvedValueOnce(null);

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);

      expect(spawnSequencerAgent).toHaveBeenCalledTimes(2);
    });

    it('a failed pass does not start the window', async () => {
      vi.mocked(spawnSequencerAgent).mockRejectedValueOnce(new Error('boom'));

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);

      expect(spawnSequencerAgent).toHaveBeenCalledTimes(2);
    });
  });

  describe('a pass before the pause ends (PAN-7460)', () => {
    const calls = () => vi.mocked(spawnSequencerAgent).mock.calls.length;
    const URGENT = { identifier: 'PAN-9', title: 'Main is red', canonicalStatus: 'open', labels: ['blocks-main'] };
    let log: ReturnType<typeof vi.spyOn>;
    const logged = () => log.mock.calls.flat().join(' ');

    /** A readable sequence with PAN-1 ranked; `startable` false puts it in flight. */
    function sequenceWith({ startable }: { startable: boolean }): void {
      selectionInput.mockResolvedValue({
        sequence: 'ok',
        input: {
          doc: { nodes: [{ issue: 'PAN-1', rank: 1, size: 'S', gate: 'auto', zones: [] }], edges: [], zones: [] },
          lk: {
            labels: (id: string) => (id === 'PAN-9' ? URGENT.labels : ['ready', 'released']),
            isPlanned: () => true,
            isInPipeline: () => !startable,
          },
          slots: 4,
        },
      });
    }

    async function change(waitMs = 30_000): Promise<void> {
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(waitMs);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);
    }

    beforeEach(() => {
      log = vi.spyOn(console, 'log').mockImplementation(() => {});
      mockGetIssues.mockReturnValue([]);
    });
    afterEach(() => {
      log.mockRestore();
    });

    it('spawns after the debounce for an urgent new issue, and logs why', async () => {
      writeRow('overdeck', { startedAt: ago(HOUR_MS) });
      sequenceWith({ startable: true });
      mockGetIssues.mockReturnValue([URGENT]);

      await change();

      expect(calls()).toBe(1);
      expect(logged()).toContain('early pass for overdeck: urgent-issue');
    });

    it('spawns once when the list runs out, and a spawn skipped as unchanged does not use that pass up', async () => {
      writeRow('overdeck', { startedAt: ago(HOUR_MS) });
      sequenceWith({ startable: true });
      await change();
      expect(calls()).toBe(0);

      // The workflow label that emptied the list is no change to the order.
      vi.mocked(spawnSequencerAgent).mockResolvedValueOnce(null);
      sequenceWith({ startable: false });
      await change();
      expect(calls()).toBe(1);

      await change();
      expect(calls()).toBe(2);
      expect(logged()).toContain('early pass for overdeck: nothing-to-start');

      // That pass started: 30 minutes later the empty list is no reason again.
      await change(31 * 60_000);
      expect(calls()).toBe(2);
    });

    it('waits until 30 minutes after the last pass', async () => {
      writeRow('overdeck', { startedAt: ago(10 * 60_000) });
      sequenceWith({ startable: true });
      mockGetIssues.mockReturnValue([URGENT]);

      await change();
      await vi.advanceTimersByTimeAsync(19 * 60_000);
      expect(calls()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.dynamicImportSettled();
      await vi.advanceTimersByTimeAsync(0);

      expect(calls()).toBe(1);
    });

    it('holds to the end of the pause and warns when the check throws', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      writeRow('overdeck', { startedAt: ago(HOUR_MS) });
      selectionInput.mockRejectedValue(new Error('unreadable'));

      await change();
      await vi.advanceTimersByTimeAsync(3 * HOUR_MS - 60_000);
      expect(calls()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(calls()).toBe(1);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  describe('one sequencer per project (PAN-1999)', () => {
    it('spawns one pass per project from a delta\'s ids, never two at once', async () => {
      writeSequence('overdeck');
      writeSequence('mind-your-now');
      let inFlight = 0;
      let maxInFlight = 0;
      const releases: Array<() => void> = [];
      vi.mocked(spawnSequencerAgent).mockImplementation((async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise<void>((release) => releases.push(release));
        inFlight--;
        return { id: 'sequencer-x', role: 'sequencer' };
      }) as never);

      triggerIncrementalPassesForIssues(['PAN-1', 'MIN-2', 'PAN-3']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
      // The other project's timer keeps rescheduling while the first spawn is in flight.
      await vi.advanceTimersByTimeAsync(90_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);

      releases.shift()!();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(2);
      releases.shift()!();
      await vi.advanceTimersByTimeAsync(0);

      const keys = vi.mocked(spawnSequencerAgent).mock.calls.map((c) => (c[1] as { projectKey: string }).projectKey).sort();
      expect(keys).toEqual(['mind-your-now', 'overdeck']);
      expect(maxInFlight).toBe(1);
    });

    it('never spawns an automatic pass for a non-dashboard project without a sequence.md', async () => {
      triggerIncrementalPassesForIssues(['MIN-2']);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(spawnSequencerAgent).not.toHaveBeenCalled();
    });

    it('still spawns for the dashboard project without a sequence.md (it becomes a creation pass)', async () => {
      triggerIncrementalPassesForIssues(['PAN-1']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnSequencerAgent).toHaveBeenCalledWith('incremental', expect.objectContaining({ projectKey: 'overdeck' }));
    });

    it('holds a second overdeck delta to its own window while mind-your-now spawns unaffected', async () => {
      writeSequence('mind-your-now');
      triggerIncrementalPassesForIssues(['PAN-1']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);

      triggerIncrementalPassesForIssues(['PAN-2', 'MIN-2']);
      await vi.advanceTimersByTimeAsync(60_000);
      const calledKeys = () => vi.mocked(spawnSequencerAgent).mock.calls.map((c) => (c[1] as { projectKey: string }).projectKey);
      expect(calledKeys()).toEqual(['overdeck', 'mind-your-now']);

      await vi.advanceTimersByTimeAsync(MIN_AUTO_PASS_INTERVAL_MS);
      expect(calledKeys()).toEqual(['overdeck', 'mind-your-now', 'overdeck']);
    });

    it('a project that gets no automatic pass never delays the dashboard project\'s pass', async () => {
      // mind-your-now has no sequence.md, so it is not eligible; its timer fires first.
      triggerIncrementalPassesForIssues(['MIN-2', 'PAN-1']);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
      expect(spawnSequencerAgent).toHaveBeenCalledWith('incremental', expect.objectContaining({ projectKey: 'overdeck' }));
    });

    it('schedules nothing for an id with no registered prefix', async () => {
      triggerIncrementalPassesForIssues(['ZZZ-9', 'not-an-id']);
      await vi.runAllTimersAsync();
      expect(spawnSequencerAgent).not.toHaveBeenCalled();
    });

    it('waits 5 minutes for the tickets of a project that are being read, with one quiet line (PAN-7682)', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(spawnSequencerAgent).mockRejectedValueOnce(new TicketsNotReadError('overdeck'));

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(log.mock.calls).toEqual([[expect.stringContaining('still reads the tickets of overdeck')]]);
      expect(warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(2);
      log.mockRestore();
      warn.mockRestore();
    });

    it('logs an empty project backlog quietly and starts no window', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.mocked(spawnSequencerAgent).mockRejectedValueOnce(new EmptyBacklogError('overdeck', 0));

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);

      expect(log.mock.calls.flat().join(' ')).toContain('has no open issues to rank');
      expect(warn).not.toHaveBeenCalled();
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(2);
      log.mockRestore();
      warn.mockRestore();
    });
  });
});
