import { describe, expect, it, vi } from 'vitest';

import { readUnknownMemoryEvidence, type UnknownMemoryDeps } from '../unknown-memory-start.js';

type Health = Parameters<typeof readUnknownMemoryEvidence>[0];
type Reading = Awaited<ReturnType<UnknownMemoryDeps['readMemory']>>;

const health = (availableMemoryBytes: number | null, status = 'fresh') =>
  ({ admission: { admittedWorkAgentCount: 1, availableMemoryBytes }, freshness: { status } }) as Health;
const NOTHING: Reading = { memAvailable: null, macPressureLevel: null };

function reader(...readings: Array<Reading | Error>) {
  const readMemory = vi.fn(async () => {
    const next = readings.shift();
    if (!next || next instanceof Error) throw next ?? new Error('no reading left');
    return next;
  });
  return { platform: 'darwin' as const, readMemory };
}

describe('readUnknownMemoryEvidence (PAN-7076)', () => {
  it.each(['normal', 'warn', 'critical'] as const)('takes a %s pressure level from the first read', async (macPressureLevel) => {
    const deps = reader({ memAvailable: null, macPressureLevel });
    expect(await readUnknownMemoryEvidence(health(null), deps)).toEqual({ availableBytes: null, pressureLevel: macPressureLevel });
    expect(deps.readMemory).toHaveBeenCalledTimes(1);
  });

  it('tries once more when the level is unknown too, and uses what the second read says', async () => {
    const deps = reader(NOTHING, { memAvailable: null, macPressureLevel: 'critical' });
    expect(await readUnknownMemoryEvidence(health(null), deps)).toEqual({ availableBytes: null, pressureLevel: 'critical' });
  });

  it('gives up after the second try', async () => {
    const deps = reader(new Error('vm_stat hung'), NOTHING);
    expect(await readUnknownMemoryEvidence(health(null), deps)).toEqual({ availableBytes: null, pressureLevel: null });
    expect(deps.readMemory).toHaveBeenCalledTimes(2);
  });

  it('returns available memory when it can be read again', async () => {
    const deps = reader({ memAvailable: 5_000_000_000, macPressureLevel: null });
    expect(await readUnknownMemoryEvidence(health(null), deps)).toEqual({ availableBytes: 5_000_000_000, pressureLevel: null });
  });

  it('reads nothing when memory was measured, the snapshot is stale, or the host is Linux', async () => {
    const deps = reader();
    expect(await readUnknownMemoryEvidence(health(8e9), deps)).toBeNull();
    expect(await readUnknownMemoryEvidence(health(null, 'stale'), deps)).toBeNull();
    expect(await readUnknownMemoryEvidence(health(null), { ...deps, platform: 'linux' })).toBeNull();
    expect(deps.readMemory).not.toHaveBeenCalled();
  });
});
