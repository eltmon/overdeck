import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { computeGovernorReserveDefaultsGb } from '../../../../src/lib/config-yaml/governor-reserves.js'
import {
  clearQueueMemoryBlock,
  DEFAULT_GATE_FOOTPRINT_BYTES,
  evaluateMemoryHeadroom,
  fitsAloneAboveHardReserve,
  fitsAloneOnceDrained,
  footprintStoreDir,
  markQueueMemoryBlocked,
  ownerDrainableBytes,
  ownerReservationBytes,
  QUEUE_MEMORY_MARKER_FILE,
  readGateFootprintEstimate,
  readGateIsShort,
  readQueueMemoryBlockedSince,
  recordGateFootprintPeak,
  resolveGateReserveBytes,
  resolveSoftReserveBytes,
  sumOwnerMemory,
} from '../../../../src/lib/cloister/quality-gate-memory.js'

const GiB = 1024 ** 3

describe('gate footprint store (PAN-5248)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-5248-footprint-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('returns the 2.5 GiB default for a key with no file', async () => {
    expect(DEFAULT_GATE_FOOTPRINT_BYTES).toBe(2.5 * GiB)
    await expect(readGateFootprintEstimate('tsc:tsconfig.json', root)).resolves.toBe(DEFAULT_GATE_FOOTPRINT_BYTES)
  })

  it('returns the max of the recorded peaks', async () => {
    await recordGateFootprintPeak('tsc:a.json', 1 * GiB, root)
    await recordGateFootprintPeak('tsc:a.json', 3 * GiB, root)
    await recordGateFootprintPeak('tsc:a.json', 2 * GiB, root)
    await expect(readGateFootprintEstimate('tsc:a.json', root)).resolves.toBe(3 * GiB)
    await expect(readGateFootprintEstimate('tsc:b.json', root)).resolves.toBe(DEFAULT_GATE_FOOTPRINT_BYTES)
  })

  it('keeps only the newest 5 peaks when a 6th is recorded', async () => {
    let at = 0
    for (const gib of [9, 1, 2, 3, 4, 5]) {
      await recordGateFootprintPeak('vitest:.', gib * GiB, root, () => ++at)
    }
    const files = readdirSync(footprintStoreDir(root))
    expect(files).toHaveLength(1)
    const stored = JSON.parse(readFileSync(join(footprintStoreDir(root), files[0]!), 'utf8'))
    expect(stored.key).toBe('vitest:.')
    expect(stored.peaks.map((peak: { bytes: number }) => peak.bytes / GiB)).toEqual([1, 2, 3, 4, 5])
    expect(stored.peaks.map((peak: { at: number }) => peak.at)).toEqual([2, 3, 4, 5, 6])
    await expect(readGateFootprintEstimate('vitest:.', root)).resolves.toBe(5 * GiB)
  })

  const typecheckKeys = ['tsc:tsconfig.json', 'chain:typecheck', 'gate:typecheck:npm run typecheck']
  const DAY_MS = 24 * 60 * 60 * 1000
  const recordColdThenSixWarm = async (key: string, warmAt: number): Promise<void> => {
    await recordGateFootprintPeak(key, 3.4 * GiB, root, () => 0)
    for (let run = 0; run < 6; run++) await recordGateFootprintPeak(key, 2 * GiB, root, () => warmAt + run)
  }

  it.each(typecheckKeys)('keeps the largest typecheck peak through later smaller runs: %s (PAN-6116)', async (key) => {
    await recordColdThenSixWarm(key, DAY_MS)
    await expect(readGateFootprintEstimate(key, root)).resolves.toBe(3.4 * GiB)
    const [file] = readdirSync(footprintStoreDir(root))
    expect(JSON.parse(readFileSync(join(footprintStoreDir(root), file!), 'utf8')).peaks).toHaveLength(5)
  })

  it.each(typecheckKeys)('drops the largest typecheck peak after 7 days: %s (PAN-6116)', async (key) => {
    await recordColdThenSixWarm(key, 8 * DAY_MS)
    await expect(readGateFootprintEstimate(key, root)).resolves.toBe(2 * GiB)
  })

  it('reads a torn file as the default', async () => {
    await recordGateFootprintPeak('tsc:a.json', 1 * GiB, root)
    const [file] = readdirSync(footprintStoreDir(root))
    writeFileSync(join(footprintStoreDir(root), file!), '{"key":"tsc:a.json","peaks":[{"by')
    await expect(readGateFootprintEstimate('tsc:a.json', root)).resolves.toBe(DEFAULT_GATE_FOOTPRINT_BYTES)
  })

  it('stores the run time beside the peak, and older checkouts keep it (PAN-7382)', async () => {
    await recordGateFootprintPeak('tsc:a.json', 1 * GiB, root, () => 5, 7_000)
    await recordGateFootprintPeak('tsc:a.json', 2 * GiB, root, () => 6)
    const [file] = readdirSync(footprintStoreDir(root))
    expect(JSON.parse(readFileSync(join(footprintStoreDir(root), file!), 'utf8')).peaks).toEqual([
      { bytes: 1 * GiB, at: 5, ranMs: 7_000 },
      { bytes: 2 * GiB, at: 6 },
    ])
  })

  it.each<[string, Array<number | undefined>, boolean]>([
    ['three runs under 30 s', [7_000, 8_000, 29_999], true],
    ['two runs', [7_000, 8_000], false],
    ['one of the last five took 30 s', [7_000, 30_000, 7_000, 7_000, 7_000], false],
    ['the long run is six runs ago', [90_000, 7_000, 7_000, 7_000, 7_000, 7_000], true],
    ['three known runs among entries without a time', [7_000, undefined, 7_000, undefined, 7_000], true],
    ['two known runs among entries without a time', [undefined, 7_000, undefined, 7_000, undefined], false],
    ['no run', [], false],
  ])('readGateIsShort: %s (PAN-7382)', async (_name, runs, expected) => {
    for (const ranMs of runs) await recordGateFootprintPeak('vitest:.:named', GiB, root, () => 1, ranMs)
    await expect(readGateIsShort('vitest:.:named', root)).resolves.toBe(expected)
  })

  it('ignores non-finite and non-positive peaks', async () => {
    mkdirSync(footprintStoreDir(root), { recursive: true })
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await recordGateFootprintPeak('tsc:a.json', bad, root)
    }
    expect(readdirSync(footprintStoreDir(root))).toEqual([])
  })
})

