import { beforeEach, describe, expect, it, vi } from 'vitest';

const assess = vi.hoisted(() => vi.fn());
vi.mock('../memory-governor.js', () => ({ assessMemoryPressure: assess }));

import { memoryAllowsStart } from '../start-memory.js';

const GIB = 1024 ** 3;
const thresholds = { warningBytes: 8 * GIB, criticalBytes: 4 * GIB };

function verdict(band: 'ok' | 'soft' | 'hard', availableGib: number | null, trigger?: string) {
  assess.mockResolvedValue({
    band,
    availableBytes: availableGib === null ? null : availableGib * GIB,
    thresholds,
    trigger: trigger ? { kind: trigger } : null,
  });
}

describe('memoryAllowsStart (PAN-8472)', () => {
  beforeEach(() => { assess.mockReset(); });

  it('allows a start when the band is ok', async () => {
    verdict('ok', 20);
    expect(await memoryAllowsStart()).toEqual({ allows: true, detail: 'band ok, 20480 MiB available' });
  });

  it.each([
    ['soft', 'soft-dip'],
    ['hard', 'hard'],
    ['soft', 'psi-unavailable'],
    ['hard', 'swap-psi'],
  ] as const)('refuses in band %s with the memory trigger %s', async (band, trigger) => {
    verdict(band, 12, trigger);
    expect((await memoryAllowsStart()).allows).toBe(false);
  });

  it('allows when only the CPU holds and memory is at or above the warning threshold', async () => {
    verdict('soft', 8, 'cpu');
    expect((await memoryAllowsStart()).allows).toBe(true);
  });

  it('refuses under a CPU trigger once memory is below the warning threshold', async () => {
    verdict('soft', 7, 'cpu');
    expect((await memoryAllowsStart()).allows).toBe(false);
  });

  it('refuses when available memory is unknown, even in band ok', async () => {
    verdict('ok', null);
    expect(await memoryAllowsStart()).toEqual({ allows: false, detail: 'available memory unknown' });
  });

  it('refuses when the check fails', async () => {
    assess.mockRejectedValue(new Error('no /proc'));
    expect(await memoryAllowsStart()).toEqual({ allows: false, detail: 'the memory check failed: no /proc' });
  });
});
