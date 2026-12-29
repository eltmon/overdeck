/**
 * PAN-7471: the queue's settings read gives what the full config loader gives,
 * without loading the config module graph.
 */
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { readQualityGateSettings, type QualityGateSettings } from '../../../../src/lib/cloister/quality-gate-settings.js'
import { loadGlobalConfigNoMigration } from '../../../../src/lib/config-yaml/load.js'

const GiB = 1024 ** 3
// The full loader fixes this path when it loads, so both readers use the test file's own home.
const configPath = join(process.env.OVERDECK_HOME!, 'config.yaml')

afterEach(async () => {
  await rm(configPath, { force: true })
})

async function fromFullLoader(): Promise<QualityGateSettings> {
  const { resources } = (await loadGlobalConfigNoMigration()).config
  return {
    slots: resources.qualityGateSlots,
    psiStartAvg10: resources.qualityGatePsiStartAvg10,
    cpuBypassMs: resources.qualityGateCpuBypassMinutes * 60_000,
    starvationMs: resources.qualityGateStarvationMinutes * 60_000,
    softReserveBytes: resources.governorSoftReserveGb * GiB,
    hardReserveBytes: resources.governorHardReserveGb * GiB,
  }
}

describe('readQualityGateSettings (PAN-7471)', () => {
  it.each([
    ['valid values', [
      '  quality_gate_slots: 6',
      '  quality_gate_psi_start_avg10: 40',
      '  quality_gate_cpu_bypass_minutes: 3',
      '  quality_gate_starvation_minutes: 20',
      '  governor_soft_reserve_gb: 2',
      '  governor_hard_reserve_gb: 1',
    ]],
    ['out-of-range values', [
      '  quality_gate_slots: 99',
      '  quality_gate_psi_start_avg10: 0',
      '  quality_gate_cpu_bypass_minutes: 45',
      '  quality_gate_starvation_minutes: -1',
      '  governor_soft_reserve_gb: "abc"',
    ]],
    ['inverted reserves', ['  governor_soft_reserve_gb: 2', '  governor_hard_reserve_gb: 3']],
    ['reserves above the host memory', ['  governor_soft_reserve_gb: 1000000']],
  ])('matches the full loader for %s', async (_name, lines) => {
    await writeFile(configPath, ['resources:', ...lines, ''].join('\n'))

    expect(await readQualityGateSettings()).toEqual({ settings: await fromFullLoader() })
  })

  it.each([
    ['an empty file', ''],
    ['a file without resources', 'tts:\n  enabled: false\n'],
  ])('matches the full loader for %s', async (_name, content) => {
    await writeFile(configPath, content)

    expect(await readQualityGateSettings()).toEqual({ settings: await fromFullLoader() })
  })

  it('uses the defaults without an error when the file is missing', async () => {
    const result = await readQualityGateSettings()

    expect(result).toEqual({ settings: await fromFullLoader() })
    expect(result.settings.slots).toBe(2)
  })

  it('reports a malformed file by position, without its content, and gives the defaults', async () => {
    const secret = ['sk', 'test', 'value'].join('-')
    await writeFile(configPath, `api_keys:\n  openai: "${secret}\nresources: {\n`)

    const { settings, error } = await readQualityGateSettings()

    expect(settings.slots).toBe(2)
    expect(error).toMatch(/line \d+/)
    expect(error).not.toContain(secret)
  })

  it('reports a top level that is not a mapping', async () => {
    await writeFile(configPath, '- quality_gate_slots: 6\n')

    const { settings, error } = await readQualityGateSettings()

    expect(settings.slots).toBe(2)
    expect(error).toBe('the top level is not a mapping')
  })
})
