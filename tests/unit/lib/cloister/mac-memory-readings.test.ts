/**
 * PAN-7076: what Overdeck does with memory readings recorded on real Macs, under
 * the default reserves for each Mac's RAM.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/dashboard/server/services/system-health-service.js', () => ({ readProcMemory: vi.fn() }));
vi.mock('../../../../src/dashboard/server/routes/resources/shared.js', () => ({ getDockerStatsCollector: vi.fn() }));
vi.mock('../../../../src/dashboard/server/routes/resources/stacks.js', () => ({ getResourceStacks: vi.fn() }));

import { nextGovernorMode } from '../../../../src/lib/cloister/memory-governor.js';
import { computeGovernorReserveDefaultsGb } from '../../../../src/lib/config-yaml/governor-reserves.js';
import { computeDarwinAvailableMemoryBytes } from '../../../../src/lib/system-health/darwin.js';
import {
  MAC_16_COMFORTABLE,
  MAC_16_NEARLY_FULL,
  MAC_16_ROOMY,
  MAC_32_CRITICAL,
  MAC_32_FILE_CACHE,
  MAC_32_INTEL,
  MAC_32_WARN,
  MAC_48_COMFORTABLE,
  MAC_48_SWAPPING,
  MAC_48_WORKING,
  vmStatOutput,
  type MacMemoryReading,
} from '../../../../src/lib/system-health/__tests__/fixtures/mac-memory-readings.js';

const GIB = 1024 ** 3;

function modeFor(reading: MacMemoryReading) {
  const reserves = computeGovernorReserveDefaultsGb(reading.totalGb);
  const available = computeDarwinAvailableMemoryBytes(vmStatOutput(reading), reading.totalGb * GIB)!;
  return nextGovernorMode(
    available,
    { softBytes: reserves.soft * GIB, hardBytes: reserves.hard * GIB, recoveryBytes: reserves.recovery * GIB },
    'admitting',
  );
}

describe('memory governor on recorded Mac readings (PAN-7076)', () => {
  it.each([MAC_48_COMFORTABLE, MAC_48_WORKING, MAC_32_FILE_CACHE, MAC_32_INTEL, MAC_16_ROOMY, MAC_16_COMFORTABLE])(
    'admits: $name', (reading) => expect(modeFor(reading)).toBe('admitting'),
  );

  it('holds on a 48 GB Mac that has 8 GB in swap, where memory_pressure still said 55 % free', () => {
    expect(modeFor(MAC_48_SWAPPING)).toBe('holding');
  });

  it.each([MAC_32_WARN, MAC_16_NEARLY_FULL])('sheds: $name', (reading) => expect(modeFor(reading)).toBe('shedding'));

  it('is at the hard reserve by the time macOS itself says critical', () => {
    const available = computeDarwinAvailableMemoryBytes(vmStatOutput(MAC_32_CRITICAL), 32 * GIB)! / GIB;
    expect(available).toBeCloseTo(computeGovernorReserveDefaultsGb(32).hard, 1);
  });
});
