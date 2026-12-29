import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

/** A running gate, so that the CPU rule applies. */
function hold(slotFile = 'slot-1.json'): void {
  writeFileSync(join(root, slotFile), JSON.stringify({
    ticketId: `owner-${slotFile}`, pid: process.pid, createdAt: START, acquiredAt: START, workspacePath: '/work/other', gateName: 'other', attempt: 1,
  }))
}

/** A manual clock: only sleep() and the test move it. `pressuredSamples` samples block before one passes. */
function deps(pressuredSamples = 0): QualityGateAdmissionDeps {
  let taken = 0
  return {
    rootDir: root,
    now: () => clock,
    sleep: async (ms) => { clock += ms },
    pollMs: 1_000,
    settleMs: 1_500,
    slots: 2,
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
    hold()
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
      waits: { cpu: 4_000 },
      slots: [2],
    }])
  })

  it('splits the wait by reason, and the parts add up to it (PAN-7382)', async () => {
    const GiB = 1024 ** 3
    hold()
    hold('owner.json')
    const ahead = 'waiter-0000000000000001-0000000001-000000'
    writeFileSync(join(root, `${ahead}.json`), JSON.stringify({
      ...request, ticketId: ahead.slice('waiter-'.length), pid: process.pid, createdAt: 1, admissionVersion: 4,
    }))
    // Head from 4 s on. One slot is free from 5 s, memory from 8 s, CPU from 10 s.
    const at = () => (clock - START) / 1_000
    const handle = await acquireQualityGateAdmission({ ...request, footprintKey: 'vitest:.:named' }, {
      ...deps(),
      isProcessAlive: (pid) => {
        if (at() >= 3) rmSync(join(root, `${ahead}.json`), { force: true })
        if (at() >= 5) rmSync(join(root, 'owner.json'), { force: true })
        return pid === process.pid
      },
      sampleMemory: async () => ({ memAvailableBytes: (at() < 8 ? 5 : 40) * GiB, memTotalBytes: 64 * GiB }),
      softReserveBytes: 8 * GiB,
      hardReserveBytes: 4 * GiB,
      readTreeRssBytes: async () => GiB,
      samplePressure: async () => ({ cpuUtilization: 0.9, loadPerCore: 1, psiSomeAvg10: null, pressured: at() < 10 }),
    })
    clock += 500
    await handle.release()

    const [line] = lines(DAY_FILE)
    expect(line).toMatchObject({ key: 'vitest:.:named', waitedMs: 10_000, waits: { queue: 4_000, slots: 1_000, memory: 3_000, cpu: 2_000 } })
  })

  it('writes no waits for a gate that starts at once (PAN-7382)', async () => {
    await (await acquireQualityGateAdmission(request, deps(Infinity))).release()
    expect(lines(DAY_FILE)[0]).toMatchObject({ waitedMs: 0 })
    expect(lines(DAY_FILE)[0]).not.toHaveProperty('waits')
  })

  it('writes one line with ranMs 0 when a gate gives up waiting', async () => {
    hold()
    await expect(acquireQualityGateAdmission(request, { ...deps(Infinity), maxWaitMs: 5_000 }))
      .rejects.toBeInstanceOf(QualityGateAdmissionTimeoutError)

    expect(lines(DAY_FILE)).toEqual([expect.objectContaining({ gate: 'vitest', waitedMs: 6_000, ranMs: 0, waits: { cpu: 6_000 }, slots: [2] })])
  })

  it('logs both slot counts when the setting changes during the wait', async () => {
    const config = (slots: number): void => writeFileSync(join(root, 'config.yaml'), `resources:\n  quality_gate_slots: ${slots}\n`)
    vi.stubEnv('OVERDECK_HOME', root)
    config(2)
    hold('owner.json')
    hold()
    const { slots: _slots, ...configured } = deps()
    const handle = await acquireQualityGateAdmission(request, { ...configured, onWaiting: () => config(6) })
    await handle.release()

    expect(lines(DAY_FILE)).toEqual([expect.objectContaining({ slots: [2, 6], waits: { slots: 1_000 } })])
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
    expect(await readGateLog(root, midnight - 120_000, midnight + 60_000, midnight + DAY_MS)).toEqual({
      since: outside.releasedAt - 1_000,
      entries: [before, after],
    })
  })

  it('finds a gate released on the day after the range', async () => {
    const midnight = Date.parse('2026-12-21T00:00:00.000Z')
    const overnight = entry(midnight + 60_000, { ranMs: 120_000 })
    await appendGateLog(root, overnight)
    expect((await readGateLog(root, midnight - 50_000, midnight - 30_000, midnight + DAY_MS)).entries).toEqual([overnight])
  })

  it('returns no start when nothing was ever logged', async () => {
    expect(await readGateLog(root, START, START + DAY_MS, START + DAY_MS)).toEqual({ since: null, entries: [] })
  })

  it('starts no earlier than the oldest kept day, and leaves the marker as it is (PAN-7362)', async () => {
    await appendGateLog(root, entry(START - 31 * DAY_MS))
    await appendGateLog(root, entry(START - 29 * DAY_MS))
    const marker = readFileSync(join(root, 'gate-log-started.json'), 'utf8')

    await pruneGateLog(root, START)

    expect((await readGateLog(root, START - DAY_MS, START, START)).since).toBe(Date.parse('2026-11-20T00:00:00.000Z'))
    expect(readFileSync(join(root, 'gate-log-started.json'), 'utf8')).toBe(marker)
  })

  it('returns a start that is newer than the oldest kept day as it is (PAN-7362)', async () => {
    await appendGateLog(root, entry(START - DAY_MS))
    expect((await readGateLog(root, START - DAY_MS, START, START)).since).toBe(START - DAY_MS - 1_000)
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