describe('evaluateMemoryHeadroom (PAN-5248)', () => {
  const base = {
    memTotalBytes: 64 * GiB,
    softReserveBytes: 12 * GiB,
    estimateBytes: 2 * GiB,
    reservationsBytes: 3 * GiB,
  }

  it('is ok exactly when headroom equals the soft reserve', () => {
    const verdict = evaluateMemoryHeadroom({ ...base, memAvailableBytes: 17 * GiB })
    expect(verdict).toEqual({ ok: true, footprintBytes: 2 * GiB, headroomBytes: 12 * GiB })
  })

  it('is not ok one byte below the soft reserve', () => {
    const verdict = evaluateMemoryHeadroom({ ...base, memAvailableBytes: 17 * GiB - 1 })
    expect(verdict.ok).toBe(false)
    expect(verdict.headroomBytes).toBe(12 * GiB - 1)
  })

  it('clamps the footprint on a host smaller than the estimate', () => {
    const verdict = evaluateMemoryHeadroom({
      memAvailableBytes: 14 * GiB,
      memTotalBytes: 14 * GiB,
      softReserveBytes: 12 * GiB,
      estimateBytes: 2.5 * GiB,
      reservationsBytes: 0,
    })
    expect(verdict).toEqual({ ok: true, footprintBytes: 2 * GiB, headroomBytes: 12 * GiB })
  })

  it('clamps the footprint to 0 when the soft reserve exceeds total memory', () => {
    const verdict = evaluateMemoryHeadroom({ ...base, memTotalBytes: 8 * GiB, memAvailableBytes: 20 * GiB })
    expect(verdict.footprintBytes).toBe(0)
  })
})

