import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { memoryFeedLevel, patrolMemoryPressure, __resetMemoryPressurePatrolState, MemoryFeedLevel, type MemoryPressurePatrolDeps } from '../../../../src/lib/cloister/memory-pressure-patrol.js';
import type { MemoryVerdict, MemoryPressureBand } from '../../../../src/lib/cloister/memory-governor.js';
import { eventually } from '../../../helpers/eventually.js';
import { logDeaconEvent } from '../../../../src/lib/persistent-logger.js';

vi.mock('../../../../src/lib/persistent-logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/persistent-logger.js')>();
  return { ...actual, logDeaconEvent: vi.fn() };
});

// PAN-5953: ties a spawned journalctl (or any other process) to a test failure
// instead of letting it run silently and race host I/O speed.
const ledger = await vi.hoisted(async () =>
  (await import('../../../helpers/spawn-budget.js')).installSpawnLedger());

const GIB = 1024 ** 3;
const THRESHOLDS = { warningBytes: 8 * GIB, criticalBytes: 4 * GIB };

/**
 * All patrolMemoryPressure() calls outside the CPU pressure block go through
 * this helper (PAN-5953): every field is hermetic, so no test spawns
 * journalctl or writes the shared worker home's deacon.log.
 */
function hermeticDeps(overrides: Partial<MemoryPressurePatrolDeps> = {}): MemoryPressurePatrolDeps {
  return {
    assess: async () => ({ band: 'ok', availableBytes: 20 * GIB, thresholds: THRESHOLDS }),
    readWatchReserveBytes: () => 12 * GIB,
    readSoftReserveBytes: () => 8 * GIB,
    readHardReserveBytes: () => 4 * GIB,
    readRecoveryReserveBytes: () => 16 * GIB,
    readPsiCalmConfig: () => ({ readmitAvg10: 0.05, windowMs: 600_000 }),
    census: async () => ({ processAvailable: false }) as any,
    readNewKernelJournal: async () => '',
    emit: () => {},
    readCpuRecovery: () => ({ psiAvg60: 25, loadPerCore: 1 }),
    now: () => 0,
    logCalibration: () => {},
    recordPressure: async () => {},
    ...overrides,
  };
}

