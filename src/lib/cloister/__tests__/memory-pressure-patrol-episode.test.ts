/**
 * PAN-6732 FR-9: one memory or CPU condition is one feed row for as long as it lasts. Each case plays
 * the emitted rows through the feed fold, because the id and the audience only matter together.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createActivityFeedFold, type FeedEntryRow } from '@overdeck/contracts';

import type { EmitActivityOptions } from '../../activity-logger.js';
import type { MemoryVerdict } from '../memory-governor.js';
import {
  __resetMemoryPressurePatrolState,
  patrolMemoryPressure,
  type MemoryPressurePatrolDeps,
} from '../memory-pressure-patrol.js';

vi.mock('../../persistent-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../persistent-logger.js')>()),
  logDeaconEvent: vi.fn(),
}));

const GIB = 1024 ** 3;
const START = Date.UTC(2026, 11, 18, 10, 0);
const THRESHOLDS = { warningBytes: 8 * GIB, criticalBytes: 4 * GIB };

const CRITICAL: MemoryVerdict = { band: 'hard', availableBytes: 3 * GIB, thresholds: THRESHOLDS };
const HOLDING: MemoryVerdict = {
  band: 'soft',
  availableBytes: 9 * GIB,
  thresholds: THRESHOLDS,
  // The governor keeps the shedding trigger while it winds down, so the text may still say "critical".
  trigger: { kind: 'hard', readingBytes: 3 * GIB, thresholdBytes: 4 * GIB, at: START },
};
const CPU_HOLD: MemoryVerdict = {
  band: 'soft',
  availableBytes: 20 * GIB,
  thresholds: THRESHOLDS,
  trigger: {
    kind: 'cpu', readingBytes: 0, thresholdBytes: 0, at: START,
    cpuSignal: 'psi-some-avg60', cpuReading: 55, cpuThreshold: 50,
  },
};
const WATCH: MemoryVerdict = { band: 'ok', availableBytes: 10 * GIB, thresholds: THRESHOLDS };
const CLEAR: MemoryVerdict = { band: 'ok', availableBytes: 20 * GIB, thresholds: THRESHOLDS };

describe('memory-pressure-patrol episodes', () => {
  let now: number;
  let emitted: EmitActivityOptions[];
  let recorded: string[];
  let fold: ReturnType<typeof createActivityFeedFold>;

  /** One patrol, a minute after the last; its rows reach the fold the way the event store delivers them. */
  async function tick(verdict: MemoryVerdict): Promise<void> {
    now += 60_000;
    const deps: MemoryPressurePatrolDeps = {
      assess: async () => verdict,
      readWatchReserveBytes: () => 12 * GIB,
      readSoftReserveBytes: () => 8 * GIB,
      readHardReserveBytes: () => 4 * GIB,
      readRecoveryReserveBytes: () => 16 * GIB,
      readPsiCalmConfig: () => ({ readmitAvg10: 0.05, windowMs: 600_000 }),
      census: async () => ({ processAvailable: false }) as Awaited<ReturnType<MemoryPressurePatrolDeps['census']>>,
      readNewKernelJournal: async () => '',
      emit: (entry) => {
        emitted.push(entry);
        fold.apply({
          type: 'activity.entry',
          timestamp: new Date(now).toISOString(),
          payload: { ...entry, id: entry.id ?? `row-${emitted.length}` },
        });
      },
      readCpuRecovery: () => ({ psiAvg60: 25, loadPerCore: 1 }),
      now: () => now,
      logCalibration: () => {},
      recordPressure: async (reading) => { recorded.push(reading.at); },
    };
    await patrolMemoryPressure(deps);
  }

  const feed = () => fold.rows() as FeedEntryRow[];

  beforeEach(() => {
    __resetMemoryPressurePatrolState();
    now = START;
    emitted = [];
    recorded = [];
    fold = createActivityFeedFold();
  });

  it('seven updates of one critical episode share one id; cleared re-emits it as timeline', async () => {
    for (const verdict of [CRITICAL, HOLDING, CRITICAL, HOLDING, CRITICAL, HOLDING, CRITICAL]) await tick(verdict);

    const id = 'memory-governor:2026-12-18T10:01:00.000Z';
    expect(emitted).toHaveLength(7);
    expect(emitted.every((row) => row.id === id && row.audience === 'feed')).toBe(true);
    expect(feed()).toHaveLength(1);
    expect(feed()[0]).toMatchObject({ family: 'memory', needsYou: true, since: '2026-12-18T10:01:00.000Z' });

    await tick(CLEAR);
    expect(emitted).toHaveLength(8);
    expect(emitted[7]).toMatchObject({ id, audience: 'timeline', message: expect.stringContaining('Memory pressure cleared') });
    expect(feed()).toEqual([]);
  });

  it('asks for one desktop notification per episode, and again after a recovery (PAN-7055)', async () => {
    const notified = () => emitted.filter((row) => row.desktop === true).map((row) => row.id);

    for (const verdict of [HOLDING, CRITICAL, CRITICAL, HOLDING, CRITICAL]) await tick(verdict);
    expect(notified()).toEqual(['memory-governor:2026-12-18T10:01:00.000Z']);

    await tick(CLEAR);
    await tick(CRITICAL);
    expect(notified()).toEqual([
      'memory-governor:2026-12-18T10:01:00.000Z',
      'memory-governor:2026-12-18T10:07:00.000Z',
    ]);
  });

  it('writes one record on entry, and another in the same episode only after 5 minutes (PAN-7055)', async () => {
    for (const verdict of [CRITICAL, CRITICAL, HOLDING, CRITICAL, HOLDING, CRITICAL]) await tick(verdict);
    expect(recorded).toEqual(['2026-12-18T10:01:00.000Z', '2026-12-18T10:06:00.000Z']);

    await tick(CLEAR);
    await tick(CRITICAL);
    expect(recorded.at(-1)).toBe('2026-12-18T10:08:00.000Z');
  });

  it('neither raises nor clears a row on an unknown reading (PAN-7076)', async () => {
    const unknown = (verdict: MemoryVerdict): MemoryVerdict => ({ ...verdict, availableBytes: null });
    await tick(unknown(CLEAR));
    expect(emitted).toEqual([]);

    await tick(CRITICAL);
    await tick(unknown(CRITICAL));
    await tick(CRITICAL);
    expect(emitted).toHaveLength(1);
    expect(feed()).toHaveLength(1);
  });

  it('says the amount is unknown when macOS reports critical pressure without a reading (PAN-7076)', async () => {
    await tick({
      ...CRITICAL,
      availableBytes: null,
      macPressureLevel: 'critical',
      trigger: { kind: 'mac-pressure-critical', readingBytes: null, thresholdBytes: 4 * GIB, at: START },
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.message).toContain('Memory is critical on this host: an unknown amount is available now.');
    expect(emitted[0]!.message).not.toContain('0.0 GiB is available');
    expect(recorded).toHaveLength(1);
  });

  it('pins the row to Needs you only while memory is critical', async () => {
    await tick(CRITICAL);
    expect(feed()[0]!.needsYou).toBe(true);
    await tick(HOLDING);
    expect(feed()).toHaveLength(1);
    expect(feed()[0]!.needsYou).toBe(false);
  });

  it('ends the episode when memory is only tight, and starts a new one at the next hold', async () => {
    await tick(HOLDING);
    await tick(WATCH);
    expect(emitted[1]).toMatchObject({ id: emitted[0]!.id, audience: 'timeline' });
    expect(emitted[1]!.message).toContain('The governor has released its hold');
    expect(feed()).toEqual([]);

    await tick(HOLDING);
    expect(emitted[2]!.id).toBe('memory-governor:2026-12-18T10:03:00.000Z');
    expect(feed()).toHaveLength(1);
  });

  it('a CPU hold that follows a memory hold is its own condition, and replaces the memory row', async () => {
    await tick(HOLDING);
    await tick(CPU_HOLD);
    expect(emitted.map((row) => row.id)).toEqual([
      'memory-governor:2026-12-18T10:01:00.000Z',
      'cpu-governor:2026-12-18T10:02:00.000Z',
    ]);
    expect(feed()).toHaveLength(1);
    expect(feed()[0]).toMatchObject({ family: 'cpu', key: 'entry:governor', needsYou: false });

    await tick(CLEAR);
    expect(emitted.at(-1)).toMatchObject({
      id: 'cpu-governor:2026-12-18T10:02:00.000Z',
      audience: 'timeline',
      message: expect.stringContaining('CPU pressure cleared'),
    });
    expect(feed()).toEqual([]);
  });

  it('a tight or cleared reading with no hold behind it is diagnostic', async () => {
    await tick(WATCH);
    await tick(CLEAR);
    expect(emitted.map((row) => [row.audience, row.id])).toEqual([
      ['diagnostic', 'memory-governor:2026-12-18T10:01:00.000Z'],
      ['diagnostic', 'memory-governor:2026-12-18T10:02:00.000Z'],
    ]);
    expect(feed()).toEqual([]);
  });

  it.each([['cleared', CLEAR], ['only tight', WATCH]])(
    'a Deacon restart during a critical episode leaves no pinned row once memory is %s',
    async (_name, after) => {
      await tick(CRITICAL);
      expect(feed()[0]!.needsYou).toBe(true);

      __resetMemoryPressurePatrolState();
      await tick(after);
      expect(feed()).toEqual([]);
    },
  );
});