describe('fitsAloneAboveHardReserve (PAN-5621)', () => {
  const base = {
    memTotalBytes: 62 * GiB,
    hardReserveBytes: 8 * GiB,
    estimateBytes: 2_864_852_992,
  }

  it('is not ok when the hard reserve would be breached', () => {
    expect(fitsAloneAboveHardReserve({ ...base, memAvailableBytes: 10.4e9 })).toEqual({ ok: false, footprintBytes: base.estimateBytes })
  })

  it('is ok once MemAvailable leaves the hard reserve free', () => {
    expect(fitsAloneAboveHardReserve({ ...base, memAvailableBytes: 11.5e9 })).toEqual({ ok: true, footprintBytes: base.estimateBytes })
  })

  it('clamps an estimate larger than memTotal minus the hard reserve', () => {
    const verdict = fitsAloneAboveHardReserve({
      memAvailableBytes: 60 * GiB, memTotalBytes: 10 * GiB, hardReserveBytes: 8 * GiB, estimateBytes: 50 * GiB,
    })
    expect(verdict.footprintBytes).toBe(2 * GiB)
  })
})

describe('ownerReservationBytes (PAN-5248)', () => {
  const owner = { footprintBytes: 2.5 * GiB, rssBaselineBytes: 1 * GiB }

  it('subtracts growth above the baseline', () => {
    expect(ownerReservationBytes(owner, 1.1 * GiB)).toBeCloseTo(2.4 * GiB, 0)
  })

  it('floors at 0 once growth exceeds the footprint', () => {
    expect(ownerReservationBytes(owner, 5 * GiB)).toBe(0)
  })

  it('treats a tree below its baseline as no growth', () => {
    expect(ownerReservationBytes(owner, 0.5 * GiB)).toBe(2.5 * GiB)
  })

  it('reserves the whole footprint without a baseline, a tree read, or with fullReservation', () => {
    expect(ownerReservationBytes({ footprintBytes: 2.5 * GiB }, 1.1 * GiB)).toBe(2.5 * GiB)
    expect(ownerReservationBytes(owner, null)).toBe(2.5 * GiB)
    expect(ownerReservationBytes({ ...owner, fullReservation: true }, 1.1 * GiB)).toBe(2.5 * GiB)
  })

  it('reserves 0 for an old-version owner without a footprint', () => {
    expect(ownerReservationBytes({}, null)).toBe(0)
  })
})

describe('ownerDrainableBytes (PAN-6448)', () => {
  it('counts a plain owner\'s tree RSS', () => {
    expect(ownerDrainableBytes({ pid: 1, footprintBytes: 4 * GiB, rssBaselineBytes: 1 * GiB }, 2 * GiB)).toBe(2 * GiB)
  })

  it('counts 0 for a fullReservation owner, even with a footprint and a tree read', () => {
    expect(ownerDrainableBytes({ pid: 1, footprintBytes: 3 * GiB, fullReservation: true }, 2 * GiB)).toBe(0)
  })

  it('counts 0 when the tree cannot be read, whatever the footprint', () => {
    expect(ownerDrainableBytes({ pid: 1, footprintBytes: 3 * GiB }, null)).toBe(0)
    expect(ownerDrainableBytes({ pid: 1 }, null)).toBe(0)
  })
})

describe('sumOwnerMemory (PAN-6448)', () => {
  it('reserves unallocated footprint and drains observed tree RSS', async () => {
    const read = vi.fn(async () => 2 * GiB)
    await expect(sumOwnerMemory([{ pid: 7, footprintBytes: 4 * GiB, rssBaselineBytes: 1 * GiB }], read))
      .resolves.toEqual({ reservationsBytes: 3 * GiB, drainableBytes: 2 * GiB })
    expect(read).toHaveBeenCalledWith(7)
  })

  it('reserves a fullReservation owner\'s whole footprint, drains 0, and never reads its tree', async () => {
    const read = vi.fn(async () => 2 * GiB)
    await expect(sumOwnerMemory([{ pid: 8, footprintBytes: 3 * GiB, fullReservation: true }], read))
      .resolves.toEqual({ reservationsBytes: 3 * GiB, drainableBytes: 0 })
    expect(read).not.toHaveBeenCalled()
  })

  it('reserves the whole footprint and drains 0 when the tree read rejects', async () => {
    const read = vi.fn(async (): Promise<number | null> => { throw new Error('gone') })
    await expect(sumOwnerMemory([{ pid: 9, footprintBytes: 3 * GiB, rssBaselineBytes: 1 * GiB }], read))
      .resolves.toEqual({ reservationsBytes: 3 * GiB, drainableBytes: 0 })
  })

  it('reserves 0 for an owner without a footprint and drains its tree RSS', async () => {
    const read = vi.fn(async () => 1.5 * GiB)
    await expect(sumOwnerMemory([{ pid: 10 }], read)).resolves.toEqual({ reservationsBytes: 0, drainableBytes: 1.5 * GiB })
  })
})

