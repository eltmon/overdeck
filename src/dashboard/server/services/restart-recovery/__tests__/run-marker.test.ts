/**
 * PAN-5803 WI-2: the dashboard run marker and the previous-run verdict.
 * The marker file is an in-memory fake; timers are fake (no real waits).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ACTIVITY_SLACK_MS,
  _resetRunMarkerForTests,
  classifyPreviousRun,
  parseRunMarker,
  RUN_MARKER_HEARTBEAT_MS,
  stampDashboardRunCleanExit,
  startDashboardRunMarker,
  type DashboardRunMarker,
  type RunMarkerDeps,
} from '../run-marker.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const BOOT = Date.parse('2026-12-01T08:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

function marker(overrides: Partial<DashboardRunMarker> = {}): DashboardRunMarker {
  return {
    version: 1,
    pid: 100,
    startedAt: iso(BOOT + 5 * MIN),
    hostBootAt: iso(BOOT),
    aliveAt: iso(BOOT + 2 * HOUR),
    cleanExitAt: null,
    ...overrides,
  };
}

describe('classifyPreviousRun', () => {
  it('answers no-marker without a marker', () => {
    expect(classifyPreviousRun(null, BOOT)).toEqual({ unclean: false, reason: 'no-marker' });
  });

  it('answers clean-exit for the same host boot with a clean stamp', () => {
    const previous = marker({ cleanExitAt: iso(BOOT + 2 * HOUR) });
    expect(classifyPreviousRun(previous, BOOT + 30_000)).toEqual({ unclean: false, reason: 'clean-exit' });
  });

  it('answers no-clean-exit for the same host boot without a stamp, window ending aliveAt + 90 s', () => {
    const previous = marker();
    const aliveMs = Date.parse(previous.aliveAt);
    expect(classifyPreviousRun(previous, BOOT)).toEqual({
      unclean: true,
      reason: 'no-clean-exit',
      endedAtMs: aliveMs,
      windowEndMs: aliveMs + 90_000,
    });
    expect(ACTIVITY_SLACK_MS).toBe(90_000);
  });

  it('answers host-rebooted without a stamp after a reboot', () => {
    const previous = marker();
    const aliveMs = Date.parse(previous.aliveAt);
    const newBoot = aliveMs + 3 * MIN;
    expect(classifyPreviousRun(previous, newBoot)).toEqual({
      unclean: true,
      reason: 'host-rebooted',
      endedAtMs: aliveMs,
      windowEndMs: aliveMs + ACTIVITY_SLACK_MS,
    });
  });

  it('answers host-rebooted when the clean stamp is 2 min before the new boot, window ending at the new boot', () => {
    const cleanMs = BOOT + 2 * HOUR;
    const newBoot = cleanMs + 2 * MIN;
    expect(classifyPreviousRun(marker({ cleanExitAt: iso(cleanMs) }), newBoot)).toEqual({
      unclean: true,
      reason: 'host-rebooted',
      endedAtMs: cleanMs,
      windowEndMs: newBoot,
    });
  });

  it('answers clean-exit when the clean stamp is 3 h before the new boot (pan down, then a later reboot)', () => {
    const cleanMs = BOOT + 2 * HOUR;
    expect(classifyPreviousRun(marker({ cleanExitAt: iso(cleanMs) }), cleanMs + 3 * HOUR)).toEqual({
      unclean: false,
      reason: 'clean-exit',
    });
  });

  it('treats host boot times within 5 min as the same boot', () => {
    expect(classifyPreviousRun(marker(), BOOT + 4 * MIN).reason).toBe('no-clean-exit');
  });

  describe('a clean stamp with cleanExitCause (PAN-6465)', () => {
    const cleanMs = BOOT + 2 * HOUR;

    it('answers host-rebooted for a signal stamp 27 min before the new boot', () => {
      const previous = marker({ cleanExitAt: iso(cleanMs), cleanExitCause: 'signal' });
      expect(classifyPreviousRun(previous, cleanMs + 27 * MIN)).toEqual({
        unclean: true,
        reason: 'host-rebooted',
        endedAtMs: cleanMs,
        windowEndMs: cleanMs + ACTIVITY_SLACK_MS,
      });
    });

    it('answers clean-exit for an operator stamp 27 min before the new boot', () => {
      const previous = marker({ cleanExitAt: iso(cleanMs), cleanExitCause: 'operator' });
      expect(classifyPreviousRun(previous, cleanMs + 27 * MIN)).toEqual({ unclean: false, reason: 'clean-exit' });
    });

    it('answers clean-exit for a legacy stamp without the cause 27 min before the new boot', () => {
      const previous = marker({ cleanExitAt: iso(cleanMs) });
      expect(classifyPreviousRun(previous, cleanMs + 27 * MIN)).toEqual({ unclean: false, reason: 'clean-exit' });
    });

    it('keeps a signal stamp 2 min before the new boot on the unchanged branch, window ending at the new boot', () => {
      const previous = marker({ cleanExitAt: iso(cleanMs), cleanExitCause: 'signal' });
      const newBoot = cleanMs + 2 * MIN;
      expect(classifyPreviousRun(previous, newBoot)).toEqual({
        unclean: true,
        reason: 'host-rebooted',
        endedAtMs: cleanMs,
        windowEndMs: newBoot,
      });
    });

    it('answers clean-exit for a signal stamp on the same host boot', () => {
      const previous = marker({ cleanExitAt: iso(cleanMs), cleanExitCause: 'signal' });
      expect(classifyPreviousRun(previous, BOOT + 30_000)).toEqual({ unclean: false, reason: 'clean-exit' });
    });
  });
});

describe('parseRunMarker', () => {
  it('rejects text that is not a version-1 marker', () => {
    expect(parseRunMarker('not json')).toBeNull();
    expect(parseRunMarker(JSON.stringify({ ...marker(), version: 2 }))).toBeNull();
    expect(parseRunMarker(JSON.stringify({ ...marker(), aliveAt: 'later' }))).toBeNull();
    expect(parseRunMarker(JSON.stringify(marker()))).toEqual(marker());
  });

  it('handles cleanExitCause (PAN-6465): a legacy marker without it equals itself, a stamped cause round-trips, and a bogus cause is dropped', () => {
    expect(parseRunMarker(JSON.stringify(marker()))).toEqual(marker());

    const withCause = marker({ cleanExitAt: iso(BOOT + 2 * HOUR), cleanExitCause: 'signal' });
    expect(parseRunMarker(JSON.stringify(withCause))).toEqual(withCause);

    const bogus = { ...marker({ cleanExitAt: iso(BOOT + 2 * HOUR) }), cleanExitCause: 'bogus' };
    const parsed = parseRunMarker(JSON.stringify(bogus));
    expect(parsed).not.toBeNull();
    expect(parsed).toEqual(marker({ cleanExitAt: iso(BOOT + 2 * HOUR) }));
  });
});

describe('startDashboardRunMarker and the heartbeat', () => {
  const PATH = '/fake-home/dashboard-run.json';
  const STOP_INTENT_PATH = '/fake-home/dashboard-stop-intent.json';
  let files: Map<string, string>;
  let now: number;
  let writes: number;
  let signals: Map<string, () => void>;

  function deps(overrides: Partial<RunMarkerDeps> = {}): Partial<RunMarkerDeps> {
    return {
      now: () => now,
      hostBootMs: () => BOOT,
      pid: 4242,
      path: () => PATH,
      readFile: async (path) => {
        const text = files.get(path);
        if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return text;
      },
      writeFileAtomic: async (path, content) => {
        writes += 1;
        files.set(path, content);
      },
      readFileSync: (path) => {
        const text = files.get(path);
        if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return text;
      },
      writeFileAtomicSync: (path, content) => {
        writes += 1;
        files.set(path, content);
      },
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
      onStopSignal: (signal, listener) => {
        signals.set(signal, listener);
        return () => signals.delete(signal);
      },
      stopIntentPath: () => STOP_INTENT_PATH,
      ...overrides,
    };
  }

  function setStopIntent(requestedAtMs: number): void {
    files.set(
      STOP_INTENT_PATH,
      JSON.stringify({ version: 1, requestedAt: iso(requestedAtMs), requesterPid: 1, targetPids: [1] }),
    );
  }

  const onDisk = (): DashboardRunMarker => parseRunMarker(files.get(PATH) ?? '') as DashboardRunMarker;

  beforeEach(() => {
    vi.useFakeTimers();
    files = new Map();
    now = BOOT + 10 * MIN;
    writes = 0;
    signals = new Map();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    _resetRunMarkerForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('classifies the previous marker and writes this run with cleanExitAt null', async () => {
    files.set(PATH, JSON.stringify(marker({ pid: 7, aliveAt: iso(BOOT + 9 * MIN) })));
    const verdict = await startDashboardRunMarker(deps());
    expect(verdict).toMatchObject({ unclean: true, reason: 'no-clean-exit', endedAtMs: BOOT + 9 * MIN });
    expect(onDisk()).toEqual({
      version: 1,
      pid: 4242,
      startedAt: iso(now),
      hostBootAt: iso(BOOT),
      aliveAt: iso(now),
      cleanExitAt: null,
    });
  });

  it('answers no-marker on a first boot', async () => {
    expect(await startDashboardRunMarker(deps())).toEqual({ unclean: false, reason: 'no-marker' });
  });

  it('answers host-rebooted end to end for an on-disk signal stamp 27 min before the new boot (PAN-6465)', async () => {
    const oldBootMs = BOOT - HOUR;
    const cleanMs = BOOT - 27 * MIN;
    files.set(
      PATH,
      JSON.stringify(marker({ hostBootAt: iso(oldBootMs), cleanExitAt: iso(cleanMs), cleanExitCause: 'signal' })),
    );
    const verdict = await startDashboardRunMarker(deps({ hostBootMs: () => BOOT }));
    expect(verdict).toEqual({
      unclean: true,
      reason: 'host-rebooted',
      endedAtMs: cleanMs,
      windowEndMs: cleanMs + ACTIVITY_SLACK_MS,
    });
  });

  it('advances aliveAt every heartbeat', async () => {
    await startDashboardRunMarker(deps());
    const started = onDisk().startedAt;
    now += RUN_MARKER_HEARTBEAT_MS;
    await vi.advanceTimersByTimeAsync(RUN_MARKER_HEARTBEAT_MS);
    expect(onDisk().aliveAt).toBe(iso(now));
    expect(onDisk().startedAt).toBe(started);
  });

  it('stops the heartbeat for good when the file names a newer dashboard', async () => {
    await startDashboardRunMarker(deps());
    const newer = marker({ pid: 9999, startedAt: iso(now + MIN), aliveAt: iso(now + MIN) });
    files.set(PATH, JSON.stringify(newer));
    const before = writes;
    now += RUN_MARKER_HEARTBEAT_MS;
    await vi.advanceTimersByTimeAsync(3 * RUN_MARKER_HEARTBEAT_MS);
    expect(writes).toBe(before);
    expect(onDisk()).toEqual(newer);
  });

  it('stampDashboardRunCleanExit writes cleanExitAt and stops the heartbeat', async () => {
    await startDashboardRunMarker(deps());
    now += 30_000;
    stampDashboardRunCleanExit();
    expect(onDisk().cleanExitAt).toBe(iso(now));
    const before = writes;
    await vi.advanceTimersByTimeAsync(3 * RUN_MARKER_HEARTBEAT_MS);
    expect(writes).toBe(before);
    expect(onDisk().cleanExitAt).toBe(iso(now));
  });

  it('stamps from its own stop-signal listeners, once, before main.ts registers its handler', async () => {
    await startDashboardRunMarker(deps());
    expect([...signals.keys()].sort()).toEqual(['SIGHUP', 'SIGINT', 'SIGTERM']);
    now += 5_000;
    signals.get('SIGTERM')!();
    expect(onDisk().cleanExitAt).toBe(iso(now));
    const before = writes;
    now += 5_000;
    stampDashboardRunCleanExit();
    expect(writes).toBe(before);
    expect(onDisk().cleanExitAt).toBe(iso(now - 5_000));
  });

  it('re-stamps when a heartbeat write finishes after the stamp', async () => {
    let release: () => void = () => undefined;
    let hold = false;
    await startDashboardRunMarker(deps({
      writeFileAtomic: async (path, content) => {
        if (hold) await new Promise<void>((resolve) => { release = resolve; });
        writes += 1;
        files.set(path, content);
      },
    }));
    hold = true;
    now += RUN_MARKER_HEARTBEAT_MS;
    await vi.advanceTimersByTimeAsync(RUN_MARKER_HEARTBEAT_MS);
    stampDashboardRunCleanExit();
    expect(onDisk().cleanExitAt).toBe(iso(now));
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(onDisk().cleanExitAt).toBe(iso(now));
  });

  it('stampDashboardRunCleanExit does nothing when this process never started a marker', async () => {
    files.set(PATH, JSON.stringify(marker()));
    stampDashboardRunCleanExit();
    expect(onDisk().cleanExitAt).toBeNull();
  });

  it('stampDashboardRunCleanExit leaves a marker another dashboard wrote', async () => {
    await startDashboardRunMarker(deps());
    const other = marker({ pid: 9999, startedAt: iso(now + MIN) });
    files.set(PATH, JSON.stringify(other));
    stampDashboardRunCleanExit();
    expect(onDisk()).toEqual(other);
  });

  it('stampDashboardRunCleanExit never throws when the write fails', async () => {
    await startDashboardRunMarker(deps());
    let failing = false;
    const original = files.set.bind(files);
    vi.spyOn(files, 'set').mockImplementation((key, value) => {
      if (failing) throw new Error('disk full');
      return original(key, value);
    });
    failing = true;
    expect(() => stampDashboardRunCleanExit()).not.toThrow();
  });

  describe('stampDashboardRunCleanExit records cleanExitCause (PAN-6465)', () => {
    it('is signal with no intent file', async () => {
      await startDashboardRunMarker(deps());
      now += 30_000;
      stampDashboardRunCleanExit();
      expect(onDisk().cleanExitCause).toBe('signal');
    });

    it('is operator for an intent written 2 s before the stamp, after the run started', async () => {
      await startDashboardRunMarker(deps());
      const startedMs = Date.parse(onDisk().startedAt);
      now += 10_000;
      setStopIntent(now - 2_000);
      stampDashboardRunCleanExit();
      expect(Date.parse(onDisk().startedAt)).toBe(startedMs);
      expect(onDisk().cleanExitCause).toBe('operator');
    });

    it('is signal for an intent written before the run started', async () => {
      await startDashboardRunMarker(deps());
      const startedMs = Date.parse(onDisk().startedAt);
      setStopIntent(startedMs - 1_000);
      now += 2_000;
      stampDashboardRunCleanExit();
      expect(onDisk().cleanExitCause).toBe('signal');
    });

    it('is signal for a 61 s old intent and for a malformed intent', async () => {
      await startDashboardRunMarker(deps());
      now += 10_000;
      setStopIntent(now - 61_000);
      stampDashboardRunCleanExit();
      expect(onDisk().cleanExitCause).toBe('signal');

      _resetRunMarkerForTests();
      files.delete(PATH);
      now += 1_000;
      await startDashboardRunMarker(deps());
      files.set(STOP_INTENT_PATH, 'not json');
      now += 1_000;
      stampDashboardRunCleanExit();
      expect(onDisk().cleanExitCause).toBe('signal');
    });
  });
});

describe('the clean stamp lands before an exit on the next turn', () => {
  afterEach(() => {
    _resetRunMarkerForTests();
  });

  it('writes cleanExitAt synchronously, inside the signal emit', async () => {
    const files = new Map<string, string>();
    const path = '/fake-home/dashboard-run.json';
    await startDashboardRunMarker({
      now: () => BOOT + MIN,
      hostBootMs: () => BOOT,
      pid: 77,
      path: () => path,
      readFile: async (p) => files.get(p) ?? Promise.reject(new Error('ENOENT')),
      writeFileAtomic: async (p, content) => { files.set(p, content); },
      readFileSync: (p) => {
        const text = files.get(p);
        if (text === undefined) throw new Error('ENOENT');
        return text;
      },
      writeFileAtomicSync: (p, content) => { files.set(p, content); },
      setInterval: () => 1,
      clearInterval: () => undefined,
      onStopSignal: () => () => undefined,
    });
    stampDashboardRunCleanExit();
    // No await: Effect's runMain teardown exits on a later turn.
    expect(parseRunMarker(files.get(path) ?? '')?.cleanExitAt).toBe(iso(BOOT + MIN));
  });
});
