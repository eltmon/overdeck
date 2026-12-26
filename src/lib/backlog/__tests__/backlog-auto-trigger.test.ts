import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock issue-service-singleton before importing sequencer-agent (which lazy-requires it)
const mockGetIssues = vi.fn().mockReturnValue([
  { id: '1', ref: 'PAN-1', title: 'Real issue', description: '', state: 'open', labels: [], tracker: 'github', url: '' },
]);
vi.mock('../../dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: mockGetIssues }),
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
import { resetDataModeForTests, setDataModeState } from '../../network/data-mode.js';
import { EmptyBacklogError, spawnSequencerAgent } from '../sequencer-agent.js';

function writeSequence(key: string): void {
  mkdirSync(join(ROOTS[key]!, '.pan', 'backlog'), { recursive: true });
  writeFileSync(join(ROOTS[key]!, '.pan', 'backlog', 'sequence.md'), '# seq\n', 'utf-8');
}

describe('backlog-auto-trigger', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetBacklogAutoTriggerForTests();
    vi.mocked(spawnSequencerAgent).mockReset().mockResolvedValue({ id: 'sequencer-overdeck', role: 'sequencer' } as never);
    ROOTS.overdeck = mkdtempSync(join(tmpdir(), 'pan-1999-od-'));
    ROOTS['mind-your-now'] = mkdtempSync(join(tmpdir(), 'pan-1999-myn-'));
    delete process.env.OVERDECK_NO_RESUME;
    delete process.env.OVERDECK_DISABLE_DEACON;
  });
  afterEach(() => {
    vi.useRealTimers();
    for (const root of Object.values(ROOTS)) rmSync(root, { recursive: true, force: true });
    delete process.env.OVERDECK_NO_RESUME;
    delete process.env.OVERDECK_DISABLE_DEACON;
  });

  it('PAN-7396: waits while Overdeck saves data, and runs once afterwards', async () => {
    setDataModeState({ setting: 'auto', low: true, reason: 'iPhone hotspot' });
    triggerDebouncedIncrementalPass('overdeck');
    await vi.advanceTimersByTimeAsync(3 * MIN_AUTO_PASS_INTERVAL_MS);
    expect(spawnSequencerAgent).not.toHaveBeenCalled();
    resetDataModeForTests();
    await vi.advanceTimersByTimeAsync(2 * MIN_AUTO_PASS_INTERVAL_MS);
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

  describe('the 30-minute automatic-pass window (PAN-5357)', () => {
    it('deltas inside the window coalesce into one pass at the window end', async () => {
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);

      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(60_000);
      triggerDebouncedIncrementalPass('overdeck');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(MIN_AUTO_PASS_INTERVAL_MS);
      expect(spawnSequencerAgent).toHaveBeenCalledTimes(2);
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
