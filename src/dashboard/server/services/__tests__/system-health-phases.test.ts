/**
 * PAN-6151: a health collection that runs 5 s or longer logs each phase's
 * duration, or `pending`. PAN-6177: a phase still pending after
 * HEALTH_PHASE_TIMEOUT_MS settles with its fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  boundCollectionPhase,
  type CollectionPhases,
  formatCollectionPhases,
  HEALTH_PHASE_TIMEOUT_MS,
  watchSlowCollection,
} from '../system-health-phases.js';

/** Let a settled promise's `.then` / `.finally` chain run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

describe('watchSlowCollection', () => {
  let clock: number;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  const now = () => clock;

  /** A bounded phase with the default bound; its own timeout warning is not under test here. */
  function phase<T>(phases: CollectionPhases, name: string, work: Promise<T>): Promise<T | undefined> {
    return boundCollectionPhase<T | undefined>(phases, name, work, 0, { onTimeout: () => undefined, now, warn: () => {} });
  }

  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    warn = vi.fn<(message: string) => void>();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the pending phase once while a collection is still running (ac1)', async () => {
    const phases: CollectionPhases = new Map();
    const host = deferred();
    watchSlowCollection(phases, 0, { now, warn });
    const tracked = phase(phases, 'host', host.promise);
    void phase(phases, 'agents', new Promise<void>(() => {}));

    clock = 12;
    host.resolve();
    await tracked;
    clock = 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    clock = 20_000;
    await vi.advanceTimersByTimeAsync(15_000);

    expect(warn.mock.calls).toEqual([
      ['[system-health] collection still running after 5000ms: host=12ms agents=pending'],
    ]);
  });

  it('logs every phase duration when a collection finishes slow (ac2)', async () => {
    const phases: CollectionPhases = new Map();
    const host = deferred();
    const agents = deferred();
    const finish = watchSlowCollection(phases, 0, { now, warn });
    void phase(phases, 'host', host.promise);
    void phase(phases, 'agents', agents.promise);

    clock = 12;
    host.resolve();
    await flush();
    clock = 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    clock = 7_100;
    agents.resolve();
    await flush();
    clock = 7_250.4;
    finish();

    expect(warn.mock.calls).toEqual([
      ['[system-health] collection still running after 5000ms: host=12ms agents=pending'],
      ['[system-health] slow collection 7250ms: host=12ms agents=7100ms'],
    ]);
  });

  it('stays silent for a collection under 5 s and clears its timer (ac3)', async () => {
    const phases: CollectionPhases = new Map();
    const finish = watchSlowCollection(phases, 0, { now, warn });
    void phase(phases, 'host', Promise.resolve());

    clock = 4_999;
    await vi.advanceTimersByTimeAsync(4_999);
    finish();
    expect(vi.getTimerCount()).toBe(0);
    clock = 60_000;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(warn).not.toHaveBeenCalled();
  });
});

describe('boundCollectionPhase', () => {
  let clock: number;
  let warn: ReturnType<typeof vi.fn<(message: string) => void>>;
  const now = () => clock;

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 0;
    warn = vi.fn<(message: string) => void>();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('settles with the fallback after HEALTH_PHASE_TIMEOUT_MS and records timed-out (ac1)', async () => {
    const phases: CollectionPhases = new Map();
    let result: string | undefined;
    void boundCollectionPhase(phases, 'agents', new Promise<string>(() => {}), 0, { onTimeout: () => 'fb', now, warn })
      .then((value) => { result = value; });

    await vi.advanceTimersByTimeAsync(HEALTH_PHASE_TIMEOUT_MS - 1);
    expect(result).toBeUndefined();
    expect(phases.get('agents')).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(result).toBe('fb');
    expect(phases.get('agents')).toBe('timed-out');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('did not finish within 10000ms');
  });

  it('resolves with the value and records the duration when work settles in time (ac2)', async () => {
    const phases: CollectionPhases = new Map();
    clock = 42;
    const bounded = boundCollectionPhase(phases, 'host', Promise.resolve('real'), 0, { onTimeout: () => 'fb', now, warn });

    await expect(bounded).resolves.toBe('real');
    expect(phases.get('host')).toBe(42);
    expect(vi.getTimerCount()).toBe(0);
    expect(warn).not.toHaveBeenCalled();
  });

  it('propagates a rejection that arrives before the deadline (ac2)', async () => {
    const phases: CollectionPhases = new Map();
    const error = new Error('proc unreadable');
    clock = 7;
    const bounded = boundCollectionPhase(phases, 'host', Promise.reject(error), 0, { onTimeout: () => 'fb', now, warn });

    await expect(bounded).rejects.toBe(error);
    expect(phases.get('host')).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores a late value and swallows a late rejection (ac3)', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const phases: CollectionPhases = new Map();
      let rejectWork!: (error: Error) => void;
      const work = new Promise<string>((_, reject) => { rejectWork = reject; });
      const bounded = boundCollectionPhase(phases, 'docker', work, 0, { onTimeout: () => 'fb', now, warn });

      await vi.advanceTimersByTimeAsync(HEALTH_PHASE_TIMEOUT_MS);
      await expect(bounded).resolves.toBe('fb');
      rejectWork(new Error('late'));
      await vi.advanceTimersByTimeAsync(0);
      await flush();

      expect(unhandled).not.toHaveBeenCalled();
      expect(phases.get('docker')).toBe('timed-out');
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('formatCollectionPhases prints timed-out phases (ac4)', () => {
    expect(formatCollectionPhases(new Map([['agents', 'timed-out'], ['host', 12.4]]))).toBe('agents=timed-out host=12ms');
  });
});
