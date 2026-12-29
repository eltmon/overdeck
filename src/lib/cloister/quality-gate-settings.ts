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
 *
 * A read that fails says so in the check's output, and the check counts the
 * last number that was read, never a guess of its own while one is known.
 */

import { readFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { join } from 'node:path'

import { computeGovernorReserveDefaultsGb, normalizeGovernorReserves } from '../config-yaml/governor-reserves.js'
import { configLoadErrorSummary } from '../config-yaml/load-error-summary.js'
import { DEFAULT_CPU_RESOURCES, mergeCpuResources } from '../config-yaml/merge-cpu.js'
import type { CpuResourcesYamlConfig } from '../config-yaml/schema-cpu.js'
import { getOverdeckHome } from '../paths.js'
import { readJson } from './quality-gate-admission-files.js'

const GiB = 1024 ** 3

/** PAN-5621: when a gate was last admitted; PAN-7471: and the slot count it read, if it read one. */
export const QUALITY_GATE_LAST_ADMITTED_FILE = 'last-admitted.json'

const configPath = (): string => join(getOverdeckHome(), 'config.yaml')

/** The last good read of this process, by config path. */
const lastGood = new Map<string, QualityGateSettings>()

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
  const path = configPath()
  const good = (settings: QualityGateSettings): { settings: QualityGateSettings } => {
    lastGood.set(path, settings)
    return { settings }
  }
  try {
    let text: string
    try {
      text = await readFile(path, 'utf8')
    } catch (error) {
      // A missing file is not a failure: it gives the defaults.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return good(settingsFrom({}))
      throw error
    }
    // Imported here: a worktree in the middle of `bun install` may lack it.
    const { default: yaml } = await import('js-yaml')
    const parsed = yaml.load(text) ?? {}
    if (!isMapping(parsed)) return { settings: settingsFrom({}), error: 'the top level is not a mapping' }
    return good(settingsFrom(isMapping(parsed.resources) ? parsed.resources : {}))
  } catch (error) {
    // Never `.message` (it quotes lines of a file with API keys, PAN-5720) or `.stack`.
    return { settings: settingsFrom({}), error: configLoadErrorSummary(error) }
  }
}

/** A slot count another process wrote, or undefined when it is not one. */
const slotCount = (value: unknown): number | undefined =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 16 ? value as number : undefined

/** The slot count of the last admission that read the file. */
async function storedSlots(root: string): Promise<number | undefined> {
  return slotCount((await readJson<{ slots?: unknown }>(join(root, QUALITY_GATE_LAST_ADMITTED_FILE)).catch(() => null))?.slots)
}

/** The slot count for a reader without a poll (the dashboard): the file, or else the last number read. */
export async function readQualityGateSlots(root: string): Promise<number> {
  const { settings, error } = await readQualityGateSettings()
  if (error === undefined) return settings.slots
  return lastGood.get(configPath())?.slots ?? await storedSlots(root) ?? settings.slots
}

/** The values a caller of admission may fix itself. */
export type GateSettingsOverrides = Partial<Omit<QualityGateSettings, 'starvationMs'>>

/** The settings of one acquisition. */
export interface GateSettings {
  /** The values in use; set by the last `refresh`. */
  readonly current: QualityGateSettings
  /** Every slot count the check used, in order, without repeats in a row. */
  readonly slotsUsed: number[]
  /** The last read failed: the check then reads again on every poll. */
  readonly failed: boolean
  /** Where `current.slots` comes from: the file now, the last number read, or the default. */
  readonly source: 'read' | 'last' | 'default'
  /**
   * Read the file. `boardSlots` is asked only after a failed read: the count of a
   * fresh queue board that another judge read from the file.
   */
  refresh(boardSlots: () => number | undefined | Promise<number | undefined>): Promise<void>
}

/** An override wins over the file; when the caller fixes every value, the file is not read at all. */
export function createGateSettings(
  overrides: GateSettingsOverrides,
  { root, warn = (message: string) => void process.stderr.write(`${message}\n`) }: { root: string; warn?: (message: string) => void },
): GateSettings {
  const fixed = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value != null)) as GateSettingsOverrides
  const complete = Object.keys(fixed).length === 5
  const slotsUsed: number[] = []
  const reported = new Set<string>()
  let current = { ...settingsFrom({}), ...fixed }
  let failed = false
  let source: GateSettings['source'] = 'read'

  /**
   * After a failed read: the count of a good board, else the last good read of
   * this process, else the count of the last admission, else the default. A board
   * count is kept, so it still holds once this check is the judge itself.
   */
  const fallBack = async (defaults: QualityGateSettings, boardSlots: number | undefined): Promise<QualityGateSettings> => {
    const path = configPath()
    if (boardSlots != null) lastGood.set(path, { ...(lastGood.get(path) ?? defaults), slots: boardSlots })
    const good = lastGood.get(path)
    const slots = good?.slots ?? await storedSlots(root)
    source = slots != null ? 'last' : 'default'
    return { ...(good ?? defaults), slots: slots ?? defaults.slots }
  }

  return {
    get current() {
      return current
    },
    get failed() {
      return failed
    },
    get source() {
      return source
    },
    slotsUsed,
    async refresh(boardSlots) {
      if (!complete) {
        const { settings, error } = await readQualityGateSettings()
        failed = error !== undefined
        if (failed) {
          current = { ...(await fallBack(settings, slotCount(await boardSlots()))), ...fixed }
        } else {
          source = 'read'
          current = { ...settings, ...fixed }
        }
        if (error !== undefined && !reported.has(error)) {
          reported.add(error)
          const counted = source === 'default' ? 'the default' : 'the last number read'
          warn(`[gate-admission] cannot read the queue settings in ${configPath()} (${error}): `
            + `counting ${current.slots} slots, ${counted}; will try again`)
        }
      }
      if (slotsUsed.at(-1) !== current.slots) slotsUsed.push(current.slots)
    },
  }
}
