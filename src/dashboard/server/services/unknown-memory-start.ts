/**
 * PAN-7076: what an agent start on macOS goes by when the health sample could not
 * read available memory. A broken reading must not lock someone out of their own
 * Mac, so the start guard reads memory and the kernel's pressure level itself.
 */
import type { DarwinMemoryPressureLevel } from '../../../lib/system-health/darwin.js';
import { readProcMemory, type ProcMemorySnapshot } from './proc-memory.js';
import type { SystemHealthSnapshot } from './system-health-service.js';

export interface UnknownMemoryEvidence {
  /** Set when the new read succeeded; the usual thresholds then apply. */
  availableBytes: number | null;
  /** `kern.memorystatus_vm_pressure_level`; null when that could not be read either. */
  pressureLevel: DarwinMemoryPressureLevel | null;
}

export interface UnknownMemoryDeps {
  platform: NodeJS.Platform;
  readMemory: () => Promise<Pick<ProcMemorySnapshot, 'memAvailable' | 'macPressureLevel'>>;
  /** Reads before giving up; each takes at most 5 s. */
  tries: number;
}

/** Null when the guard needs no evidence: memory was measured, the snapshot is not fresh, or the host is not a Mac. */
export async function readUnknownMemoryEvidence(
  health: Pick<SystemHealthSnapshot, 'admission' | 'freshness'>,
  deps: Partial<UnknownMemoryDeps> = {},
): Promise<UnknownMemoryEvidence | null> {
  const { platform = process.platform, readMemory = readProcMemory, tries = 2 } = deps;
  if (platform !== 'darwin' || health.freshness.status !== 'fresh' || health.admission.availableMemoryBytes !== null) return null;
  for (let attempt = 0; attempt < tries; attempt++) {
    const reading = await readMemory().catch(() => null);
    if (reading && (reading.memAvailable !== null || reading.macPressureLevel !== null)) {
      return { availableBytes: reading.memAvailable, pressureLevel: reading.macPressureLevel };
    }
  }
  return { availableBytes: null, pressureLevel: null };
}
