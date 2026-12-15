/**
 * PAN-6599: a busy machine never refuses a lane. A saturated CPU adds one
 * warning to the launch result, read on the machine that runs the lane.
 */
import { assessCpuPressure } from '../cloister/cpu-pressure.js';

/** The CPU warning for a launch on this machine; empty when calm or when the reading fails. */
export async function laneCpuWarnings(): Promise<string[]> {
  const cpu = await assessCpuPressure().catch(() => null);
  if (!cpu?.saturated) return [];
  return [`CPU is saturated (${cpu.signal} ${cpu.reading} ≥ ${cpu.threshold}) on the machine this lane runs on; the lane may run slowly.`];
}
