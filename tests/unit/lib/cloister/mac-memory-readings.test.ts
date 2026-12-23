/**
 * PAN-7076: what Overdeck does with memory readings recorded on real Macs, under
 * the default reserves for each Mac's RAM.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/dashboard/server/services/system-health-service.js', () => ({ readProcMemory: vi.fn() }));
vi.mock('../../../../src/dashboard/server/routes/resources/shared.js', () => ({ getDockerStatsCollector: vi.fn() }));
vi.mock('../../../../src/dashboard/server/routes/resources/stacks.js', () => ({ getResourceStacks: vi.fn() }));

import { nextGovernorMode } from '../../../../src/lib/cloister/memory-governor.js';
import {
  DEFAULT_GATE_FOOTPRINT_BYTES,
  evaluateMemoryHeadroom,
  fitsAloneAboveHardReserve,
} from '../../../../src/lib/cloister/quality-gate-memory.js';
import { computeGovernorReserveDefaultsGb } from '../../../../src/lib/config-yaml/governor-reserves.js';
import { computeDarwinAvailableMemoryBytes } from '../../../../src/lib/system-health/darwin.js';
import {
  MAC_16_BUSY,
  MAC_16_COMFORTABLE,
  MAC_16_NEARLY_FULL,
  MAC_16_ONE_BIG_APP,
  MAC_16_ROOMY,
  MAC_16_WORKING,
  MAC_32_FILE_CACHE,
  MAC_32_INTEL,
  MAC_32_WARN,
  MAC_48_COMFORTABLE,
  MAC_48_COMPRESSING,
  MAC_48_SWAPPING,
  MAC_48_WORKING,
  vmStatOutput,
  type MacMemoryReading,
} from '../../../../src/lib/system-health/__tests__/fixtures/mac-memory-readings.js';

const GIB = 1024 ** 3;

function outcome(reading: MacMemoryReading) {
  const reserves = computeGovernorReserveDefaultsGb(reading.totalGb, 'darwin');
  const memTotalBytes = reading.totalGb * GIB;
  const memAvailableBytes = computeDarwinAvailableMemoryBytes(vmStatOutput(reading), memTotalBytes)!;
  const mode = nextGovernorMode(
    memAvailableBytes,
    { softBytes: reserves.soft * GIB, hardBytes: reserves.hard * GIB, recoveryBytes: reserves.recovery * GIB },
    'admitting',
  );
  const gate = { memAvailableBytes, memTotalBytes, estimateBytes: DEFAULT_GATE_FOOTPRINT_BYTES };
  const startsNow = evaluateMemoryHeadroom({ ...gate, softReserveBytes: reserves.soft * GIB, reservationsBytes: 0 }).ok;
  const fitsAlone = fitsAloneAboveHardReserve({ ...gate, hardReserveBytes: reserves.hard * GIB }).ok;
  return { mode, gate: startsNow ? 'starts' : fitsAlone ? 'alone' : 'waits' };
}

describe('recorded Mac readings under the default reserves (PAN-7076)', () => {
  it.each([MAC_48_COMFORTABLE, MAC_32_FILE_CACHE, MAC_32_INTEL, MAC_16_ROOMY, MAC_16_COMFORTABLE])(
    'admits and starts a quality gate: $name',
    (reading) => expect(outcome(reading)).toEqual({ mode: 'admitting', gate: 'starts' }),
  );

  it.each([MAC_48_WORKING, MAC_16_WORKING])(
    'admits and can run a quality gate alone: $name',
    (reading) => expect(outcome(reading)).toEqual({ mode: 'admitting', gate: 'alone' }),
  );

  it.each([MAC_16_ONE_BIG_APP, MAC_16_BUSY])(
    'admits, but a 2.5 GiB gate does not fit in what is left: $name',
    (reading) => expect(outcome(reading)).toEqual({ mode: 'admitting', gate: 'waits' }),
  );

  it.each([MAC_48_COMPRESSING, MAC_48_SWAPPING, MAC_32_WARN, MAC_16_NEARLY_FULL])(
    'holds: $name',
    (reading) => expect(outcome(reading).mode).toBe('holding'),
  );
});
