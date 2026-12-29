/**
 * PAN-5520: the CPU rule of quality-gate admission. Its settings come from
 * quality-gate-settings.ts.
 */

import { cpus, loadavg } from 'node:os'

import { readCpuPsi, type CpuPsi } from '../system-health/cpu-psi.js'

/** PAN-4311 D10: start new gates only while CPU PSI `some avg10` is below this percentage; PSI counts from 50 % utilization (PAN-5589). */
export const DEFAULT_QUALITY_GATE_PSI_START_AVG10 = 25

export const QUALITY_GATE_CPU_START_THRESHOLD = 0.75
// PAN-4311 D10: with CPU PSI available, start heavy runs only once `some avg10` is below the
// configured start threshold. Load per core counts IO wait, so it is the fallback only without PSI.
export const QUALITY_GATE_LOAD_PER_CORE_START_THRESHOLD = 1
/**
 * PAN-5589: PSI and load are system-wide, so tasks pinned to a few cores (taskset, a cgroup quota)
 * raise them while other cores sit idle. They count as contention only at or above this utilization.
 */
export const QUALITY_GATE_CONTENDED_UTILIZATION_FLOOR = 0.5

export interface QualityGateCpuReading {
  cpuUtilization: number
  loadPerCore: number
  /** CPU PSI `some avg10`, percent; null when unavailable (PAN-4311). */
  psiSomeAvg10: number | null
}

/** Pressured at 75 % utilization, or from 50 % when PSI some avg10 (load per core without PSI) shows contention (PAN-4311 D10, PAN-5589). */
export function isQualityGateCpuPressured(reading: QualityGateCpuReading, psiStartAvg10: number): boolean {
  if (reading.cpuUtilization >= QUALITY_GATE_CPU_START_THRESHOLD) return true
  if (reading.cpuUtilization < QUALITY_GATE_CONTENDED_UTILIZATION_FLOOR) return false
  return reading.psiSomeAvg10 != null
    ? reading.psiSomeAvg10 >= psiStartAvg10
    : reading.loadPerCore >= QUALITY_GATE_LOAD_PER_CORE_START_THRESHOLD
}

export interface QualityGatePressureSample {
  cpuUtilization: number
  loadPerCore: number
  /** CPU PSI `some avg10`, percent; null when unavailable (PAN-4311). */
  psiSomeAvg10: number | null
  pressured: boolean
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function cpuTotals() {
  const records = cpus()
  let idle = 0
  let total = 0
  for (const cpu of records) {
    idle += cpu.times.idle
    total += Object.values(cpu.times).reduce((sum, value) => sum + value, 0)
  }
  return { idle, total, cores: Math.max(1, records.length) }
}

export async function sampleQualityGatePressure(
  sleep: (ms: number) => Promise<void> = delay,
  readPsi: () => Promise<CpuPsi> = readCpuPsi,
  psiStartAvg10: number = DEFAULT_QUALITY_GATE_PSI_START_AVG10,
): Promise<QualityGatePressureSample> {
  const before = cpuTotals()
  await sleep(250)
  const after = cpuTotals()
  const totalDelta = after.total - before.total
  const idleDelta = after.idle - before.idle
  const cpuUtilization = totalDelta > 0 ? (totalDelta - idleDelta) / totalDelta : 0
  const loadPerCore = loadavg()[0] / after.cores
  const psiSomeAvg10 = (await readPsi()).someAvg10
  return {
    cpuUtilization,
    loadPerCore,
    psiSomeAvg10,
    pressured: isQualityGateCpuPressured({ cpuUtilization, loadPerCore, psiSomeAvg10 }, psiStartAvg10),
  }
}