describe('memory-pressure-patrol', () => {
  beforeEach(() => {
    __resetMemoryPressurePatrolState();
    ledger.reset();
  });

  // PAN-5953: a spawned journalctl or census process ties a unit test to host I/O speed.
  afterEach(() => {
    expect(ledger.records.map((record) => record.program)).toEqual([]);
  });

  afterAll(() => ledger.restore());

  describe('memoryFeedLevel', () => {
    it('returns "shedding" for hard band', () => {
      const level = memoryFeedLevel('hard', 10 * GIB, 12 * GIB);
      expect(level).toBe('shedding');
    });

    it('returns "holding" for soft band', () => {
      const level = memoryFeedLevel('soft', 10 * GIB, 12 * GIB);
      expect(level).toBe('holding');
    });

    it('returns "watch" for ok band below watch reserve', () => {
      const level = memoryFeedLevel('ok', 10 * GIB, 12 * GIB);
      expect(level).toBe('watch');
    });

    it('returns "ok" for ok band above watch reserve', () => {
      const level = memoryFeedLevel('ok', 15 * GIB, 12 * GIB);
      expect(level).toBe('ok');
    });
  });

  describe('patrolMemoryPressure', () => {
    it('emits a warn-level entry when crossing into watch level', async () => {
      const emitted: object[] = [];

      const mockVerdict: MemoryVerdict = {
        band: 'ok' as const,
        availableBytes: 10 * GIB,
        thresholds: THRESHOLDS,
      };

      const deps = hermeticDeps({
        assess: async () => mockVerdict,
        emit: (entry: object) => emitted.push(entry),
      });

      const actions = await patrolMemoryPressure(deps);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        level: 'warn',
        source: 'cloister',
        link: '/resources',
      });
      expect((emitted[0] as any).message).toContain('watch reserve');
      expect((emitted[0] as any).message).toContain('10.0 GiB');
      expect(typeof (emitted[0] as any).details).toBe('string');
      expect(actions).toHaveLength(1);
    });

    it('emits nothing on second call with same watch level', async () => {
      const emitted: object[] = [];

      const mockVerdict: MemoryVerdict = {
        band: 'ok' as const,
        availableBytes: 10 * GIB,
        thresholds: THRESHOLDS,
      };

      const deps = hermeticDeps({
        assess: async () => mockVerdict,
        emit: (entry: object) => emitted.push(entry),
      });

      await patrolMemoryPressure(deps);
      expect(emitted).toHaveLength(1);

      emitted.length = 0;
      const actions = await patrolMemoryPressure(deps);

      expect(emitted).toHaveLength(0);
      expect(actions).toHaveLength(0);
    });

    it('emits a warn-level entry for soft band (admission hold)', async () => {
      const emitted: object[] = [];

      const mockVerdict: MemoryVerdict = {
        band: 'soft' as const,
        availableBytes: 7 * GIB,
        thresholds: THRESHOLDS,
      };

      const deps = hermeticDeps({
        assess: async () => mockVerdict,
        emit: (entry: object) => emitted.push(entry),
      });

      const actions = await patrolMemoryPressure(deps);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        level: 'warn',
        source: 'cloister',
      });
      expect((emitted[0] as any).message).toContain('started holding');
      expect((emitted[0] as any).message).toContain('recovery reserve');
      expect(actions).toHaveLength(1);
    });

    it('explains a hold from its stored trigger, current reading, and both exit conditions', async () => {
      const emitted: any[] = [];
      const triggerAt = Date.UTC(2026, 0, 1, 14, 22);
      const verdict: MemoryVerdict = {
        band: 'soft',
        availableBytes: 12.5 * GIB,
        thresholds: THRESHOLDS,
        trigger: { kind: 'soft-dip', readingBytes: 7 * GIB, thresholdBytes: 8 * GIB, at: triggerAt },
      };

      await patrolMemoryPressure(hermeticDeps({
        assess: async () => verdict,
        readWatchReserveBytes: () => 14 * GIB,
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].message).toContain('14:22 UTC');
      expect(emitted[0].message).toContain('dipped to 7.0 GiB, under the 8.0 GiB soft reserve');
      expect(emitted[0].message).toContain('12.5 GiB is available now');
      expect(emitted[0].message).toContain('16.0 GiB recovery reserve');
      expect(emitted[0].message).toContain('8.0 GiB soft reserve');
      expect(emitted[0].message).toContain('below 0.05 for 10 minutes');
    });

    it('emits an error-level entry for hard band (shedding)', async () => {
      const emitted: object[] = [];

      const mockVerdict: MemoryVerdict = {
        band: 'hard' as const,
        availableBytes: 3 * GIB,
        thresholds: THRESHOLDS,
      };

      const deps = hermeticDeps({
        assess: async () => mockVerdict,
        emit: (entry: object) => emitted.push(entry),
      });

      const actions = await patrolMemoryPressure(deps);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        level: 'error',
        source: 'cloister',
      });
      expect((emitted[0] as any).message).toContain('critical');
      expect(actions).toHaveLength(1);
    });

    it('attributes swap/PSI shedding without claiming current memory is below hard', async () => {
      const emitted: any[] = [];
      const verdict: MemoryVerdict = {
        band: 'hard',
        availableBytes: 12.5 * GIB,
        thresholds: THRESHOLDS,
        trigger: {
          kind: 'swap-psi',
          readingBytes: 1 * GIB,
          thresholdBytes: 2 * GIB,
          at: Date.UTC(2026, 0, 1, 14, 22),
        },
      };

      await patrolMemoryPressure(hermeticDeps({
        assess: async () => verdict,
        readWatchReserveBytes: () => 14 * GIB,
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].message).toContain('swap free fell to 1.0 GiB');
      expect(emitted[0].message).toContain('memory pressure stalls were active');
      expect(emitted[0].message).not.toContain('12.5 GiB available is under the 4.0 GiB hard reserve');
    });

    it('keeps every availability-versus-reserve claim numerically true across bands and triggers', async () => {
      const triggerCases = [
        { kind: 'soft-dip' as const, readingBytes: 7 * GIB, thresholdBytes: 8 * GIB },
        { kind: 'hard' as const, readingBytes: 3 * GIB, thresholdBytes: 4 * GIB },
        { kind: 'swap-psi' as const, readingBytes: 1 * GIB, thresholdBytes: 2 * GIB },
        { kind: 'psi-unavailable' as const, readingBytes: 1 * GIB, thresholdBytes: 2 * GIB },
      ];
      const bands: MemoryPressureBand[] = ['ok', 'soft', 'hard'];

      for (const band of bands) {
        for (const trigger of triggerCases) {
          for (const availableGib of [3, 6, 10, 20]) {
            __resetMemoryPressurePatrolState();
            const emitted: any[] = [];
            await patrolMemoryPressure(hermeticDeps({
              assess: async () => ({
                band,
                availableBytes: availableGib * GIB,
                thresholds: THRESHOLDS,
                trigger: { ...trigger, at: Date.UTC(2026, 0, 1, 14, 22) },
              }),
              emit: (entry) => emitted.push(entry),
            }));

            const message = emitted[0].message as string;
            for (const match of message.matchAll(/([\d.]+) GiB available, below the ([\d.]+) GiB/g)) {
              expect(Number(match[1])).toBeLessThan(Number(match[2]));
            }
            for (const match of message.matchAll(/([\d.]+) GiB available, at or above the ([\d.]+) GiB/g)) {
              expect(Number(match[1])).toBeGreaterThanOrEqual(Number(match[2]));
            }
            for (const match of message.matchAll(/(?:dipped|fell) to ([\d.]+) GiB, under the ([\d.]+) GiB/g)) {
              expect(Number(match[1])).toBeLessThan(Number(match[2]));
            }
          }
        }
      }
    });

    it('emits an info-level entry when recovering from watch to ok', async () => {
      const emitted: object[] = [];

      const mockVerdict: MemoryVerdict = {
        band: 'ok' as const,
        availableBytes: 10 * GIB,
        thresholds: THRESHOLDS,
      };

      const deps = hermeticDeps({
        assess: async () => mockVerdict,
        emit: (entry: object) => emitted.push(entry),
      });

      // First call: enter watch
      await patrolMemoryPressure(deps);
      expect(emitted).toHaveLength(1);
      expect((emitted[0] as any).level).toBe('warn');

      // Second call: recover to ok
      emitted.length = 0;
      const recoverVerdict: MemoryVerdict = {
        band: 'ok' as const,
        availableBytes: 15 * GIB,
        thresholds: THRESHOLDS,
      };
      const recoverDeps = {
        ...deps,
        assess: async () => recoverVerdict,
      };
      const actions = await patrolMemoryPressure(recoverDeps);

      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({
        level: 'info',
        source: 'cloister',
      });
      expect((emitted[0] as any).message).toContain('cleared');
      expect(actions).toHaveLength(1);
    });

    it('always returns a string-valued details field', async () => {
      const emitted: object[] = [];

      const mockVerdict: MemoryVerdict = {
        band: 'ok' as const,
        availableBytes: 10 * GIB,
        thresholds: THRESHOLDS,
      };

      const deps = hermeticDeps({
        assess: async () => mockVerdict,
        emit: (entry: object) => emitted.push(entry),
      });

      await patrolMemoryPressure(deps);

      expect(emitted).toHaveLength(1);
      const details = (emitted[0] as any).details;
      expect(typeof details).toBe('string');
      expect(details).toContain('MemAvailable');
      expect(details).toContain('Watch reserve');
    });

    it('prints real swap and PSI readings in the details block', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => ({
          band: 'ok',
          availableBytes: 20 * GIB,
          thresholds: THRESHOLDS,
          swapFreeBytes: 0,
          swapTotalBytes: 8 * GIB,
          psiSomeAvg10: 0,
          psiFullAvg10: 0,
        }),
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].details).toContain('Swap: 0.0 GiB free of 8.0 GiB');
      expect(emitted[0].details).toContain('PSI some avg10: 0.00 | full avg10: 0.00');
      expect(emitted[0].details).not.toContain('Swap free: unavailable');
    });

    it('labels only unreadable PSI values unavailable while preserving swap readings', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => ({
          band: 'ok',
          availableBytes: 20 * GIB,
          thresholds: THRESHOLDS,
          swapFreeBytes: 2 * GIB,
          swapTotalBytes: 8 * GIB,
          psiSomeAvg10: 0.12,
          psiFullAvg10: null,
        }),
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].details).toContain('Swap: 2.0 GiB free of 8.0 GiB');
      expect(emitted[0].details).toContain(
        'PSI some avg10: 0.12 | full avg10: unavailable (pressure stall data not readable)',
      );
    });

    it('states the governor scope in shedding text instead of claiming it admits nothing', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => ({
          band: 'hard',
          availableBytes: 3 * GIB,
          thresholds: THRESHOLDS,
        }),
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].message).not.toContain('admits nothing');
      expect(emitted[0].message).toContain('Lane launches, conversations, operator pan start, and dashboard Start are never refused for CPU pressure');
    });

    describe('CPU pressure (PAN-4311)', () => {
      const cpuTrigger = {
        kind: 'cpu' as const,
        readingBytes: 0,
        thresholdBytes: 0,
        at: Date.UTC(2026, 8, 28, 14, 5),
        cpuSignal: 'psi-some-avg60' as const,
        cpuReading: 55,
        cpuThreshold: 50,
      };
      const baseDeps = (emitted: any[], assess: () => Promise<MemoryVerdict>, extra: object = {}) => ({
        assess,
        readWatchReserveBytes: () => 12 * GIB,
        readSoftReserveBytes: () => 8 * GIB,
        readHardReserveBytes: () => 4 * GIB,
        readRecoveryReserveBytes: () => 16 * GIB,
        readPsiCalmConfig: () => ({ readmitAvg10: 0.05, windowMs: 600_000 }),
        readCpuRecovery: () => ({ psiAvg60: 25, loadPerCore: 1 }),
        readNewKernelJournal: async () => '',
        census: async () => ({ processAvailable: false }) as any,
        logCalibration: () => {},
        recordPressure: async () => {},
        emit: (entry: any) => emitted.push(entry),
        ...extra,
      });

      it('names CPU pressure and the CPU recovery threshold for a cpu trigger', async () => {
        const emitted: any[] = [];
        await patrolMemoryPressure(baseDeps(emitted, async () => ({
          band: 'soft',
          availableBytes: 20 * GIB,
          thresholds: THRESHOLDS,
          trigger: cpuTrigger,
        })));

        expect(emitted).toHaveLength(1);
        expect(emitted[0].message).toContain('CPU pressure (PSI some avg60) reached 55.0%');
        expect(emitted[0].message).toContain('falls below the 25% (PSI some avg60) recovery threshold');
        expect(emitted[0].message).not.toContain('before trigger details were available');
        expect(emitted[0].message).toContain('adds a warning to a new lane launch');
        expect(emitted[0].message).not.toContain('refuses new lane launches');
      });

      it('emits a fresh entry when a memory hold becomes a CPU hold', async () => {
        const emitted: any[] = [];
        let verdict: MemoryVerdict = {
          band: 'soft',
          availableBytes: 7 * GIB,
          thresholds: THRESHOLDS,
          trigger: { kind: 'soft-dip', readingBytes: 7 * GIB, thresholdBytes: 8 * GIB, at: cpuTrigger.at },
        };
        const deps = baseDeps(emitted, async () => verdict);

        await patrolMemoryPressure(deps);
        await patrolMemoryPressure(deps);
        verdict = { band: 'soft', availableBytes: 20 * GIB, thresholds: THRESHOLDS, trigger: cpuTrigger };
        await patrolMemoryPressure(deps);
        await patrolMemoryPressure(deps);

        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toContain('available memory dipped');
        expect(emitted[1].message).toContain('CPU pressure (PSI some avg60)');
      });

      it('logs one calibration line per 5 minutes', async () => {
        const lines: string[] = [];
        let now = 1_000_000;
        const deps = baseDeps([], async () => ({
          band: 'ok',
          availableBytes: 20 * GIB,
          thresholds: THRESHOLDS,
          psiCpuSomeAvg10: 12.5,
          psiCpuSomeAvg60: 40,
          loadPerCore: 0.75,
        }), { now: () => now, logCalibration: (line: string) => lines.push(line) });

        await patrolMemoryPressure(deps);
        now += 4 * 60_000;
        await patrolMemoryPressure(deps);
        now += 60_000;
        await patrolMemoryPressure(deps);

        expect(lines).toEqual([
          '[deacon] cpu-pressure sample psi_some_avg10=12.50 psi_some_avg60=40.00 load_per_core=0.75',
          '[deacon] cpu-pressure sample psi_some_avg10=12.50 psi_some_avg60=40.00 load_per_core=0.75',
        ]);
      });

      it('prints n/a for CPU PSI when it is unavailable', async () => {
        const lines: string[] = [];
        await patrolMemoryPressure(baseDeps([], async () => ({
          band: 'ok',
          availableBytes: 20 * GIB,
          thresholds: THRESHOLDS,
          psiCpuSomeAvg10: null,
          psiCpuSomeAvg60: null,
          loadPerCore: 1.2,
        }), { now: () => 0, logCalibration: (line: string) => lines.push(line) }));

        expect(lines).toEqual(['[deacon] cpu-pressure sample psi_some_avg10=n/a psi_some_avg60=n/a load_per_core=1.20']);
      });
    });

    it('reports macOS critical memory pressure by name and in the details block', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => ({
          band: 'hard',
          availableBytes: 10 * GIB,
          thresholds: THRESHOLDS,
          macPressureLevel: 'critical',
          trigger: {
            kind: 'mac-pressure-critical',
            readingBytes: 10 * GIB,
            thresholdBytes: 4 * GIB,
            at: Date.UTC(2026, 0, 1, 14, 22),
          },
        }),
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].message).toContain('macOS reported critical memory pressure');
      expect(emitted[0].details).toContain('macOS memory pressure: critical');
    });

    it('darwin: uses the macOS pressure clause for the holding calm window, not PSI', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => ({
          band: 'soft',
          availableBytes: 7 * GIB,
          thresholds: THRESHOLDS,
          macPressureLevel: 'normal',
        }),
        emit: (entry) => emitted.push(entry),
      }));

      expect(emitted[0].message).toContain('macOS memory pressure stays normal for 10 minutes');
      expect(emitted[0].message).not.toContain('PSI full avg10');
    });
  });

  describe('topMemoryConsumers', () => {
    it('returns top N processes by RSS', async () => {
      const { topMemoryConsumers } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const mockCensus = {
        processAvailable: true,
        panesBySession: new Map([['agent-test', [{ panePid: 100, sessionName: 'agent-test' }]]]),
        processesByPid: new Map([
          [1000, { pid: 1000, ppid: 1, rssBytes: 5 * GIB, command: 'python' }],
          [1001, { pid: 1001, ppid: 1, rssBytes: 3 * GIB, command: 'java' }],
          [1002, { pid: 1002, ppid: 100, rssBytes: 2 * GIB, command: 'node' }],
        ]),
      };
      const top = topMemoryConsumers(mockCensus, 2);
      expect(top).toHaveLength(2);
      expect(top[0].pid).toBe(1000);
      expect(top[1].pid).toBe(1001);
    });

    it('attributes process to session via parent chain', async () => {
      const { topMemoryConsumers } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const mockCensus = {
        processAvailable: true,
        panesBySession: new Map([['agent-test', [{ panePid: 50, sessionName: 'agent-test' }]]]),
        processesByPid: new Map([
          [100, { pid: 100, ppid: 50, rssBytes: 4 * GIB, command: 'work-agent' }],
        ]),
      };
      const top = topMemoryConsumers(mockCensus, 1);
      expect(top[0].sessionName).toBe('agent-test');
    });
  });

  describe('entering shedding (PAN-7055)', () => {
    const critical: MemoryVerdict = {
      band: 'hard',
      availableBytes: 0.7 * GIB,
      thresholds: THRESHOLDS,
      swapFreeBytes: 1 * GIB,
      swapTotalBytes: 8 * GIB,
      trigger: { kind: 'hard', readingBytes: 0.7 * GIB, thresholdBytes: 4 * GIB, at: 0 },
    };
    const logged = () => vi.mocked(logDeaconEvent).mock.calls.map(([line]) => line);

    beforeEach(() => vi.mocked(logDeaconEvent).mockClear());

    it('opens the message with the free memory and that nothing was stopped', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({ assess: async () => critical, emit: (entry) => emitted.push(entry) }));

      expect(emitted[0].message.startsWith(
        'Memory is critical on this host: 0.7 GiB is available now. Overdeck stopped nothing,',
      )).toBe(true);
      expect(emitted[0].desktop).toBe(true);
      expect(emitted[0].details).toContain('memory-pressure.jsonl');
    });

    it('logs that it shed nothing on entry and once a minute while the level lasts', async () => {
      let now = 0;
      const deps = hermeticDeps({ assess: async () => critical, now: () => now });
      for (now = 0; now <= 75_000; now += 15_000) await patrolMemoryPressure(deps);

      const lines = logged();
      expect(lines.filter((line) => line.includes('shedding-level (0.7 GiB available)'))).toHaveLength(1);
      expect(lines.filter((line) => line.includes('shed nothing (0.7 GiB available'))).toHaveLength(2);
    });

    it('starts the log lines and the record before the journal and census answer', async () => {
      const order: string[] = [];
      vi.mocked(logDeaconEvent).mockImplementation((line) => { order.push(line.includes('shedding-level') ? 'log' : 'other'); });
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => critical,
        recordPressure: async (reading) => {
          order.push('record');
          expect(reading).toMatchObject({
            at: '1970-01-01T00:00:00.000Z', availableBytes: 0.7 * GIB, swapFreeBytes: GIB, swapTotalBytes: 8 * GIB, trigger: 'hard',
          });
        },
        readNewKernelJournal: async () => { order.push('journal'); return ''; },
        emit: () => { order.push('emit'); },
      }));
      vi.mocked(logDeaconEvent).mockReset();

      expect(order.filter((step) => step !== 'other')).toEqual(['log', 'record', 'journal', 'emit']);
    });

    it('notifies without the consumers when the census hangs, and keeps patrolling when the record hangs', async () => {
      vi.useFakeTimers();
      try {
        const emitted: any[] = [];
        let finished = false;
        const pass = patrolMemoryPressure(hermeticDeps({
          assess: async () => critical,
          census: () => new Promise(() => {}),
          recordPressure: () => new Promise(() => {}),
          emit: (entry) => emitted.push(entry),
        })).then(() => { finished = true; });

        await vi.advanceTimersByTimeAsync(5_000);
        expect(emitted).toHaveLength(1);
        expect(emitted[0].details).toContain('Top memory consumers: unavailable');
        expect(finished).toBe(false);

        await vi.advanceTimersByTimeAsync(30_000);
        await pass;
        expect(finished).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('starts no process census until the journal read has settled', async () => {
      let answerJournal!: (text: string) => void;
      const census = vi.fn(async () => ({ processAvailable: false }) as any);
      const pass = patrolMemoryPressure(hermeticDeps({
        assess: async () => critical,
        census,
        recordPressure: async (_reading, table) => { await table; },
        readNewKernelJournal: () => new Promise((resolve) => { answerJournal = resolve; }),
      }));
      await eventually(() => expect(answerJournal).toBeDefined());
      await new Promise((resolve) => setImmediate(resolve));
      expect(census).not.toHaveBeenCalled();

      answerJournal('');
      await pass;
      expect(census).toHaveBeenCalledTimes(1);
    });

    it('survives a census that rejects', async () => {
      const emitted: any[] = [];
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => critical,
        census: async () => { throw new Error('ps failed'); },
        emit: (entry) => emitted.push(entry),
      }));
      expect(emitted).toHaveLength(1);
    });
  });

  describe('a reading that gives nothing (PAN-8335)', () => {
    const logged = () => vi.mocked(logDeaconEvent).mock.calls.map(([line]) => line);

    beforeEach(() => vi.mocked(logDeaconEvent).mockClear());

    it('writes one line without a stack for an assessment that throws, then at most one every 5 minutes', async () => {
      let now = 0;
      const deps = hermeticDeps({
        assess: async () => { throw new Error("ENOENT: no such file or directory,\r\nopen 'C:\\proc\\meminfo'"); },
        now: () => now,
      });
      const line = "[deacon] memory-pressure-patrol: available memory could not be read (ENOENT: no such file or directory, open 'C:\\proc\\meminfo'); the memory level is unchanged and automatic resumes wait";

      await expect(patrolMemoryPressure(deps)).resolves.toEqual([]);
      expect(logged()).toEqual([line]);

      now = 5 * 60_000 - 1;
      await patrolMemoryPressure(deps);
      expect(logged()).toEqual([line]);

      now = 5 * 60_000;
      await patrolMemoryPressure(deps);
      expect(logged()).toEqual([line, line]);
    });

    it('says that the system gave no usable reading when available memory is unknown', async () => {
      await patrolMemoryPressure(hermeticDeps({
        assess: async () => ({ band: 'ok', availableBytes: null, thresholds: THRESHOLDS }),
      }));

      const lines = logged().filter((line) => line.includes('memory-pressure-patrol'));
      expect(lines).toEqual([
        '[deacon] memory-pressure-patrol: available memory is unknown (the system gave no usable reading); the memory level is unchanged and automatic resumes wait',
      ]);
    });
  });

  describe('parseOomKills', () => {
    it('parses kernel OOM lines and joins on pid', async () => {
      const { parseOomKills } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const journal = `oom-kill:constraint=CONSTRAINT_NONE,nodemask=(null),cpuset=docker-0647,mems_allowed=0,global_oom,task_memcg=/app.slice/overdeck-tmux-server.service,task=python,pid=2230723,uid=1000
Out of memory: Killed process 2230723 (python) total-vm:349473036kB, anon-rss:41321032kB, file-rss:66872kB, shmem-rss:8744kB, UID:1000 pgtables:85936kB oom_score_adj:200`;
      const kills = parseOomKills(journal);
      expect(kills).toHaveLength(1);
      expect(kills[0].pid).toBe(2230723);
      expect(kills[0].comm).toBe('python');
      expect(kills[0].inOverdeckTree).toBe(true);
      expect(kills[0].rssBytes).toBe((41321032 + 66872 + 8744) * 1024);
    });

    it('handles cgroup outside Overdeck tree', async () => {
      const { parseOomKills } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const journal = `oom-kill:constraint=CONSTRAINT_NONE,task_memcg=/user.slice/user-1000.slice/user@1000.service/app.slice/Chrome.scope,task=Chrome,pid=5956,uid=1000`;
      const kills = parseOomKills(journal);
      expect(kills[0].inOverdeckTree).toBe(false);
    });
  });

  describe('readNewKernelJournal (PAN-5170)', () => {
    it('returns empty without spawning or logging off Linux', async () => {
      const { readNewKernelJournal } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const runJournalctl = vi.fn();
      const warn = vi.fn();

      await expect(readNewKernelJournal({ platform: 'darwin', runJournalctl, warn })).resolves.toBe('');

      expect(runJournalctl).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it('logs one line and disables the canary when journalctl fails on Linux', async () => {
      const { readNewKernelJournal } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const runJournalctl = vi.fn().mockRejectedValue(
        Object.assign(new Error('spawn journalctl ENOENT'), { code: 'ENOENT' }),
      );
      const warn = vi.fn();

      await expect(readNewKernelJournal({ platform: 'linux', runJournalctl, warn })).resolves.toBe('');

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith('[memory-pressure-patrol] OOM canary disabled: journalctl failed (ENOENT)');
    });

    it('keeps the canary disabled after a failure without calling journalctl again', async () => {
      const { readNewKernelJournal } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const runJournalctl = vi.fn().mockRejectedValue(
        Object.assign(new Error('spawn journalctl ENOENT'), { code: 'ENOENT' }),
      );
      const warn = vi.fn();

      await readNewKernelJournal({ platform: 'linux', runJournalctl, warn });
      await expect(readNewKernelJournal({ platform: 'linux', runJournalctl, warn })).resolves.toBe('');

      expect(runJournalctl).toHaveBeenCalledTimes(1);
    });

    it('returns journalctl stdout on Linux with cursor-file args', async () => {
      const { readNewKernelJournal } = await import('../../../../src/lib/cloister/memory-pressure-patrol.js');
      const runJournalctl = vi.fn().mockResolvedValue('line\n');

      await expect(readNewKernelJournal({ platform: 'linux', runJournalctl })).resolves.toBe('line\n');

      expect(runJournalctl).toHaveBeenCalledTimes(1);
      const args = runJournalctl.mock.calls[0][0] as string[];
      expect(args.slice(0, 2)).toEqual(['-k', '--cursor-file']);
    });
  });
});