describe('fitsAloneOnceDrained (PAN-6448)', () => {
  const base = { memAvailableBytes: 12.5 * GiB, memTotalBytes: 64 * GiB, hardReserveBytes: 4 * GiB, estimateBytes: 9 * GiB }

  it('does not fit when the held slots would give back too little', () => {
    expect(fitsAloneOnceDrained({ ...base, drainableBytes: 0.1 * GiB })).toBe(false)
  })

  it('fits once the held slots give back enough', () => {
    expect(fitsAloneOnceDrained({ ...base, drainableBytes: 2 * GiB })).toBe(true)
  })
})

describe('resolveSoftReserveBytes (PAN-5248)', () => {
  let configHome: string

  beforeEach(() => {
    configHome = mkdtempSync(join(tmpdir(), 'quality-gate-memory-config-'))
    vi.stubEnv('OVERDECK_HOME', configHome)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    rmSync(configHome, { recursive: true, force: true })
  })

  const writeConfig = (text: string): void => writeFileSync(join(configHome, 'config.yaml'), text)

  it('reads governorSoftReserveGb from the global config', async () => {
    writeConfig('resources:\n  governor_soft_reserve_gb: 12\n')
    await expect(resolveSoftReserveBytes()).resolves.toBe(12 * GiB)
  })

  it('falls back to the RAM-share soft default when config.yaml cannot be parsed', async () => {
    writeConfig('resources: {\n')
    const expected = computeGovernorReserveDefaultsGb(totalmem() / GiB).soft * GiB
    await expect(resolveSoftReserveBytes()).resolves.toBe(expected)
  })

  it('resolves the soft and hard reserves (PAN-5285)', async () => {
    writeConfig('resources:\n  governor_soft_reserve_gb: 12\n  governor_hard_reserve_gb: 5\n')
    await expect(resolveGateReserveBytes()).resolves.toEqual({ softBytes: 12 * GiB, hardBytes: 5 * GiB })

    writeConfig('resources: {\n')
    const defaults = computeGovernorReserveDefaultsGb(totalmem() / GiB)
    await expect(resolveGateReserveBytes()).resolves.toEqual({ softBytes: defaults.soft * GiB, hardBytes: defaults.hard * GiB })
  })
})

describe('queue memory marker (PAN-7146)', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pan-7146-marker-'))
  })
  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('keeps the first start until it is cleared, and tolerates a missing marker or root', async () => {
    await markQueueMemoryBlocked(root, 5)
    await markQueueMemoryBlocked(root, 9)
    expect(await readQueueMemoryBlockedSince(root)).toBe(5)
    await clearQueueMemoryBlock(root)
    expect(await readQueueMemoryBlockedSince(root)).toBeNull()
    await expect(clearQueueMemoryBlock(root)).resolves.toBeUndefined()
    await expect(readQueueMemoryBlockedSince(join(root, 'does-not-exist'))).resolves.toBeNull()
  })

  it.each(['{not json', '{"since":"x"}', '{"since":0}'])('reads the invalid marker %s as absent and replaces it', async (body) => {
    writeFileSync(join(root, QUEUE_MEMORY_MARKER_FILE), body)
    expect(await readQueueMemoryBlockedSince(root)).toBeNull()
    await markQueueMemoryBlocked(root, 7)
    expect(await readQueueMemoryBlockedSince(root)).toBe(7)
  })
})
