import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { appendGateLog, pruneGateLog, readGateLog, type GateLogEntry } from '../../../../src/lib/cloister/gate-admission-log.js'
import {
  acquireQualityGateAdmission,
  QualityGateAdmissionTimeoutError,
  type QualityGateAdmissionDeps,
} from '../../../../src/lib/cloister/quality-gate-admission.js'

const DAY_MS = 24 * 60 * 60 * 1_000
const START = Date.parse('2026-12-20T10:00:00.000Z')
const DAY_FILE = 'gate-log-2026-12-20.jsonl'
const request = { workspacePath: '/work/feature-pan-1', gateName: 'vitest', attempt: 1 }

let root: string
let clock: number

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'gate-admission-log-'))
  clock = START
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

/** A manual clock: only sleep() and the test move it. `pressuredSamples` samples block before one passes. */
function deps(pressuredSamples = 0): QualityGateAdmissionDeps {
  let taken = 0
  return {
    rootDir: root,
    now: () => clock,
    sleep: async (ms) => { clock += ms },
    pollMs: 1_000,
    settleMs: 1_500,
    slots: 1,
    isProcessAlive: (pid) => pid === process.pid,
    samplePressure: async () => ({ cpuUtilization: 0.2, loadPerCore: 0.2, psiSomeAvg10: null, pressured: taken++ < pressuredSamples }),
    sampleMemory: async () => null,
    psiStartAvg10: 25,
    cpuBypassMs: 10 * 60_000,
  }
}

const lines = (name: string): GateLogEntry[] =>
  readFileSync(join(root, name), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as GateLogEntry)

const entry = (releasedAt: number, patch: Partial<GateLogEntry> = {}): GateLogEntry =>
  ({ releasedAt, gate: 'vitest', workspace: '/work/feature-pan-1', waitedMs: 0, ranMs: 1_000, ...patch })

describe('the gate log of quality gate admission (PAN-7338)', () => {
  it('writes one line with the waited and ran time when a gate releases its slot', async () => {
    const handle = await acquireQualityGateAdmission({ ...request, issueId: 'PAN-1' }, deps(4))
    clock = START + 10_000
    await handle.release()
    await handle.release()

    expect(lines(DAY_FILE)).toEqual([{
      releasedAt: START + 10_000,
      gate: 'vitest',
      workspace: '/work/feature-pan-1',
      issueId: 'PAN-1',
      waitedMs: 4_000,
      ranMs: 6_000,
    }])
  })

  it('writes one line with ranMs 0 when a gate gives up waiting', async () => {
    await expect(acquireQualityGateAdmission(request, { ...deps(Infinity), maxWaitMs: 5_000 }))
      .rejects.toBeInstanceOf(QualityGateAdmissionTimeoutError)

    expect(lines(DAY_FILE)).toEqual([expect.objectContaining({ gate: 'vitest', waitedMs: 6_000, ranMs: 0 })])
  })

  it('releases the slot when the log cannot be written', async () => {
    // Directories in place of both files: the writes fail, the slot file can still be removed.
    mkdirSync(join(root, DAY_FILE))
    mkdirSync(join(root, 'gate-log-started.json'))
    const handle = await acquireQualityGateAdmission(request, deps())
    expect(existsSync(join(root, 'owner.json'))).toBe(true)

    await expect(handle.release()).resolves.toBeUndefined()
    expect(existsSync(join(root, 'owner.json'))).toBe(false)
  })
})

describe('readGateLog', () => {
  it('returns the first capture start and the overlapping entries of two days, without a torn line', async () => {
    const midnight = Date.parse('2026-12-21T00:00:00.000Z')
    const outside = entry(midnight - 10 * 60_000)
    const before = entry(midnight - 60_000, { waitedMs: 5_000 })
    const after = entry(midnight + 120_000, { ranMs: 90_000 })
    const later = entry(midnight + 60 * 60_000)
    await appendGateLog(root, outside)
    await appendGateLog(root, before)
    appendFileSync(join(root, DAY_FILE), '{"releasedAt":17\n')
    await appendGateLog(root, after)
    await appendGateLog(root, later)

    // `after` was released past the range but ran inside it.
    expect(await readGateLog(root, midnight - 120_000, midnight + 60_000)).toEqual({
      since: outside.releasedAt - 1_000,
      entries: [before, after],
    })
  })

  it('finds a gate released on the day after the range', async () => {
    const midnight = Date.parse('2026-12-21T00:00:00.000Z')
    const overnight = entry(midnight + 60_000, { ranMs: 120_000 })
    await appendGateLog(root, overnight)
    expect((await readGateLog(root, midnight - 50_000, midnight - 30_000)).entries).toEqual([overnight])
  })

  it('returns no start when nothing was ever logged', async () => {
    expect(await readGateLog(root, START, START + DAY_MS)).toEqual({ since: null, entries: [] })
  })
})

describe('pruneGateLog', () => {
  it('removes day files older than 30 days and leaves everything else', async () => {
    await appendGateLog(root, entry(START - 31 * DAY_MS))
    await appendGateLog(root, entry(START - 29 * DAY_MS))
    writeFileSync(join(root, 'last-admitted.json'), '{}')

    await pruneGateLog(root, START)

    expect(readdirSync(root).sort()).toEqual(['gate-log-2026-11-21.jsonl', 'gate-log-started.json', 'last-admitted.json'])
  })

  it('does not throw when the folder does not exist', async () => {
    await expect(pruneGateLog(join(root, 'none'), START)).resolves.toBeUndefined()
  })
})
