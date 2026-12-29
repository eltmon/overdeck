/**
 * PAN-7471: the settings of the quality-gate queue, read from the global
 * `config.yaml` only (D5), so every workspace sharing the machine-wide
 * admission root applies the same rule.
 *
 * Never import `config-yaml/load.js`, `defaults.ts`, `merge.ts`, `effect` or
 * `@overdeck/*` here. That module graph cannot load where gates queue: under
 * Vitest's `globalSetup` with `fsModuleCache`, loading `effect` throws, and a
 * `tsx` check in a worktree with an old contracts build cannot import it. Both
 * turned into the default of 2 slots, which the judge applied to everybody.
 */

import { readFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { join } from 'node:path'

import { computeGovernorReserveDefaultsGb, normalizeGovernorReserves } from '../config-yaml/governor-reserves.js'
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js'
import { DEFAULT_CPU_RESOURCES, mergeCpuResources } from '../config-yaml/merge-cpu.js'
import type { CpuResourcesYamlConfig } from '../config-yaml/schema-cpu.js'
import { getOverdeckHome } from '../paths.js'

const GiB = 1024 ** 3

export interface QualityGateSettings {
  /** `resources.quality_gate_slots`. */
  slots: number
  /** `resources.quality_gate_psi_start_avg10`. */
  psiStartAvg10: number
  /** `resources.quality_gate_cpu_bypass_minutes`, in milliseconds. */
  cpuBypassMs: number
  /** `resources.quality_gate_starvation_minutes`, in milliseconds. */
  starvationMs: number
  /** `resources.governor_soft_reserve_gb`, in bytes. */
  softReserveBytes: number
  /** `resources.governor_hard_reserve_gb`, in bytes: the floor for a head admitted alone. */
  hardReserveBytes: number
}

type ResourcesYaml = CpuResourcesYamlConfig & {
  governor_soft_reserve_gb?: unknown
  governor_hard_reserve_gb?: unknown
  governor_watch_reserve_gb?: unknown
  governor_recovery_reserve_gb?: unknown
}

function reserveBytes(gb: number, fallbackGb: number): number {
  return Number.isFinite(gb) && gb >= 0 ? gb * GiB : fallbackGb * GiB
}

/** The same rules as the full loader (`config-yaml/merge.ts`), for the queue's keys. */
function settingsFrom(resources: ResourcesYaml): QualityGateSettings {
  const cpu = { ...DEFAULT_CPU_RESOURCES }
  mergeCpuResources(resources, cpu, DEFAULT_CPU_RESOURCES)
  const totalGb = totalmem() / GiB
  const defaults = computeGovernorReserveDefaultsGb(totalGb)
  const gb = (value: unknown, fallback: number): number => typeof value === 'number' ? value : fallback
  const reserves = normalizeGovernorReserves(
    {
      hard: gb(resources.governor_hard_reserve_gb, defaults.hard),
      soft: gb(resources.governor_soft_reserve_gb, defaults.soft),
      watch: gb(resources.governor_watch_reserve_gb, defaults.watch),
      recovery: gb(resources.governor_recovery_reserve_gb, defaults.recovery),
    },
    totalGb,
    () => undefined, // The full loader warns; this read runs every second.
  )
  return {
    slots: cpu.qualityGateSlots,
    psiStartAvg10: cpu.qualityGatePsiStartAvg10,
    cpuBypassMs: cpu.qualityGateCpuBypassMinutes * 60_000,
    starvationMs: cpu.qualityGateStarvationMinutes * 60_000,
    softReserveBytes: reserveBytes(reserves.soft, defaults.soft),
    hardReserveBytes: reserveBytes(reserves.hard, defaults.hard),
  }
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

/** Never throws. `error` is set when config.yaml exists but could not be read or parsed. */
export async function readQualityGateSettings(): Promise<{ settings: QualityGateSettings; error?: string }> {
  try {
    let text: string
    try {
      text = await readFile(join(getOverdeckHome(), 'config.yaml'), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { settings: settingsFrom({}) }
      throw error
    }
    // Imported here: a worktree in the middle of `bun install` may lack it.
    const { default: yaml } = await import('js-yaml')
    const parsed = yaml.load(text) ?? {}
    if (!isMapping(parsed)) return { settings: settingsFrom({}), error: 'the top level is not a mapping' }
    return { settings: settingsFrom(isMapping(parsed.resources) ? parsed.resources : {}) }
  } catch (error) {
    // Never `.message` (it quotes lines of a file with API keys, PAN-5720) or `.stack`.
    return { settings: settingsFrom({}), error: configLoadErrorSummary(error) }
  }
}

/** The values a caller of admission may fix itself. */
export type GateSettingsOverrides = Partial<Omit<QualityGateSettings, 'starvationMs'>>

/** The settings of one acquisition. */
export interface GateSettings {
  /** The values in use; set by the last `refresh`. */
  readonly current: QualityGateSettings
  /** Every slot count the check used, in order, without repeats in a row. */
  readonly slotsUsed: number[]
  refresh(): Promise<void>
}

/** An override wins over the file; when the caller fixes every value, the file is not read at all. */
export function createGateSettings(overrides: GateSettingsOverrides): GateSettings {
  const fixed = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value != null)) as GateSettingsOverrides
  const complete = Object.keys(fixed).length === 5
  const slotsUsed: number[] = []
  let current = { ...settingsFrom({}), ...fixed }
  return {
    get current() {
      return current
    },
    slotsUsed,
    async refresh() {
      if (!complete) current = { ...(await readQualityGateSettings()).settings, ...fixed }
      if (slotsUsed.at(-1) !== current.slots) slotsUsed.push(current.slots)
    },
  }
}
