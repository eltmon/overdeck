import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as realSetImmediate } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const osMocks = vi.hoisted(() => ({
  cpus: vi.fn(),
  loadavg: vi.fn(),
}))

// PAN-4311: pin CPU counters and load so the pressure sample is deterministic.
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  osMocks.cpus.mockImplementation(actual.cpus)
  osMocks.loadavg.mockImplementation(actual.loadavg)
  return { ...actual, cpus: () => osMocks.cpus(), loadavg: () => osMocks.loadavg() }
})

import {
  acquireQualityGateAdmission,
  QualityGateAdmissionTimeoutError,
  readQualityGateAdmissionOwnerPids,
  readQualityGateQueue,
  type QualityGateAdmissionDeps,
} from '../../../../src/lib/cloister/quality-gate-admission.js'
import { currentPidNamespace } from '../../../../src/lib/cloister/quality-gate-admission-pidns.js'
import {
  sampleQualityGatePressure,
  type QualityGatePressureSample,
} from '../../../../src/lib/cloister/quality-gate-cpu.js'
import { QUEUE_MEMORY_MARKER_FILE, recordGateFootprintPeak } from '../../../../src/lib/cloister/quality-gate-memory.js'

const homes: string[] = []
const low: QualityGatePressureSample = { cpuUtilization: 0.2, loadPerCore: 0.2, psiSomeAvg10: null, pressured: false }
const high: QualityGatePressureSample = { cpuUtilization: 0.95, loadPerCore: 1.5, psiSomeAvg10: null, pressured: true }

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'quality-gate-admission-'))
  homes.push(path)
  return path
}

function deps(rootDir: string, samples: QualityGatePressureSample[] = [low]): QualityGateAdmissionDeps {
  let sampleIndex = 0
  return {
    rootDir,
    pollMs: 100,
    settleMs: 200,
    staleMs: 1_000,
    tornGraceMs: 10_000,
    slots: 1,
    isProcessAlive: (pid) => pid === process.pid,
    samplePressure: vi.fn(async () => samples[Math.min(sampleIndex++, samples.length - 1)]!),
    // PAN-5248: memory-agnostic unless a case opts in.
    sampleMemory: async () => null,
    psiStartAvg10: 25,
    cpuBypassMs: 10 * 60_000,
  }
}

// Captured before vi.useFakeTimers() so it always schedules real wall-clock time.
const nativeSetTimeout = globalThis.setTimeout

// PAN-6580: condition waits have no wall-clock budget. On a loaded CI shard the
// admission loop's fs work can take seconds (a 4 s budget failed test-shard 2/4),
// so a wait loops until its condition holds and this file's timeout is the only
// bound: a slow runner makes a test slower, never red.
vi.setConfig({ testTimeout: 30_000 })

/** One turn of the admission loop. */
async function turn(): Promise<void> {
  // The admission loop awaits real fs promises that resolve on the libuv
  // threadpool; on a loaded host a bare setImmediate spin exhausts every
  // attempt before a single fs op completes. A 1ms real yield per turn
  // gives the threadpool wall-clock time without unfaking tested delays.
  await new Promise((resolve) => nativeSetTimeout(resolve, 1)) // wall-clock-ok: real yield in a drive loop with no time budget (PAN-5459)
  await realSetImmediate()
  await vi.runOnlyPendingTimersAsync()
}

/** Drive the admission loop until done() holds. turn()'s 1 ms real yield lets fs work finish; it never decides a verdict. */
async function drive(done: () => boolean): Promise<void> {
  while (!done()) await turn()
}

async function driveUntil(done: () => boolean): Promise<void> {
  await drive(done)
}

/** A slot owner file body for `pid`, acquired at `acquiredAt`. */
function ownerJson(pid: number, acquiredAt: number): string {
  return JSON.stringify({
    ticketId: `owner-${pid}`,
    pid,
    createdAt: acquiredAt,
    acquiredAt,
    workspacePath: '/tmp/owner',
    gateName: 'test',
    attempt: 1,
  })
}

async function driveUntilResolved<T>(promise: Promise<T>): Promise<T> {
  let settled = false
  promise.finally(() => { settled = true }).catch(() => undefined)
  await driveUntil(() => settled)
  return promise
}

/** Waiter files whose parsed ticket was created at `createdAt`. */
function ticketFilesCreatedAt(rootDir: string, createdAt: number): string[] {
  return readdirSync(rootDir)
    .filter((entry) => entry.startsWith('waiter-') && entry.endsWith('.json'))
    .filter((entry) => {
      try {
        return JSON.parse(readFileSync(join(rootDir, entry), 'utf8')).createdAt === createdAt
      } catch {
        return false
      }
    })
}

/** Write `resources` of the config.yaml the queue reads, or `text` as the whole file. */
function writeConfig(resources: Record<string, number> | string): void {
  const text = typeof resources === 'string'
    ? resources
    : ['resources:', ...Object.entries(resources).map(([key, value]) => `  ${key}: ${value}`), ''].join('\n')
  // In one step: a poll that reads between the truncate and the write takes the empty file for a good one with 2 slots.
  const path = join(process.env.OVERDECK_HOME!, 'config.yaml')
  writeFileSync(`${path}.new`, text)
  renameSync(`${path}.new`, path)
}

beforeEach(() => {
  vi.useFakeTimers({ doNotFake: ['setImmediate'] })
  // A home per test: the queue's settings come from its config.yaml.
  vi.stubEnv('OVERDECK_HOME', home())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('quality gate admission', () => {
  it('admits waiters in FIFO order and holds the next waiter until release', async () => {
    const rootDir = home()
    const firstPromise = acquireQualityGateAdmission(
      { issueId: 'PAN-1', workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...deps(rootDir), now: () => 1 },
    )
    const secondPromise = acquireQualityGateAdmission(
      { issueId: 'PAN-2', workspacePath: '/tmp/two', gateName: 'test', attempt: 1 },
      { ...deps(rootDir), now: () => 2 },
    )
    let secondResolved = false
    void secondPromise.then(() => { secondResolved = true })

    const first = await driveUntilResolved(firstPromise)
    expect(secondResolved).toBe(false)

    await first.release()
    const second = await driveUntilResolved(secondPromise)
    expect(second.admittedAt).toBe(new Date(2).toISOString())
    await second.release()
  })

  it('waits for CPU pressure to recover before admission beside a running gate', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, Date.now() - 1))
    const samplePressure = vi.fn()
      .mockResolvedValueOnce(high)
      .mockResolvedValue(low)
    const admission = acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'lint', attempt: 1 },
      { ...deps(rootDir), slots: 2, staleMs: 60_000, samplePressure },
    )
    const handle = await driveUntilResolved(admission)
    expect(samplePressure).toHaveBeenCalledTimes(3)
    await handle.release()
  })

  it('rechecks pressure after the settle period before returning a lease beside a running gate', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, Date.now() - 1))
    const samplePressure = vi.fn()
      .mockResolvedValueOnce(low)
      .mockResolvedValueOnce(high)
      .mockResolvedValue(low)
    const admission = acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'typecheck', attempt: 1 },
      { ...deps(rootDir), slots: 2, staleMs: 60_000, samplePressure },
    )
    const handle = await driveUntilResolved(admission)
    expect(samplePressure).toHaveBeenCalledTimes(4)
    await handle.release()
  })

  it('reclaims a stale owner before admitting the oldest live waiter', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.break'), JSON.stringify({ pid: 999_998, acquiredAt: 0 }))
    writeFileSync(join(rootDir, 'owner.json'), JSON.stringify({
      ticketId: 'dead-owner',
      pid: 999_999,
      createdAt: 0,
      acquiredAt: 0,
      workspacePath: '/tmp/dead',
      gateName: 'test',
      attempt: 1,
    }))

    const admission = acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...deps(rootDir), now: () => 10_000 },
    )
    const handle = await driveUntilResolved(admission)
    await handle.release()
  })

  it('maxWaitMs expiry removes the waiter ticket and throws', async () => {
    const rootDir = home()
    const now = vi.fn()
      .mockReturnValueOnce(0)
      .mockReturnValue(101)

    await expect(acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...deps(rootDir), now, maxWaitMs: 100 },
    )).rejects.toBeInstanceOf(QualityGateAdmissionTimeoutError)

    expect(readdirSync(rootDir).filter((entry) => entry.startsWith('waiter-'))).toEqual([])
  })

  describe('N slots (PAN-4546)', () => {
    const request = { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 }

    it('admits two concurrent requests with two slots', async () => {
      const rootDir = home()
      const firstPromise = acquireQualityGateAdmission(request, { ...deps(rootDir), slots: 2, now: () => 1 })
      // Both acquires run in one process; let the first ticket land before the second
      // starts, or the threadpool can publish the second first and it takes slot 0.
      await driveUntil(() => ticketFilesCreatedAt(rootDir, 1).length === 1 || existsSync(join(rootDir, 'owner.json')))
      const secondPromise = acquireQualityGateAdmission(request, { ...deps(rootDir), slots: 2, now: () => 2 })

      const first = await driveUntilResolved(firstPromise)
      const second = await driveUntilResolved(secondPromise)

      expect(first).toMatchObject({ slot: 0, slots: 2 })
      expect(second).toMatchObject({ slot: 1, slots: 2 })
      expect(readdirSync(rootDir)).toEqual(expect.arrayContaining(['owner.json', 'slot-1.json']))
      await first.release()
      await second.release()
    })

    it('keeps a pressured second request waiting until the running gate ends, though the pressure stays (PAN-7382)', async () => {
      const rootDir = home()
      const first = await driveUntilResolved(acquireQualityGateAdmission(
        request,
        { ...deps(rootDir, [low, low]), slots: 2, now: () => 1 },
      ))
      const samplePressure = vi.fn().mockResolvedValue(high)
      const secondPromise = acquireQualityGateAdmission(request, { ...deps(rootDir), slots: 2, now: () => 2, samplePressure })
      let secondResolved = false
      void secondPromise.then(() => { secondResolved = true })

      // B has reached the CPU check and seen high pressure.
      await driveUntil(() => samplePressure.mock.calls.length > 0)
      expect(secondResolved).toBe(false)
      expect(existsSync(join(rootDir, 'slot-1.json'))).toBe(false)

      await first.release()
      const second = await driveUntilResolved(secondPromise)
      expect(second.slot).toBe(0)
      await second.release()
    })

    it('reclaims a dead owner in slot 1 and leaves the live slot 0 owner alone', async () => {
      const rootDir = home()
      const liveOwner = ownerJson(process.pid, 10_000)
      writeFileSync(join(rootDir, 'owner.json'), liveOwner)
      writeFileSync(join(rootDir, 'slot-1.json'), ownerJson(999_999, 10_000))

      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        request,
        { ...deps(rootDir), slots: 2, now: () => 10_000 },
      ))

      expect(handle.slot).toBe(1)
      expect(readFileSync(join(rootDir, 'owner.json'), 'utf8')).toBe(liveOwner)
      await handle.release()
    })

    it('PAN-5754 D-17: keeps a slot whose owner is from another PID namespace and younger than staleMs', async () => {
      const rootDir = home()
      const foreignOwner = JSON.stringify({ ...JSON.parse(ownerJson(999_999, 9_500)), pidNs: 'pid:[4026531836]' })
      writeFileSync(join(rootDir, 'owner.json'), foreignOwner)

      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        request,
        { ...deps(rootDir), slots: 2, now: () => 10_000, pidNs: 'pid:[4026532999]' },
      ))

      expect(handle.slot).toBe(1)
      expect(readFileSync(join(rootDir, 'owner.json'), 'utf8')).toBe(foreignOwner)
      await handle.release()
    })

    it('PAN-5754 D-17: clears a foreign-namespace owner older than staleMs, and a dead same-namespace owner as before', async () => {
      const rootDir = home()
      writeFileSync(join(rootDir, 'owner.json'), JSON.stringify({ ...JSON.parse(ownerJson(999_999, 0)), pidNs: 'pid:[4026531836]' }))
      writeFileSync(join(rootDir, 'slot-1.json'), JSON.stringify({ ...JSON.parse(ownerJson(999_998, 9_900)), pidNs: 'pid:[4026532999]' }))

      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        request,
        { ...deps(rootDir), slots: 2, now: () => 10_000, pidNs: 'pid:[4026532999]' },
      ))

      expect([0, 1]).toContain(handle.slot)
      const remaining = readdirSync(rootDir).filter((entry) => entry === 'owner.json' || entry === 'slot-1.json')
      expect(remaining).toEqual([handle.slot === 0 ? 'owner.json' : 'slot-1.json'])
      expect(JSON.parse(readFileSync(join(rootDir, handle.slot === 0 ? 'owner.json' : 'slot-1.json'), 'utf8')).pidNs).toBe('pid:[4026532999]')
      await handle.release()
    })

    it('clears a torn slot file older than the torn grace', async () => {
      const rootDir = home()
      const tornPath = join(rootDir, 'slot-1.json')
      writeFileSync(tornPath, '{')
      const sixtySecondsAgo = new Date(Date.now() - 60_000)
      utimesSync(tornPath, sixtySecondsAgo, sixtySecondsAgo)

      const handle = await driveUntilResolved(acquireQualityGateAdmission(request, { ...deps(rootDir), slots: 2 }))

      expect(handle.slot).toBe(0)
      expect(existsSync(tornPath)).toBe(false)
      await handle.release()
    })

    it('treats a fresh torn slot file as occupied', async () => {
      const rootDir = home()
      const tornPath = join(rootDir, 'slot-1.json')
      writeFileSync(tornPath, '{')

      const handle = await driveUntilResolved(acquireQualityGateAdmission(request, { ...deps(rootDir), slots: 2 }))

      expect(handle.slot).toBe(0)
      expect(readFileSync(tornPath, 'utf8')).toBe('{')
      await handle.release()
    })

    it('counts a held slot above a lowered slot count against capacity', async () => {
      const rootDir = home()
      writeFileSync(join(rootDir, 'slot-1.json'), ownerJson(process.pid, 10_000))
      const onWaiting = vi.fn()
      const admission = acquireQualityGateAdmission(request, { ...deps(rootDir), now: () => 10_000, onWaiting })
      let resolved = false
      void admission.then(() => { resolved = true })

      await driveUntil(() => onWaiting.mock.calls.some(([reason]) => reason.kind === 'slots'))
      expect(resolved).toBe(false)

      unlinkSync(join(rootDir, 'slot-1.json'))
      const handle = await driveUntilResolved(admission)
      expect(handle.slot).toBe(0)
      await handle.release()
    })

    it('ignores non-canonical slot file names', async () => {
      const rootDir = home()
      const aliasBody = { 'slot-0.json': ownerJson(4_242, 10_000), 'slot-01.json': ownerJson(4_343, 10_000) }
      for (const [name, body] of Object.entries(aliasBody)) writeFileSync(join(rootDir, name), body)

      const handle = await driveUntilResolved(acquireQualityGateAdmission(request, {
        ...deps(rootDir),
        now: () => 10_000,
        isProcessAlive: (pid) => pid === process.pid || pid === 4_242 || pid === 4_343,
      }))

      expect(handle.slot).toBe(0)
      expect(await readQualityGateAdmissionOwnerPids(rootDir)).toEqual([process.pid])
      await handle.release()
      for (const [name, body] of Object.entries(aliasBody)) {
        expect(readFileSync(join(rootDir, name), 'utf8')).toBe(body)
      }
      expect(await readQualityGateAdmissionOwnerPids(rootDir)).toEqual([])
    })

    it('reads the pid of every canonical slot owner', async () => {
      const rootDir = home()
      writeFileSync(join(rootDir, 'owner.json'), ownerJson(111, 1))
      writeFileSync(join(rootDir, 'slot-1.json'), 'nope')
      writeFileSync(join(rootDir, 'slot-2.json'), ownerJson(222, 1))
      writeFileSync(join(rootDir, 'waiter-x.json'), ownerJson(333, 1))
      writeFileSync(join(rootDir, 'owner.break'), JSON.stringify({ pid: 444, acquiredAt: 1 }))

      expect((await readQualityGateAdmissionOwnerPids(rootDir)).sort((a, b) => a - b)).toEqual([111, 222])
      expect(await readQualityGateAdmissionOwnerPids(join(rootDir, 'missing'))).toEqual([])
    })
  })

  it('a changed setting reaches the board', async () => {
    const rootDir = home()
    writeConfig({ quality_gate_slots: 2 })
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, 0))
    writeFileSync(join(rootDir, 'slot-1.json'), ownerJson(process.pid, 0))
    const boardSlots = (): unknown => {
      try {
        return JSON.parse(readFileSync(join(rootDir, 'queue-board.json'), 'utf8')).slots
      } catch {
        return undefined
      }
    }
    const { slots: _slots, ...configured } = deps(rootDir, [high])
    const promise = acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...configured, now: () => 1 },
    )
    await driveUntil(() => boardSlots() === 2)

    writeConfig({ quality_gate_slots: 6 })
    await driveUntil(() => boardSlots() === 6)

    // A slot is free now; the CPU pressure that held the head clears.
    unlinkSync(join(rootDir, 'owner.json'))
    unlinkSync(join(rootDir, 'slot-1.json'))
    const handle = await driveUntilResolved(promise)
    expect(handle.slots).toBe(6)
    await handle.release()
  })

  describe('a failed settings read (PAN-7471)', () => {
    const request = { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 }

    /** deps() without the explicit `slots`, at a standing clock, with its warnings captured. */
    function brokenDeps(rootDir: string, samples?: QualityGatePressureSample[]) {
      const { slots: _slots, ...rest } = deps(rootDir, samples)
      return { ...rest, now: () => 1, warn: vi.fn(), onWaiting: vi.fn() }
    }

    function holdTwo(rootDir: string): void {
      writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, 0))
      writeFileSync(join(rootDir, 'slot-1.json'), ownerJson(process.pid, 0))
    }

    function freeTwo(rootDir: string): void {
      unlinkSync(join(rootDir, 'owner.json'))
      unlinkSync(join(rootDir, 'slot-1.json'))
    }

    function writeBoard(rootDir: string, board: Record<string, unknown>): void {
      writeFileSync(join(rootDir, 'queue-board.json'), JSON.stringify({ judge: 'other-judge', pid: process.pid, pidNs: currentPidNamespace(), ...board }))
    }

    function readBoard(rootDir: string): { judge?: string; slots?: number; slotsRead?: boolean } {
      try {
        return JSON.parse(readFileSync(join(rootDir, 'queue-board.json'), 'utf8'))
      } catch {
        return {}
      }
    }

    function lastAdmitted(rootDir: string): { at?: number; slots?: number } {
      return JSON.parse(readFileSync(join(rootDir, 'last-admitted.json'), 'utf8'))
    }

    it('reports a malformed config.yaml once, without its content', async () => {
      const rootDir = home()
      const key = ['sk', 'test', 'value'].join('-')
      writeConfig(`api_keys:\n  openai: "${key}\nresources: {\n`)
      holdTwo(rootDir)
      const configured = brokenDeps(rootDir)
      const promise = acquireQualityGateAdmission(request, configured)
      await driveUntil(() => configured.onWaiting.mock.calls.length > 0)
      for (let i = 0; i < 5; i++) await turn()
      freeTwo(rootDir)
      await (await driveUntilResolved(promise)).release()

      expect(configured.warn).toHaveBeenCalledTimes(1)
      const [message] = configured.warn.mock.calls[0]!
      expect(message).toContain(`cannot read the queue settings in ${join(process.env.OVERDECK_HOME!, 'config.yaml')}`)
      expect(message).toMatch(/line \d+.*\): counting 2 slots, the default; will try again$/)
      expect(message).not.toContain(key)
    })

    it.each([
      { title: 'keeps the number of a good board after a failed read', slotsRead: true, expected: 6 },
      { title: 'does not copy a board without slotsRead', slotsRead: false, expected: 2 },
    ])('$title', async ({ slotsRead, expected }) => {
      const rootDir = home()
      writeConfig('resources: {\n')
      writeFileSync(join(rootDir, 'last-admitted.json'), JSON.stringify({ at: 0, slots: 2 }))
      holdTwo(rootDir)
      // Newer than our ticket and without a word for it, so the head polls and takes the judge's role.
      writeBoard(rootDir, { at: 2, taken: 2, slots: 6, words: {}, ...(slotsRead ? { slotsRead } : {}) })
      const promise = acquireQualityGateAdmission(request, brokenDeps(rootDir, [high]))
      await driveUntil(() => readBoard(rootDir).judge !== 'other-judge' && readBoard(rootDir).slots !== undefined)
      for (let i = 0; i < 5; i++) await turn()

      expect(readBoard(rootDir)).toMatchObject({ slots: expected })
      expect(readBoard(rootDir)).not.toHaveProperty('slotsRead')

      freeTwo(rootDir)
      await (await driveUntilResolved(promise)).release()
    })

    it('marks the board of a good read with slotsRead', async () => {
      const rootDir = home()
      writeConfig({ quality_gate_slots: 2 })
      holdTwo(rootDir)
      const promise = acquireQualityGateAdmission(request, brokenDeps(rootDir))
      await driveUntil(() => readBoard(rootDir).slots !== undefined)

      expect(readBoard(rootDir)).toMatchObject({ slots: 2, slotsRead: true })

      freeTwo(rootDir)
      await (await driveUntilResolved(promise)).release()
      expect(lastAdmitted(rootDir)).toEqual({ at: 1, slots: 2 })
    })

    it('falls back to the last admission, then to two slots', async () => {
      writeConfig('resources: {\n')
      const admit = async (stored?: number): Promise<[number, number | undefined]> => {
        const rootDir = home()
        if (stored !== undefined) writeFileSync(join(rootDir, 'last-admitted.json'), JSON.stringify({ at: 0, slots: stored }))
        const handle = await driveUntilResolved(acquireQualityGateAdmission(request, brokenDeps(rootDir)))
        const marker = lastAdmitted(rootDir)
        await handle.release()
        return [handle.slots, marker.slots]
      }

      expect(await admit(3)).toEqual([3, 3])
      // A guess is never stored as the last number read.
      expect(await admit()).toEqual([2, undefined])
      expect(await admit(99)).toEqual([2, undefined])
    })

    it('counts the last number read in the queue snapshot', async () => {
      const rootDir = home()
      writeConfig({ quality_gate_slots: 5 })
      expect((await readQualityGateQueue({ rootDir })).slots).toBe(5)

      writeConfig('resources: {\n')
      expect((await readQualityGateQueue({ rootDir })).slots).toBe(5)
    })

    it.each(['judge', 'follower whose board only says wait'])('uses the repaired file on a later poll as %s', async (role) => {
      const rootDir = home()
      writeConfig('resources: {\n')
      holdTwo(rootDir)
      // A board no newer than our ticket and without a word for it tells a follower to wait and nothing else.
      if (role !== 'judge') writeBoard(rootDir, { at: 1, taken: 2, slots: 2, words: {} })
      const promise = acquireQualityGateAdmission(request, brokenDeps(rootDir))
      await driveUntil(() => ticketFilesCreatedAt(rootDir, 1).length === 1)
      for (let i = 0; i < 10; i++) await turn()

      writeConfig({ quality_gate_slots: 6 })
      const handle = await driveUntilResolved(promise)

      expect(handle.slots).toBe(6)
      await handle.release()
    })
  })

  describe('slot count from config (PAN-4546)', () => {
    const request = { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 }

    function configuredSlots(quality_gate_slots: number) {
      writeConfig({ quality_gate_slots })
    }

    /** deps() without the explicit `slots`, so config.yaml decides. */
    function configDeps(rootDir: string, createdAt: number): QualityGateAdmissionDeps {
      const { slots: _slots, ...rest } = deps(rootDir)
      return { ...rest, now: () => createdAt }
    }

    it('admits as many concurrent requests as the global config allows', async () => {
      const rootDir = home()
      configuredSlots(3)
      const handles = []
      for (const createdAt of [1, 2, 3]) {
        handles.push(await driveUntilResolved(acquireQualityGateAdmission(request, configDeps(rootDir, createdAt))))
      }

      expect(handles.map((handle) => handle.slot)).toEqual([0, 1, 2])
      expect(handles.every((handle) => handle.slots === 3)).toBe(true)
      for (const handle of handles) await handle.release()
    })

    it('falls back to two slots when config.yaml cannot be parsed', async () => {
      const rootDir = home()
      writeConfig('resources: {\n')
      const warn = vi.fn()
      const first = await driveUntilResolved(acquireQualityGateAdmission(request, { ...configDeps(rootDir, 1), warn }))
      const second = await driveUntilResolved(acquireQualityGateAdmission(request, { ...configDeps(rootDir, 2), warn }))
      const onThirdWaiting = vi.fn()
      const thirdPromise = acquireQualityGateAdmission(request, { ...configDeps(rootDir, 3), warn, onWaiting: onThirdWaiting })
      let thirdSettled = false
      thirdPromise.finally(() => { thirdSettled = true }).catch(() => undefined)

      await driveUntil(() => onThirdWaiting.mock.calls.some(([reason]) => reason.kind === 'slots'))
      expect([first.slots, second.slots]).toEqual([2, 2])
      expect(thirdSettled).toBe(false)

      await first.release()
      const third = await driveUntilResolved(thirdPromise)
      expect(third.slot).toBe(0)
      await second.release()
      await third.release()
    })

    it('lets an explicit deps.slots win over the config', async () => {
      const rootDir = home()
      configuredSlots(3)
      const first = await driveUntilResolved(acquireQualityGateAdmission(request, { ...deps(rootDir), now: () => 1 }))
      const onWaiting = vi.fn()
      const secondPromise = acquireQualityGateAdmission(request, { ...deps(rootDir), now: () => 2, onWaiting })
      let secondResolved = false
      void secondPromise.then(() => { secondResolved = true })

      await driveUntil(() => onWaiting.mock.calls.some(([reason]) => reason.kind === 'slots'))
      expect(secondResolved).toBe(false)

      await first.release()
      await (await driveUntilResolved(secondPromise)).release()
    })
  })

  describe('ticket durability (PAN-4610)', () => {
    const tornName = 'waiter-0000000000000000-0000000001-000000.json'

    it('leaves a young torn ticket for its writer to finish', async () => {
      const rootDir = home()
      writeFileSync(join(rootDir, tornName), '')

      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
        deps(rootDir),
      ))
      await handle.release()

      expect(existsSync(join(rootDir, tornName))).toBe(true)
    })

    it('deletes a torn ticket older than the torn grace', async () => {
      const rootDir = home()
      const tornPath = join(rootDir, tornName)
      writeFileSync(tornPath, '')
      const sixtySecondsAgo = new Date(Date.now() - 60_000)
      utimesSync(tornPath, sixtySecondsAgo, sixtySecondsAgo)

      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
        deps(rootDir),
      ))
      await handle.release()

      expect(existsSync(tornPath)).toBe(false)
    })

    it('recreates its own deleted ticket and keeps its FIFO place', async () => {
      const rootDir = home()
      const first = await driveUntilResolved(acquireQualityGateAdmission(
        { issueId: 'PAN-1', workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
        { ...deps(rootDir), now: () => 1 },
      ))

      const secondPromise = acquireQualityGateAdmission(
        { issueId: 'PAN-2', workspacePath: '/tmp/two', gateName: 'test', attempt: 1 },
        { ...deps(rootDir), now: () => 2 },
      )
      let secondResolved = false
      void secondPromise.then(() => { secondResolved = true })
      await driveUntil(() => ticketFilesCreatedAt(rootDir, 2).length === 1)

      for (const entry of ticketFilesCreatedAt(rootDir, 2)) unlinkSync(join(rootDir, entry))
      await driveUntil(() => ticketFilesCreatedAt(rootDir, 2).length === 1)

      const thirdPromise = acquireQualityGateAdmission(
        { issueId: 'PAN-3', workspacePath: '/tmp/three', gateName: 'test', attempt: 1 },
        { ...deps(rootDir), now: () => 3 },
      )
      let thirdResolved = false
      void thirdPromise.then(() => { thirdResolved = true })
      await driveUntil(() => ticketFilesCreatedAt(rootDir, 3).length === 1)

      await first.release()
      const second = await driveUntilResolved(secondPromise)
      expect(second.admittedAt).toBe(new Date(2).toISOString())
      expect(thirdResolved).toBe(false)
      expect(secondResolved).toBe(true)

      await second.release()
      const third = await driveUntilResolved(thirdPromise)
      await third.release()
    })

    it('leaves no temp files and sweeps the temp file of a dead pid', async () => {
      const rootDir = home()
      const deadTemp = join(rootDir, '.tmp-999999-0-waiter-x.json')
      writeFileSync(deadTemp, '')

      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
        deps(rootDir),
      ))
      await handle.release()

      expect(existsSync(deadTemp)).toBe(false)
      expect(readdirSync(rootDir).filter((entry) => entry.startsWith('.tmp-'))).toEqual([])
    })
  })
})

describe('memory admission (PAN-5248)', () => {
  const GiB = 1024 ** 3
  const MiB = 1024 ** 2
  const keyed = { workspacePath: '/tmp/one', gateName: 'test', attempt: 1, footprintKey: 'tsc:tsconfig.json' }
  const OTHER_PID = 424_242

  function memDeps(
    rootDir: string,
    createdAt: number,
    available: () => number,
    extra: Partial<QualityGateAdmissionDeps> = {},
  ): QualityGateAdmissionDeps {
    return {
      ...deps(rootDir),
      now: () => createdAt,
      softReserveBytes: 12 * GiB,
      sampleMemory: async () => ({ memAvailableBytes: available(), memTotalBytes: 64 * GiB }),
      readTreeRssBytes: async () => 100 * MiB,
      ...extra,
    }
  }

  function settledFlag(promise: Promise<unknown>): () => boolean {
    let settled = false
    promise.finally(() => { settled = true }).catch(() => undefined)
    return () => settled
  }

  function ownerFiles(rootDir: string): string[] {
    return readdirSync(rootDir).filter((entry) => entry === 'owner.json' || /^slot-\d+\.json$/.test(entry))
  }

  /** A live slot-0 owner held by OTHER_PID with the given memory fields. */
  function writeOtherOwner(rootDir: string, fields: Record<string, unknown>): void {
    writeFileSync(join(rootDir, 'owner.json'), JSON.stringify({ ...JSON.parse(ownerJson(OTHER_PID, 1)), ...fields }))
  }

  const otherAlive = (pid: number) => pid === process.pid || pid === OTHER_PID

  it('waits on memory until MemAvailable recovers', async () => {
    const rootDir = home()
    let available = 13 * GiB
    let reads = 0
    const onWaiting = vi.fn()
    const promise = acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => {
      reads++
      return available
    }, { onWaiting }))
    const settled = settledFlag(promise)

    await drive(() => onWaiting.mock.calls.length > 0)
    // Two more polls read memory after the first report, so toHaveBeenCalledTimes(1) proves no repeat report.
    const readsAtReport = reads
    await drive(() => reads >= readsAtReport + 2)
    expect(reads).toBeGreaterThanOrEqual(readsAtReport + 2)
    expect(settled()).toBe(false)
    expect(onWaiting).toHaveBeenCalledTimes(1)
    expect(onWaiting).toHaveBeenCalledWith({
      kind: 'memory',
      memAvailableBytes: 13 * GiB,
      reservationsBytes: 0,
      footprintBytes: 2.5 * GiB,
      softReserveBytes: 12 * GiB,
    })

    available = 20 * GiB
    const handle = await driveUntilResolved(promise)
    expect(handle.footprintBytes).toBe(2.5 * GiB)
    await handle.release()
  })

  it('replays the incident: a second gate waits on memory with a slot free', async () => {
    const rootDir = home()
    const onWaiting = vi.fn()
    const slotDeps = (createdAt: number, extra: Partial<QualityGateAdmissionDeps> = {}) =>
      memDeps(rootDir, createdAt, () => 16 * GiB, { slots: 2, ...extra })

    const first = await driveUntilResolved(acquireQualityGateAdmission(keyed, slotDeps(1)))
    const secondPromise = acquireQualityGateAdmission(keyed, slotDeps(2, { onWaiting }))
    const thirdPromise = acquireQualityGateAdmission(keyed, slotDeps(3))
    const secondSettled = settledFlag(secondPromise)
    const thirdSettled = settledFlag(thirdPromise)

    await drive(() => onWaiting.mock.calls.length > 0
      && readdirSync(rootDir).filter((entry) => entry.startsWith('waiter-')).length === 2)
    expect(secondSettled()).toBe(false)
    expect(thirdSettled()).toBe(false)
    expect(ownerFiles(rootDir)).toEqual(['owner.json'])
    expect(readdirSync(rootDir).filter((entry) => entry.startsWith('waiter-'))).toHaveLength(2)
    // The first owner has grown 0 bytes above its baseline, so it still reserves its whole 2.5 GiB.
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'memory', reservationsBytes: 2.5 * GiB }))

    await first.release()
    const second = await driveUntilResolved(secondPromise)
    await second.release()
    const third = await driveUntilResolved(thirdPromise)
    await third.release()
  })

  it('uses a recorded peak instead of the default estimate', async () => {
    const rootDir = home()
    await recordGateFootprintPeak(keyed.footprintKey, 512 * MiB, rootDir)
    const handle = await driveUntilResolved(acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => 13 * GiB)))
    expect(handle.footprintBytes).toBe(512 * MiB)
    await handle.release()

    const emptyRoot = home()
    let available = 13 * GiB
    const onWaiting = vi.fn()
    const promise = acquireQualityGateAdmission(keyed, memDeps(emptyRoot, 1, () => available, { onWaiting }))
    const settled = settledFlag(promise)
    await drive(() => onWaiting.mock.calls.length > 0)
    expect(settled()).toBe(false)
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'memory', footprintBytes: 2.5 * GiB }))
    available = 20 * GiB
    await (await driveUntilResolved(promise)).release()
  })

  it('falls back to slot and CPU rules when memory is unreadable', async () => {
    for (const sampleMemory of [async () => null, async () => { throw new Error('no /proc/meminfo') }]) {
      const rootDir = home()
      const handle = await driveUntilResolved(acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => 0, { sampleMemory })))
      expect(handle.footprintBytes).toBe(2.5 * GiB)
      await handle.release()
    }
  })

  it('runs a gate alone while available memory is unknown (PAN-7076)', async () => {
    const rootDir = home()
    writeOtherOwner(rootDir, {})
    let otherRuns = true
    const promise = acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => 0, {
      slots: 2, sampleMemory: async () => 'unknown', isProcessAlive: (pid) => pid === process.pid || (pid === OTHER_PID && otherRuns),
    }))
    const settled = settledFlag(promise)
    for (let i = 0; i < 20; i++) await turn()
    expect(settled()).toBe(false) // a slot is free, but another gate is running
    otherRuns = false
    await (await driveUntilResolved(promise)).release()
  })

  it('counts nothing for an old-version owner without footprintBytes', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 1))
    // 15 - 0 - 2.5 = 12.5 >= 12: admitted only if the old owner reserves 0.
    const handle = await driveUntilResolved(acquireQualityGateAdmission(
      keyed,
      memDeps(rootDir, 1, () => 15 * GiB, { slots: 2, isProcessAlive: otherAlive }),
    ))
    expect(handle.slot).toBe(1)
    await handle.release()
  })

  it('subtracts an owner\'s growth above its baseline, unless it reserves fully', async () => {
    const cases = [
      { fields: { footprintBytes: 2.5 * GiB, rssBaselineBytes: 1 * GiB }, treeRss: 1.1 * GiB, reserved: 2.4 * GiB },
      { fields: { footprintBytes: 2.5 * GiB, rssBaselineBytes: 1 * GiB, fullReservation: true }, treeRss: 3 * GiB, reserved: 2.5 * GiB },
    ]
    for (const { fields, treeRss, reserved } of cases) {
      const rootDir = home()
      writeOtherOwner(rootDir, fields)
      const onWaiting = vi.fn()
      const promise = acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => 16 * GiB, {
        slots: 2,
        isProcessAlive: otherAlive,
        readTreeRssBytes: async (pid) => (pid === OTHER_PID ? treeRss : 100 * MiB),
        onWaiting,
      }))
      const settled = settledFlag(promise)
      await drive(() => onWaiting.mock.calls.length > 0)
      expect(settled()).toBe(false)
      const reason = onWaiting.mock.calls[0]![0]
      expect(reason.kind).toBe('memory')
      expect(reason.reservationsBytes).toBeCloseTo(reserved, 0)

      unlinkSync(join(rootDir, 'owner.json'))
      await (await driveUntilResolved(promise)).release()
    }
  })

  async function driveUntilRejected(promise: Promise<unknown>): Promise<unknown> {
    let error: unknown
    let done = false
    promise.then(() => { done = true }, (reason: unknown) => { error = reason; done = true })
    await driveUntil(() => done)
    return error
  }

  it('re-checks memory after the settle and gives the slot back when it dropped', async () => {
    const rootDir = home()
    let reads = 0
    let recovered = false
    const onWaiting = vi.fn()
    const promise = acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => {
      reads++
      return reads === 1 || recovered ? 20 * GiB : 13 * GiB
    }, { onWaiting }))
    const settled = settledFlag(promise)

    await drive(() => reads > 2)
    expect(reads).toBeGreaterThan(2)
    expect(settled()).toBe(false)
    expect(ownerFiles(rootDir)).toEqual([])
    expect(readdirSync(rootDir).filter((entry) => entry.startsWith('waiter-'))).toHaveLength(1)
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'memory', memAvailableBytes: 13 * GiB }))

    recovered = true
    await (await driveUntilResolved(promise)).release()
  })

  it('times out with lastWaitReason memory when memory never recovers', async () => {
    const rootDir = home()
    let clock = 0
    const error = await driveUntilRejected(acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => {
      clock += 1_000
      return 13 * GiB
    }, { now: () => clock, maxWaitMs: 5_000 })))

    expect(error).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    expect(error).toMatchObject({ lastWaitReason: 'memory', lastMemory: { memAvailableBytes: 13 * GiB } })
    expect(readdirSync(rootDir).filter((entry) => entry.startsWith('waiter-'))).toEqual([])
  })

  it('times out with lastWaitReason cpu when CPU never recovers', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, 0))
    let clock = 0
    const error = await driveUntilRejected(acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => 64 * GiB, {
      now: () => clock,
      slots: 2,
      staleMs: 60_000,
      maxWaitMs: 5_000,
      samplePressure: async () => {
        clock += 1_000
        return high
      },
    })))

    expect(error).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    expect(error).toMatchObject({ lastWaitReason: 'cpu', lastMemory: undefined })
  })

  it('records a peak that the next acquire for the same key uses', async () => {
    const rootDir = home()
    const handle = await driveUntilResolved(acquireQualityGateAdmission(keyed, memDeps(rootDir, 1, () => 64 * GiB)))
    await handle.recordPeak(3 * GiB)
    expect(readdirSync(join(rootDir, 'footprints')).filter((entry) => !entry.startsWith('.tmp-'))).toHaveLength(1)
    await handle.release()

    const next = await driveUntilResolved(acquireQualityGateAdmission(keyed, memDeps(rootDir, 2, () => 64 * GiB)))
    expect(next.footprintBytes).toBe(3 * GiB)
    expect(JSON.parse(readFileSync(join(rootDir, 'owner.json'), 'utf8')).footprintBytes).toBe(3 * GiB)
    await next.release()

    const unkeyedRoot = home()
    const unkeyed = await driveUntilResolved(acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...deps(unkeyedRoot), now: () => 1 },
    ))
    await unkeyed.recordPeak(3 * GiB)
    expect(unkeyed.footprintBytes).toBe(0)
    expect(existsSync(join(unkeyedRoot, 'footprints'))).toBe(false)
    await unkeyed.release()
  })
})

async function driveUntilRejected(promise: Promise<unknown>): Promise<unknown> {
  let error: unknown
  let done = false
  promise.then(() => { done = true }, (reason: unknown) => { error = reason; done = true })
  await driveUntil(() => done)
  return error
}

describe('head-of-line fairness (PAN-5285)', () => {
  const GiB = 1024 ** 3
  const MiB = 1024 ** 2
  const OTHER_PID = 525_285
  const big = { workspacePath: '/tmp/big', gateName: 'vitest', attempt: 1, footprintKey: 'vitest:.:suite', issueId: 'PAN-1' }
  const small = { workspacePath: '/tmp/small', gateName: 'tsc', attempt: 1, footprintKey: 'tsc:small.json' }
  const otherAlive = (pid: number) => pid === process.pid || pid === OTHER_PID

  /** Shared clock, 64 GiB host, soft reserve 12 GiB, hard reserve 4 GiB, a 1 s bypass bound. */
  function fairDeps(
    rootDir: string,
    clock: () => number,
    available: () => number,
    extra: Partial<QualityGateAdmissionDeps> = {},
  ): QualityGateAdmissionDeps {
    return {
      ...deps(rootDir),
      now: clock,
      softReserveBytes: 12 * GiB,
      hardReserveBytes: 4 * GiB,
      headBypassMs: 1_000,
      sampleMemory: async () => ({ memAvailableBytes: available(), memTotalBytes: 64 * GiB }),
      readTreeRssBytes: async () => 100 * MiB,
      ...extra,
    }
  }

  function settledFlag(promise: Promise<unknown>): () => boolean {
    let settled = false
    promise.finally(() => { settled = true }).catch(() => undefined)
    return () => settled
  }

  /** The parsed waiter ticket for `gateName`, or undefined. */
  function waiterTicket(rootDir: string, gateName: string): Record<string, unknown> | undefined {
    for (const entry of readdirSync(rootDir).filter((name) => name.startsWith('waiter-') && name.endsWith('.json'))) {
      try {
        const ticket = JSON.parse(readFileSync(join(rootDir, entry), 'utf8'))
        if (ticket.gateName === gateName) return ticket
      } catch {
        // Mid-replace; the next drive step reads it again.
      }
    }
    return undefined
  }

  /** The memoryBlockedSince a waiter ticket for `gateName` recorded, or undefined. */
  function blockedSince(rootDir: string, gateName: string): number | undefined {
    const since = waiterTicket(rootDir, gateName)?.memoryBlockedSince
    return typeof since === 'number' ? since : undefined
  }

  /** The wait-reason kind a waiter ticket for `gateName` recorded, or undefined. */
  function waitKind(rootDir: string, gateName: string): string | undefined {
    const wait = waiterTicket(rootDir, gateName)?.wait as { reason?: { kind?: unknown } } | undefined
    return typeof wait?.reason?.kind === 'string' ? wait.reason.kind : undefined
  }

  /**
   * Attach a rejection handler now. CI retries a failed test once, and a failed
   * attempt that never reached its own handler would leave this acquire polling a
   * deleted root, which surfaces as an unhandled rejection. Assertions still see
   * the promise's real outcome.
   */
  function pending<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => undefined)
    return promise
  }

  async function seedPeaks(rootDir: string): Promise<void> {
    await recordGateFootprintPeak(big.footprintKey, 9 * GiB, rootDir)
    await recordGateFootprintPeak(small.footprintKey, 100 * MiB, rootDir)
  }

  it('a memory-blocked head lets a fitting second waiter in', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    let clock = 1
    const headPromise = acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 16 * GiB))
    const headSettled = settledFlag(headPromise)
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 2
    const second = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => 16 * GiB)))

    expect(headSettled()).toBe(false)
    expect(second.admittedAlone).toBe(false)
    expect(second.footprintBytes).toBe(100 * MiB)
    await second.release()

    // Past the bound with the slots empty, the head now starts alone.
    clock = 5_000
    const head = await driveUntilResolved(headPromise)
    expect(head.admittedAlone).toBe(true)
    await head.release()
  })

  it('keeps FIFO when the waiter ahead would fit', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 0)) // The CPU rule applies beside a running gate.
    let pressured = true
    const cpu = { slots: 2, isProcessAlive: otherAlive, samplePressure: async () => (pressured ? high : low) }
    const onWaiting = vi.fn()
    const onFirstWaiting = vi.fn()
    const firstPromise = pending(acquireQualityGateAdmission(small, fairDeps(rootDir, () => 1, () => 16 * GiB, { ...cpu, onWaiting: onFirstWaiting })))
    await driveUntil(() => onFirstWaiting.mock.calls.some(([reason]) => reason.kind === 'cpu'))
    const secondPromise = acquireQualityGateAdmission(small, fairDeps(rootDir, () => 2, () => 16 * GiB, { ...cpu, onWaiting }))
    const secondSettled = settledFlag(secondPromise)
    await drive(() => onWaiting.mock.calls.length > 0)

    // The first waiter fits memory and waits on CPU, so the second may not pass it.
    expect(secondSettled()).toBe(false)
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'queue', position: 1 }))
    pressured = false
    await (await driveUntilResolved(firstPromise)).release()
    await (await driveUntilResolved(secondPromise)).release()
  })

  it('admits an unfittable head alone once it is past the bound and the slots are empty', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 1))
    let clock = 1
    const onSecondWaiting = vi.fn()
    // staleMs well above the clock, so the held slot is not reclaimed as stale.
    const both = { slots: 2, isProcessAlive: otherAlive, staleMs: 60_000 }
    const headPromise = acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 16 * GiB, both))
    const headSettled = settledFlag(headPromise)
    // Advance the clock only once the head has recorded its memory block at t=1.
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 2_000
    const secondPromise = acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => 16 * GiB, { ...both, onWaiting: onSecondWaiting }))
    const secondSettled = settledFlag(secondPromise)
    await drive(() => onSecondWaiting.mock.calls.length > 0)

    // Past the bound, nobody passes the head while the held slot drains.
    expect(headSettled()).toBe(false)
    expect(secondSettled()).toBe(false)
    expect(onSecondWaiting).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'queue', headAlone: true, blocker: { gateName: 'vitest', issueId: 'PAN-1', workspacePath: '/tmp/big' },
    }))

    unlinkSync(join(rootDir, 'owner.json'))
    const head = await driveUntilResolved(headPromise)
    expect(head.admittedAlone).toBe(true)
    expect(head.footprintBytes).toBe(9 * GiB)
    expect(JSON.parse(readFileSync(join(rootDir, 'owner.json'), 'utf8'))).toMatchObject({ admittedAlone: true })
    await head.release()
    await (await driveUntilResolved(secondPromise)).release()
  })

  it('lets a fitting waiter pass a head that could not start alone even once the held slot drains (PAN-6448)', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 1))
    let clock = 1
    // Alone, even with the owner's 100 MiB given back, the 9 GiB head leaves 3.6 GiB, under the 4 GiB hard reserve.
    const available = () => 12.5 * GiB
    const both = { slots: 2, isProcessAlive: otherAlive, staleMs: 60_000 }
    const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, { ...both, maxWaitMs: 60_000 })))
    const headSettled = settledFlag(headPromise)
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 5_000

    const onWaiting = vi.fn()
    const second = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, available, { ...both, onWaiting })))
    expect(headSettled()).toBe(false)
    expect(second.admittedAlone).toBe(false)
    expect(onWaiting).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'queue', headAlone: true }))
    await second.release()

    // The hopeless head still waits out its own timeout (D2: no early refusal).
    clock = 70_000
    expect(await driveUntilRejected(headPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
  })

  it('still holds waiters behind a head that fits once the held slot drains (PAN-6448)', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 1))
    let clock = 1
    let available = 12.5 * GiB
    // The owner's 2 GiB comes back on exit: 12.5 + 2 - 9 = 5.5 GiB stays above the 4 GiB hard reserve.
    const both = {
      slots: 2,
      isProcessAlive: otherAlive,
      staleMs: 60_000,
      readTreeRssBytes: async (pid: number) => (pid === OTHER_PID ? 2 * GiB : 100 * MiB),
    }
    const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => available, { ...both, maxWaitMs: 60_000 })))
    const headSettled = settledFlag(headPromise)
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 5_000

    const onWaiting = vi.fn()
    const secondPromise = pending(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => available, { ...both, onWaiting })))
    const secondSettled = settledFlag(secondPromise)
    await driveUntil(() => onWaiting.mock.calls.some(([reason]) => reason.kind === 'queue' && reason.headAlone === true))
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'queue', headAlone: true }))
    expect(headSettled()).toBe(false)
    expect(secondSettled()).toBe(false)

    unlinkSync(join(rootDir, 'owner.json'))
    available = 14.5 * GiB
    const head = await driveUntilResolved(headPromise)
    expect(head.admittedAlone).toBe(true)
    await head.release()
    await (await driveUntilResolved(secondPromise)).release()
  })

  it('lets a fitting waiter pass a head whose drain would rest on a container gate\'s unallocated reservation (PAN-6448)', async () => {
    const rootDir = home()
    await recordGateFootprintPeak(big.footprintKey, 11 * GiB, rootDir)
    await recordGateFootprintPeak(small.footprintKey, 100 * MiB, rootDir)
    writeFileSync(join(rootDir, 'owner.json'), JSON.stringify({
      ...JSON.parse(ownerJson(OTHER_PID, 1)), fullReservation: true, footprintBytes: 2 * GiB,
    }))
    let clock = 1
    // A footprint-based drain would give 14.5 + 2 - 11 = 5.5 GiB and hold the waiter; observed-only gives 3.5 GiB.
    const available = () => 14.5 * GiB
    const both = {
      slots: 2,
      isProcessAlive: otherAlive,
      staleMs: 60_000,
      readTreeRssBytes: async (pid: number) => (pid === OTHER_PID ? 2 * GiB : 100 * MiB),
    }
    const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, { ...both, maxWaitMs: 60_000 })))
    const headSettled = settledFlag(headPromise)
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 5_000

    // Soft rule: 14.5 - 2 (full reservation) - 0.1 = 12.4 GiB stays above the 12 GiB soft reserve.
    const second = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, available, both)))
    expect(headSettled()).toBe(false)
    expect(second.admittedAlone).toBe(false)
    await second.release()

    // The hopeless head still waits out its own timeout (D2: no early refusal).
    clock = 70_000
    expect(await driveUntilRejected(headPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
  })

  it('never admits a head alone below the hard reserve, and lets smaller gates pass it instead', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    let clock = 1
    // Alone, the 9 GiB head would leave 3.5 GiB, under the 4 GiB hard reserve.
    const available = () => 12.5 * GiB
    // Two slots, so the head only ever waits on memory, never on the slot the second gate holds.
    const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, { maxWaitMs: 10_000, slots: 2 })))
    // The head records its memory block at t=1, so at t=5000 it is past the 1 s bound.
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 5_000

    const second = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, available, { slots: 2 })))
    expect(second.admittedAlone).toBe(false)
    await second.release()

    clock = 20_000
    expect(await driveUntilRejected(headPromise)).toMatchObject({ lastWaitReason: 'memory' })
  })

  it('counts the bound from the head\'s first memory block, not from when it queued', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 1))
    let clock = 1
    const held = { isProcessAlive: otherAlive, staleMs: 600_000 }
    const headPromise = acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 16 * GiB, held))
    const headSettled = settledFlag(headPromise)
    // Queued at t=1 and waiting on the held slot, not on memory.
    await driveUntil(() => waitKind(rootDir, 'vitest') === 'slots')
    // Long past the bound in queue age, but it has waited on the slot, not on memory.
    clock = 10_000
    unlinkSync(join(rootDir, 'owner.json'))
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 10_000)
    expect(headSettled()).toBe(false)

    clock = 10_500
    const second = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => 16 * GiB, held)))
    expect(headSettled()).toBe(false)
    await second.release()

    clock = 12_000
    const head = await driveUntilResolved(headPromise)
    expect(head.admittedAlone).toBe(true)
    await head.release()
  })

  it('passes an older-version head that looks as if it fits but stays queued past the grace', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    // Froze 3 GiB under a 14 GiB reserve: by today's 12 GiB reserve it fits, yet it never starts.
    writeFileSync(join(rootDir, 'waiter-0000000000000000-0000525285-000000.json'), JSON.stringify({
      ...big, ticketId: '0000000000000000-0000525285-000000', pid: OTHER_PID, createdAt: 0, footprintBytes: 3 * GiB,
    }))
    let clock = 1
    const onWaiting = vi.fn()
    const promise = acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => 16 * GiB, { isProcessAlive: otherAlive, onWaiting }))
    const settled = settledFlag(promise)
    // The grace starts at t=1, at the first queue check, which reports `queue`.
    await driveUntil(() => onWaiting.mock.calls.some(([reason]) => reason.kind === 'queue'))
    expect(settled()).toBe(false)

    clock = 40_000
    await (await driveUntilResolved(promise)).release()
  })

  it('clamps the alone footprint against the hard reserve, not the soft reserve', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    let clock = 1
    // 16 GiB host: a soft-reserve clamp would cut the 9 GiB estimate to 4 GiB and pass 10 - 4 >= 4.
    let reads = 0
    const promise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 10 * GiB, {
      maxWaitMs: 10_000,
      sampleMemory: async () => {
        reads++
        return { memAvailableBytes: 10 * GiB, memTotalBytes: 16 * GiB }
      },
    })))
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 5_000
    // Two more reads: a whole poll pass ran past the bound and still did not start alone.
    const readsAtBound = reads
    await driveUntil(() => reads >= readsAtBound + 2)
    expect(readdirSync(rootDir).filter((entry) => entry === 'owner.json')).toEqual([])

    clock = 20_000
    expect(await driveUntilRejected(promise)).toMatchObject({ lastWaitReason: 'memory' })
  })

  it('gives an alone slot back when memory drops below the hard reserve during the settle', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    let clock = 1
    let dropWhileHeld = true
    let droppedOnce = false
    const sampleMemory = async () => {
      const held = existsSync(join(rootDir, 'owner.json'))
      if (held && dropWhileHeld) droppedOnce = true
      // While it holds the slot, MemAvailable falls to 12 GiB: 12 - 9 = 3 GiB, under the 4 GiB hard reserve.
      return { memAvailableBytes: held && dropWhileHeld ? 12 * GiB : 16 * GiB, memTotalBytes: 64 * GiB }
    }
    const promise = acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 16 * GiB, { sampleMemory }))
    const settled = settledFlag(promise)
    await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
    clock = 5_000
    // The settle re-check saw the drop and gave the slot back.
    await driveUntil(() => droppedOnce && !existsSync(join(rootDir, 'owner.json')))
    expect(settled()).toBe(false)

    dropWhileHeld = false
    const handle = await driveUntilResolved(promise)
    expect(handle.admittedAlone).toBe(true)
    await handle.release()
  })

  it('passes an older-version head that froze a huge estimate, even past the bound', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    writeFileSync(join(rootDir, 'waiter-0000000000000000-0000525285-000000.json'), JSON.stringify({
      ...big, ticketId: '0000000000000000-0000525285-000000', pid: OTHER_PID, createdAt: 0, footprintBytes: 9 * GiB,
    }))
    const handle = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => 60_000, () => 16 * GiB, {
      isProcessAlive: otherAlive,
    })))
    expect(handle.admittedAlone).toBe(false)
    await handle.release()
  })

  it('re-reads the estimate every poll, so a corrected footprint unblocks a queued waiter', async () => {
    const rootDir = home()
    let estimate = 9 * GiB
    const onWaiting = vi.fn()
    const promise = acquireQualityGateAdmission(big, fairDeps(rootDir, () => 1, () => 16 * GiB, {
      readFootprintEstimate: async () => estimate,
      onWaiting,
    }))
    const settled = settledFlag(promise)
    // The 9 GiB estimate blocked it on memory.
    await driveUntil(() => onWaiting.mock.calls.some(([reason]) => reason.kind === 'memory'))
    expect(settled()).toBe(false)

    estimate = 1 * GiB
    const handle = await driveUntilResolved(promise)
    expect(handle.footprintBytes).toBe(1 * GiB)
    expect(handle.admittedAlone).toBe(false)
    await handle.release()
  })

  it('re-reads the soft reserve every poll, so a lowered reserve unblocks a queued waiter', async () => {
    const rootDir = home()
    const mid = { ...small, footprintKey: 'tsc:mid.json' }
    await recordGateFootprintPeak(mid.footprintKey, 5 * GiB, rootDir)
    writeConfig({ governor_soft_reserve_gb: 12, governor_hard_reserve_gb: 4 })
    // Config-resolved reserves: no softReserveBytes or hardReserveBytes in deps.
    const { softReserveBytes: _soft, hardReserveBytes: _hard, ...configured } = fairDeps(rootDir, () => 1, () => 16 * GiB)
    const onWaiting = vi.fn()
    const promise = acquireQualityGateAdmission(mid, { ...configured, onWaiting })
    const settled = settledFlag(promise)
    await drive(() => onWaiting.mock.calls.length > 0)
    // 16 - 5 = 11 GiB is under the 12 GiB reserve.
    expect(settled()).toBe(false)
    expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'memory', softReserveBytes: 12 * GiB }))

    writeConfig({ governor_soft_reserve_gb: 10, governor_hard_reserve_gb: 4 })
    await (await driveUntilResolved(promise)).release()
  })

  it('writes the wait reason into the ticket for status readers', async () => {
    const rootDir = home()
    await seedPeaks(rootDir)
    let clock = 1
    const promise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 16 * GiB, {
      maxWaitMs: 500, headBypassMs: 60_000,
    })))
    await driveUntil(() => waiterTicket(rootDir, 'vitest')?.wait !== undefined)

    const { waiters } = await readQualityGateQueue({ rootDir, slots: 1, isProcessAlive: (pid) => pid === process.pid })
    expect(waiters).toHaveLength(1)
    expect(waiters[0]).toMatchObject({
      gateName: 'vitest',
      issueId: 'PAN-1',
      footprintBytes: 9 * GiB,
      wait: { since: 1, reason: { kind: 'memory', footprintBytes: 9 * GiB, softReserveBytes: 12 * GiB } },
    })

    clock = 1_000
    await driveUntilRejected(promise)
  })

  describe('effective head behind a hopeless head (PAN-6448)', () => {
    const mid = { workspacePath: '/tmp/mid', gateName: 'tsc', attempt: 1, footprintKey: 'tsc:mid.json' }

    async function seedMid(rootDir: string): Promise<void> {
      await recordGateFootprintPeak(big.footprintKey, 9 * GiB, rootDir)
      await recordGateFootprintPeak(mid.footprintKey, 2 * GiB, rootDir)
    }

    /** A running gate that keeps the CPU rule in force. */
    function hold(rootDir: string): void {
      writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 0))
    }

    it('admits the waiter behind a hopeless head alone once its own memory block outlasts the bound', async () => {
      const rootDir = home()
      await seedMid(rootDir)
      let clock = 1
      // Alone, the 9 GiB head leaves 3.5 GiB, under the 4 GiB hard reserve, with nothing to drain: hopeless.
      const available = () => 12.5 * GiB
      const opts = { slots: 2, maxWaitMs: 600_000 }
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, opts)))
      const headSettled = settledFlag(headPromise)
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
      clock = 2
      // 12.5 - 2 = 10.5 GiB fails the 12 GiB soft reserve but leaves the 4 GiB hard reserve free.
      const midPromise = pending(acquireQualityGateAdmission(mid, fairDeps(rootDir, () => clock, available, opts)))
      await driveUntil(() => blockedSince(rootDir, 'tsc') === 2)
      clock = 5_000

      const second = await driveUntilResolved(midPromise)
      expect(headSettled()).toBe(false)
      expect(second.admittedAlone).toBe(true)
      await second.release()

      clock = 700_000
      expect(await driveUntilRejected(headPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    })

    it('runs the CPU clock for the waiter behind a hopeless head', async () => {
      const rootDir = home()
      hold(rootDir)
      await seedPeaks(rootDir)
      let clock = 1
      const available = () => 12.5 * GiB
      const opts = { slots: 2, maxWaitMs: 600_000, isProcessAlive: otherAlive, staleMs: 600_000, cpuBypassMs: 1_000, samplePressure: vi.fn(async () => high) }
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, opts)))
      const headSettled = settledFlag(headPromise)
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
      clock = 2
      const smallPromise = pending(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, available, opts)))
      await driveUntil(() => waiterTicket(rootDir, 'tsc')?.cpuBlockedSince === 2)
      clock = 5_000

      const second = await driveUntilResolved(smallPromise)
      expect(headSettled()).toBe(false)
      expect(second.cpuBypassed).toBe(true)
      await second.release()

      clock = 700_000
      expect(await driveUntilRejected(headPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    })

    it('gives the next effective head its own full CPU bound (PAN-7382)', async () => {
      const rootDir = home()
      hold(rootDir)
      await seedPeaks(rootDir)
      let clock = 1
      let pressured = true
      const samplePressure = vi.fn(async () => (pressured ? high : low))
      const available = () => 12.5 * GiB
      const opts = { slots: 2, maxWaitMs: 600_000, isProcessAlive: otherAlive, staleMs: 600_000, cpuBypassMs: 1_000, samplePressure }
      // Memory-blocked from its first poll, the hopeless head never samples CPU and never starts a CPU clock.
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, opts)))
      const headSettled = settledFlag(headPromise)
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
      clock = 2
      const smallPromise = pending(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, available, opts)))
      await driveUntil(() => waiterTicket(rootDir, 'tsc')?.cpuBlockedSince === 2)
      expect(waiterTicket(rootDir, 'vitest')?.cpuBlockedSince).toBeUndefined()

      pressured = false
      const second = await driveUntilResolved(smallPromise)
      expect(second.cpuBypassed).toBe(false)
      await second.release()

      // The next one counts from its own first block, not from time 2.
      pressured = true
      clock = 10_000
      const third = { workspacePath: '/tmp/third', gateName: 'third', attempt: 1, footprintKey: small.footprintKey }
      const thirdPromise = pending(acquireQualityGateAdmission(third, fairDeps(rootDir, () => clock, available, opts)))
      const thirdSettled = settledFlag(thirdPromise)
      await driveUntil(() => waiterTicket(rootDir, 'third')?.cpuBlockedSince === 10_000)
      const samples = samplePressure.mock.calls.length
      await drive(() => samplePressure.mock.calls.length >= samples + 3)
      expect(thirdSettled()).toBe(false)

      clock = 11_500
      const thirdHandle = await driveUntilResolved(thirdPromise)
      expect(thirdHandle.cpuBypassed).toBe(true)
      expect(headSettled()).toBe(false)
      await thirdHandle.release()

      clock = 700_000
      expect(await driveUntilRejected(headPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    })

    it('drops the effective head\'s memory clock once the waiter ahead stops being hopeless', async () => {
      const rootDir = home()
      await seedMid(rootDir)
      let clock = 1
      let available = 12.5 * GiB
      const opts = { slots: 2, maxWaitMs: 600_000 }
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => available, opts)))
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
      clock = 2
      const midPromise = pending(acquireQualityGateAdmission(mid, fairDeps(rootDir, () => clock, () => available, opts)))
      await driveUntil(() => blockedSince(rootDir, 'tsc') === 2)

      // 13.5 - 9 = 4.5 GiB: the head now fits alone, so it is no longer hopeless and the waiter is not the head.
      available = 13.5 * GiB
      await driveUntil(() => {
        const ticket = waiterTicket(rootDir, 'tsc')
        return ticket !== undefined && ticket.memoryBlockedSince === undefined
      })

      // Past the bound with the slots empty, the real head starts alone.
      clock = 5_000
      const head = await driveUntilResolved(headPromise)
      expect(head.admittedAlone).toBe(true)
      await head.release()

      // The waiter is the head now and starts its own memory clock.
      await driveUntil(() => blockedSince(rootDir, 'tsc') !== undefined)
      clock = 10_000
      const second = await driveUntilResolved(midPromise)
      expect(second.admittedAlone).toBe(true)
      await second.release()
    })

    it('times a hopeless head out on memory even when passers hold both slots at its last poll', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      let clock = 1
      const available = () => 12.5 * GiB
      let headPolls = 0
      const headAlive = (pid: number) => {
        headPolls++
        return pid === process.pid
      }
      const opts = { slots: 2, staleMs: 600_000 }
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, {
        ...opts, maxWaitMs: 60_000, isProcessAlive: headAlive,
      })))
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
      clock = 5_000
      const first = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, available, opts)))
      const second = await driveUntilResolved(acquireQualityGateAdmission(
        { ...small, gateName: 'tsc-2' }, fairDeps(rootDir, () => clock, available, opts),
      ))
      // The head now polls against full slots, so its last wait before the timeout is `slots`.
      const pollsBefore = headPolls
      await driveUntil(() => headPolls >= pollsBefore + 6)

      clock = 70_000
      const error = await driveUntilRejected(headPromise)
      expect(error).toBeInstanceOf(QualityGateAdmissionTimeoutError)
      expect(error).toMatchObject({ lastWaitReason: 'memory', lastMemory: expect.objectContaining({ kind: 'memory' }) })
      await first.release()
      await second.release()
    })

    it('drops an effective head\'s CPU clock once it loses the role', async () => {
      const rootDir = home()
      hold(rootDir)
      await seedPeaks(rootDir)
      let clock = 1
      let pressured = true
      let available = 12.5 * GiB
      const opts = { slots: 2, maxWaitMs: 600_000, isProcessAlive: otherAlive, staleMs: 600_000, cpuBypassMs: 1_000, samplePressure: vi.fn(async () => (pressured ? high : low)) }
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => available, opts)))
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1)
      clock = 2
      const smallPromise = pending(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => available, opts)))
      await driveUntil(() => waiterTicket(rootDir, 'tsc')?.cpuBlockedSince === 2)

      // 13.5 - 9 = 4.5 GiB: the head fits alone, so the waiter behind it is no longer the head.
      available = 13.5 * GiB
      await driveUntil(() => {
        const ticket = waiterTicket(rootDir, 'tsc')
        return ticket !== undefined && ticket.cpuBlockedSince === undefined
      })

      pressured = false
      await (await driveUntilResolved(smallPromise)).release()
      unlinkSync(join(rootDir, 'owner.json'))
      clock = 5_000
      const head = await driveUntilResolved(headPromise)
      expect(head.admittedAlone).toBe(true)
      await head.release()
    })

    it('keeps FIFO behind a legacy memory-blocked peer: the waiter behind it is not the effective head', async () => {
      const rootDir = home()
      await seedMid(rootDir)
      // An older-checkout ticket: no admissionVersion, a frozen 9 GiB estimate, never hopeless (D7).
      writeFileSync(join(rootDir, 'waiter-0000000000000000-0000525285-000000.json'), JSON.stringify({
        ...big, ticketId: '0000000000000000-0000525285-000000', pid: OTHER_PID, createdAt: 0, footprintBytes: 9 * GiB,
      }))
      let clock = 1
      const available = () => 12.5 * GiB
      const onWaiting = vi.fn()
      let reads = 0
      const sampleMemory = async () => {
        reads++
        return { memAvailableBytes: available(), memTotalBytes: 64 * GiB }
      }
      const opts = { slots: 2, maxWaitMs: 10_000, isProcessAlive: otherAlive, sampleMemory, onWaiting }
      const midPromise = pending(acquireQualityGateAdmission(mid, fairDeps(rootDir, () => clock, available, opts)))
      await driveUntil(() => onWaiting.mock.calls.some(([reason]) => reason.kind === 'memory'))
      // Several more polls, well past the bound: it never starts a memory clock behind the older peer.
      const readsBefore = reads
      clock = 5_000
      await driveUntil(() => reads >= readsBefore + 3)
      expect(blockedSince(rootDir, 'tsc')).toBeUndefined()
      expect(waiterTicket(rootDir, 'tsc')).toBeDefined()

      clock = 20_000
      expect(await driveUntilRejected(midPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    })
  })

  describe('memory block per queue (PAN-7146)', () => {
    const second = { ...big, gateName: 'second', issueId: 'PAN-2' }
    const third = { ...big, gateName: 'third', issueId: 'PAN-3' }

    /** The queue's memory marker `since`, or undefined when absent. */
    function memoryMarker(rootDir: string): number | undefined {
      try {
        const since = JSON.parse(readFileSync(join(rootDir, QUEUE_MEMORY_MARKER_FILE), 'utf8')).since
        return typeof since === 'number' ? since : undefined
      } catch {
        return undefined
      }
    }

    function writeMemoryMarker(rootDir: string, since: number): void {
      writeFileSync(join(rootDir, QUEUE_MEMORY_MARKER_FILE), JSON.stringify({ since }))
    }

    /**
     * deps() plus a counter of this waiter's own polls: a blocked poll ends in one sleep. Memory
     * reads do not count them, because only the queue's judge measures (PAN-7218) and any waiter
     * can be the judge.
     */
    function counted(rootDir: string, clock: () => number, available: () => number, extra: Partial<QualityGateAdmissionDeps> = {}) {
      const sleep = vi.fn((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))) // wall-clock-ok: poll delay on fake timers
      return { sleep, deps: fairDeps(rootDir, clock, available, { slots: 2, ...extra, sleep }) }
    }

    async function morePolls(sleep: { mock: { calls: unknown[] } }): Promise<void> {
      const before = sleep.mock.calls.length
      await driveUntil(() => sleep.mock.calls.length >= before + 3)
    }

    it('replays the incident: memory-blocked heads start alone back to back, one at a time, after one bound', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      let clock = 1
      const available = () => 16 * GiB
      const firstDeps = counted(rootDir, () => clock, available)
      const firstPromise = pending(acquireQualityGateAdmission(big, firstDeps.deps))
      const firstSettled = settledFlag(firstPromise)
      await driveUntil(() => blockedSince(rootDir, 'vitest') === 1 && memoryMarker(rootDir) === 1)
      const secondDeps = counted(rootDir, () => clock, available)
      const secondPromise = pending(acquireQualityGateAdmission(second, secondDeps.deps))
      const secondSettled = settledFlag(secondPromise)
      const thirdPromise = pending(acquireQualityGateAdmission(third, counted(rootDir, () => clock, available).deps))
      const thirdSettled = settledFlag(thirdPromise)

      // The first head keeps its full bound.
      clock = 900
      await morePolls(firstDeps.sleep)
      expect(firstSettled()).toBe(false)

      clock = 2_000
      const first = await driveUntilResolved(firstPromise)
      expect(first.admittedAlone).toBe(true)

      // The second head's own clock starts now, and it never joins the gate that runs alone.
      await driveUntil(() => blockedSince(rootDir, 'second') === 2_000)
      await morePolls(secondDeps.sleep)
      expect(secondSettled()).toBe(false)
      expect(existsSync(join(rootDir, 'slot-1.json'))).toBe(false)
      expect(memoryMarker(rootDir)).toBe(1)

      // The clock stays at 2000: each next head starts without a bound of its own.
      await first.release()
      const next = await driveUntilResolved(secondPromise)
      expect(next.admittedAlone).toBe(true)
      expect(thirdSettled()).toBe(false)
      await next.release()
      const last = await driveUntilResolved(thirdPromise)
      expect(last.admittedAlone).toBe(true)
      expect(memoryMarker(rootDir)).toBe(1)
      await last.release()
    })

    it('never starts a head below the hard reserve during an episode, and starts it once it fits alone', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      writeMemoryMarker(rootDir, 1)
      // Alone, the 9 GiB head would leave 3.5 GiB, under the 4 GiB hard reserve.
      let available = 12.5 * GiB
      const head = counted(rootDir, () => 50_000, () => available)
      const headPromise = pending(acquireQualityGateAdmission(big, head.deps))
      const headSettled = settledFlag(headPromise)
      await morePolls(head.sleep)
      expect(headSettled()).toBe(false)
      expect(existsSync(join(rootDir, 'owner.json'))).toBe(false)

      available = 13.5 * GiB
      const handle = await driveUntilResolved(headPromise)
      expect(handle.admittedAlone).toBe(true)
      await handle.release()
    })

    it('a head admitted above the soft reserve ends the episode, so the next blocked head waits the full bound', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      writeMemoryMarker(rootDir, 1)
      let clock = 50_000
      let available = 30 * GiB
      const fits = await driveUntilResolved(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => available)))
      expect(fits.admittedAlone).toBe(false)
      expect(existsSync(join(rootDir, QUEUE_MEMORY_MARKER_FILE))).toBe(false)
      await fits.release()

      available = 16 * GiB
      const next = counted(rootDir, () => clock, () => available)
      const nextPromise = pending(acquireQualityGateAdmission(second, next.deps))
      const nextSettled = settledFlag(nextPromise)
      await driveUntil(() => memoryMarker(rootDir) === 50_000)
      clock = 50_900
      await morePolls(next.sleep)
      expect(nextSettled()).toBe(false)

      clock = 51_100
      const handle = await driveUntilResolved(nextPromise)
      expect(handle.admittedAlone).toBe(true)
      await handle.release()
    })

    it('a gate that passes a memory-blocked head, or has no memory verdict, keeps the episode', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      let clock = 1
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => 16 * GiB)))
      await driveUntil(() => memoryMarker(rootDir) === 1)
      clock = 2
      const passer = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => clock, () => 16 * GiB)))
      expect(passer.admittedAlone).toBe(false)
      expect(memoryMarker(rootDir)).toBe(1)
      await passer.release()

      clock = 2_000
      await (await driveUntilResolved(headPromise)).release()
      const { footprintKey: _key, ...unkeyed } = small
      await (await driveUntilResolved(acquireQualityGateAdmission(unkeyed, fairDeps(rootDir, () => clock, () => 16 * GiB)))).release()
      expect(memoryMarker(rootDir)).toBe(1)
    })

    it('holds a fitting waiter behind a head that is due by the queue\'s clock, even before that head polls', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      writeMemoryMarker(rootDir, 1)
      // A current-version head that has not recorded its own block yet.
      const headTicket = join(rootDir, 'waiter-0000000000000000-0000525285-000000.json')
      writeFileSync(headTicket, JSON.stringify({
        ...big, ticketId: '0000000000000000-0000525285-000000', pid: OTHER_PID, createdAt: 0, footprintBytes: 9 * GiB, admissionVersion: 3,
      }))
      const onWaiting = vi.fn()
      const promise = pending(acquireQualityGateAdmission(small, fairDeps(rootDir, () => 5_000, () => 16 * GiB, {
        slots: 2, isProcessAlive: otherAlive, onWaiting,
      })))
      const settled = settledFlag(promise)
      await driveUntil(() => onWaiting.mock.calls.length > 0)
      expect(onWaiting).toHaveBeenCalledWith(expect.objectContaining({ kind: 'queue', headAlone: true }))
      expect(settled()).toBe(false)
      unlinkSync(headTicket)
      await (await driveUntilResolved(promise)).release()
    })

    it('judges an older-version head by its own clock only, because it never reads the marker', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      writeMemoryMarker(rootDir, 1)
      writeFileSync(join(rootDir, 'waiter-0000000000000000-0000525285-000000.json'), JSON.stringify({
        ...big, ticketId: '0000000000000000-0000525285-000000', pid: OTHER_PID, createdAt: 0, footprintBytes: 9 * GiB,
        admissionVersion: 2, memoryBlockedSince: 4_900,
      }))
      const passer = await driveUntilResolved(acquireQualityGateAdmission(small, fairDeps(rootDir, () => 5_000, () => 16 * GiB, {
        slots: 2, isProcessAlive: otherAlive,
      })))
      expect(passer.admittedAlone).toBe(false)
      expect(memoryMarker(rootDir)).toBe(1)
      await passer.release()
    })

    it('the effective head behind a hopeless head inherits the queue\'s clock (PAN-6448)', async () => {
      const rootDir = home()
      const mid = { workspacePath: '/tmp/mid', gateName: 'tsc', attempt: 1, footprintKey: 'tsc:mid.json' }
      await recordGateFootprintPeak(big.footprintKey, 9 * GiB, rootDir)
      await recordGateFootprintPeak(mid.footprintKey, 2 * GiB, rootDir)
      let clock = 1
      // The 9 GiB head can never start alone; the 2 GiB gates fail only the soft reserve.
      const available = () => 12.5 * GiB
      const headPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, available, { slots: 2, maxWaitMs: 600_000 })))
      const headSettled = settledFlag(headPromise)
      await driveUntil(() => memoryMarker(rootDir) === 1)
      clock = 5_000
      for (const gateName of ['mid-1', 'mid-2']) {
        const handle = await driveUntilResolved(acquireQualityGateAdmission({ ...mid, gateName }, fairDeps(rootDir, () => clock, available, { slots: 2 })))
        expect(handle.admittedAlone).toBe(true)
        await handle.release()
      }
      expect(headSettled()).toBe(false)
      clock = 700_000
      expect(await driveUntilRejected(headPromise)).toBeInstanceOf(QualityGateAdmissionTimeoutError)
    })

    it('CPU pressure adds no second bound to a head that may run alone (PAN-7382)', async () => {
      const rootDir = home()
      await seedPeaks(rootDir)
      let clock = 1
      let available = 16 * GiB
      const cpu = { slots: 2, cpuBypassMs: 600_000, samplePressure: vi.fn(async () => high) }
      const firstPromise = pending(acquireQualityGateAdmission(big, fairDeps(rootDir, () => clock, () => available, cpu)))
      await driveUntil(() => memoryMarker(rootDir) === 1)

      clock = 2_000
      const first = await driveUntilResolved(firstPromise)
      expect(first).toMatchObject({ admittedAlone: true, cpuBypassed: false })
      await first.release()

      const next = await driveUntilResolved(acquireQualityGateAdmission(second, fairDeps(rootDir, () => clock, () => available, cpu)))
      expect(next).toMatchObject({ admittedAlone: true, cpuBypassed: false })
      await next.release()

      // Memory recovers while CPU stays pressured: the memory episode ends.
      available = 30 * GiB
      const last = await driveUntilResolved(acquireQualityGateAdmission(third, fairDeps(rootDir, () => clock, () => available, cpu)))
      expect(last).toMatchObject({ admittedAlone: false, cpuBypassed: false })
      expect(memoryMarker(rootDir)).toBeUndefined()
      expect(cpu.samplePressure).not.toHaveBeenCalled()
      await last.release()
    })
  })
})

describe('CPU pressure (PAN-5520, PAN-7382)', () => {
  const OTHER_PID = 515_151
  const request = { issueId: 'PAN-1', workspacePath: '/tmp/one', gateName: 'vitest', attempt: 1 }

  /** Lasting CPU pressure, two slots, a 1 s bound and an injected clock. */
  function cpuDeps(rootDir: string, clock: () => number, extra: Partial<QualityGateAdmissionDeps> = {}): QualityGateAdmissionDeps {
    return {
      ...deps(rootDir),
      now: clock,
      slots: 2,
      staleMs: 600_000,
      isProcessAlive: (pid) => pid === process.pid || pid === OTHER_PID,
      cpuBypassMs: 1_000,
      samplePressure: vi.fn(async () => high),
      ...extra,
    }
  }

  function hold(rootDir: string): void {
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(OTHER_PID, 0))
  }

  function settledFlag(promise: Promise<unknown>): () => boolean {
    let settled = false
    promise.then(() => { settled = true }, () => { settled = true })
    return () => settled
  }

  /** The cpuBlockedSince the waiter ticket recorded, or undefined. */
  function cpuBlockedSince(rootDir: string): number | undefined {
    for (const entry of readdirSync(rootDir).filter((name) => name.startsWith('waiter-') && name.endsWith('.json'))) {
      try {
        const since = JSON.parse(readFileSync(join(rootDir, entry), 'utf8')).cpuBlockedSince
        if (typeof since === 'number') return since
      } catch {
        // Mid-replace; the next drive step reads it again.
      }
    }
    return undefined
  }

  it('starts a gate at once under lasting pressure when none runs, without a CPU sample', async () => {
    const rootDir = home()
    const samplePressure = vi.fn(async () => high)
    const onWaiting = vi.fn()
    const handle = await driveUntilResolved(acquireQualityGateAdmission(request, cpuDeps(rootDir, () => 1, { samplePressure, onWaiting })))
    expect(handle).toMatchObject({ slot: 0, cpuBypassed: false, admittedAlone: false })
    expect(onWaiting).not.toHaveBeenCalled()
    expect(samplePressure).not.toHaveBeenCalled()
    await handle.release()
  })

  it('runs three queued gates one after another under pressure, never two at once before the bound', async () => {
    const rootDir = home()
    let clock = 0
    const samples = ['first', 'second', 'third'].map(() => vi.fn(async () => high))
    const promises = ['first', 'second', 'third'].map((gateName, index) => {
      clock++
      return acquireQualityGateAdmission({ ...request, gateName }, cpuDeps(rootDir, () => clock, { samplePressure: samples[index] }))
    })
    const settled = promises.map(settledFlag)
    for (const [index, promise] of promises.entries()) {
      const handle = await driveUntilResolved(promise)
      expect(handle).toMatchObject({ slot: 0, cpuBypassed: false })
      if (samples[index + 1]) {
        // The next head looks at the CPU several times and stays behind the running gate.
        const before = samples[index + 1]!.mock.calls.length
        await drive(() => samples[index + 1]!.mock.calls.length >= before + 3)
        expect(settled[index + 1]!()).toBe(false)
        expect(existsSync(join(rootDir, 'slot-1.json'))).toBe(false)
      }
      await handle.release()
    }
  })

  it('starts the head beside a running gate past the bound, and the next head waits the full bound again', async () => {
    const rootDir = home()
    hold(rootDir)
    let clock = 1
    const slots = 3
    const headPromise = acquireQualityGateAdmission(request, cpuDeps(rootDir, () => clock, { slots }))
    const headSettled = settledFlag(headPromise)
    await driveUntil(() => cpuBlockedSince(rootDir) === 1)
    clock = 1_001
    const samplePressure = vi.fn(async () => high)
    const nextPromise = acquireQualityGateAdmission({ ...request, gateName: 'tsc' }, cpuDeps(rootDir, () => clock, { slots, samplePressure }))
    const nextSettled = settledFlag(nextPromise)
    await drive(() => readdirSync(rootDir).filter((entry) => entry.startsWith('waiter-')).length === 2)
    expect(headSettled()).toBe(false)

    clock = 1_002
    const head = await driveUntilResolved(headPromise)
    expect(head).toMatchObject({ slot: 1, cpuBypassed: true, admittedAlone: false })
    expect(JSON.parse(readFileSync(join(rootDir, 'slot-1.json'), 'utf8'))).toMatchObject({ cpuBypassed: true })

    await driveUntil(() => cpuBlockedSince(rootDir) === 1_002)
    clock = 2_002
    const samples = samplePressure.mock.calls.length
    await drive(() => samplePressure.mock.calls.length >= samples + 3)
    expect(nextSettled()).toBe(false)
    clock = 2_003
    const next = await driveUntilResolved(nextPromise)
    expect(next).toMatchObject({ slot: 2, cpuBypassed: true })
    await next.release()
    await head.release()
  })

  it('keeps the CPU clock when a later sample is low, so a flapping sample cannot hold the head', async () => {
    const rootDir = home()
    hold(rootDir)
    let clock = 1
    // Low before the settle, high after it: without the bound this head would loop for ever.
    let call = 0
    const samplePressure = vi.fn(async () => (call++ === 0 ? high : call % 2 === 0 ? low : high))
    const headPromise = acquireQualityGateAdmission(request, cpuDeps(rootDir, () => clock, { samplePressure }))
    await driveUntil(() => cpuBlockedSince(rootDir) === 1)
    await drive(() => samplePressure.mock.calls.length >= 6)
    expect(cpuBlockedSince(rootDir)).toBe(1)

    clock = 2_000
    const head = await driveUntilResolved(headPromise)
    expect(head.cpuBypassed).toBe(true)
    await head.release()
  })

  it('keeps the earlier of two gates that took a slot at the same time, and the later one gives its slot back', async () => {
    /** Another gate that saw no gate either takes slot 1 while this one settles. */
    const settleBeside = (rootDir: string, otherAcquiredAt: number, samplePressure: () => Promise<QualityGatePressureSample>) =>
      acquireQualityGateAdmission(request, cpuDeps(rootDir, () => 100, {
        samplePressure,
        sleep: async (ms) => {
          if (ms === 200) writeFileSync(join(rootDir, 'slot-1.json'), ownerJson(OTHER_PID, otherAcquiredAt))
          await new Promise((resolve) => setTimeout(resolve, ms)) // wall-clock-ok: fake timers drive this sleep
        },
      }))

    const samples = vi.fn(async () => high)
    const earlier = await driveUntilResolved(settleBeside(home(), 101, samples))
    expect(earlier.slot).toBe(0)
    expect(samples).not.toHaveBeenCalled()

    const rootDir = home()
    const laterPromise = settleBeside(rootDir, 99, samples)
    await driveUntil(() => cpuBlockedSince(rootDir) === 100)
    await driveUntil(() => !existsSync(join(rootDir, 'owner.json')))
    unlinkSync(join(rootDir, 'slot-1.json'))
    await earlier.release()
    // Alone again it starts; nothing took a slot before it.
    samples.mockResolvedValue(low)
    await (await driveUntilResolved(laterPromise)).release()
  })

  it('counts a slot file it cannot read yet as a running gate', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.json'), '{"ticketId":')
    const samplePressure = vi.fn(async () => high)
    const promise = acquireQualityGateAdmission(request, cpuDeps(rootDir, () => 1, { samplePressure }))
    await driveUntil(() => cpuBlockedSince(rootDir) === 1)
    unlinkSync(join(rootDir, 'owner.json'))
    await (await driveUntilResolved(promise)).release()
  })

  it('learns from recorded runs that a gate is short, and forgets it after a long run', async () => {
    const rootDir = home()
    let clock = 1
    const run = async (ranMs: number): Promise<boolean> => {
      const handle = await driveUntilResolved(acquireQualityGateAdmission(
        { ...request, footprintKey: 'vitest:.:named' },
        cpuDeps(rootDir, () => clock),
      ))
      const { short } = JSON.parse(readFileSync(join(rootDir, 'owner.json'), 'utf8'))
      clock += ranMs
      await handle.recordPeak(1024 ** 3)
      await handle.release()
      return short === true
    }
    const wasShort: boolean[] = []
    for (const ranMs of [7_000, 7_000, 7_000, 30_000, 7_000]) wasShort.push(await run(ranMs))
    expect(wasShort).toEqual([false, false, false, true, false])
  })

  describe('settings from config', () => {
    it('samples pressure against the configured threshold', async () => {
      writeConfig({ quality_gate_psi_start_avg10: 40, quality_gate_cpu_bypass_minutes: 3 })
      const rootDir = home()
      hold(rootDir)
      const { psiStartAvg10: _psi, cpuBypassMs: _bypass, ...rest } = deps(rootDir)
      const samplePressure = vi.fn(async () => low)
      const handle = await driveUntilResolved(acquireQualityGateAdmission(request, {
        ...rest, slots: 2, now: () => 1, isProcessAlive: () => true, samplePressure,
      }))
      expect(samplePressure).toHaveBeenCalledWith(40)
      await handle.release()
    })
  })
})

describe('readQualityGateQueue (PAN-5283)', () => {
  function waiterJson(ticketId: string, pid: number, createdAt: number, extra: Record<string, unknown> = {}): string {
    return JSON.stringify({ ticketId, pid, createdAt, workspacePath: `/ws/${ticketId}`, gateName: 'vitest', attempt: 1, ...extra })
  }

  it('readQualityGateQueue lists live waiters oldest first', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'waiter-b.json'), waiterJson('b', process.pid, 200, { issueId: 'PAN-2', footprintBytes: 1024 }))
    writeFileSync(join(rootDir, 'waiter-a.json'), waiterJson('a', process.pid, 100))
    writeFileSync(join(rootDir, 'waiter-c.json'), waiterJson('c', process.pid, 150))
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, 50))
    const snapshot = await readQualityGateQueue({ rootDir, slots: 2, isProcessAlive: (pid) => pid === process.pid, now: () => 60, staleMs: 1_000 })
    expect(snapshot.slots).toBe(2)
    expect(snapshot.owners).toEqual([{
      workspacePath: '/tmp/owner', gateName: 'test', createdAt: 50, acquiredAt: 50, ticketId: `owner-${process.pid}`,
    }])
    expect(snapshot.waiters.map((waiter) => waiter.workspacePath)).toEqual(['/ws/a', '/ws/c', '/ws/b'])
    expect(snapshot.waiters[2]).toMatchObject({ issueId: 'PAN-2', footprintBytes: 1024, createdAt: 200 })
  })

  it('readQualityGateQueue skips dead pids without deleting their files', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'waiter-dead.json'), waiterJson('dead', 999_999, 100))
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(999_999, 50))
    writeFileSync(join(rootDir, 'waiter-torn.json'), '{not json')
    const snapshot = await readQualityGateQueue({ rootDir, slots: 1, isProcessAlive: (pid) => pid === process.pid, now: () => 60 })
    expect(snapshot).toEqual({ slots: 1, owners: [], waiters: [] })
    expect(readdirSync(rootDir).sort()).toEqual(['owner.json', 'waiter-dead.json', 'waiter-torn.json'])
  })

  it('readQualityGateQueue returns an empty snapshot when the root is missing', async () => {
    const rootDir = join(home(), 'missing')
    expect(await readQualityGateQueue({ rootDir, slots: 3 })).toEqual({ slots: 3, owners: [], waiters: [] })
    expect(existsSync(rootDir)).toBe(false)
  })

  it('carries ticketId, footprintKey and memoryBlockedSince for a waiter (PAN-5621)', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'waiter-m.json'), waiterJson('m', process.pid, 100, {
      footprintKey: 'gate:typecheck:npm run typecheck', memoryBlockedSince: 1234,
    }))
    const snapshot = await readQualityGateQueue({ rootDir, slots: 1, isProcessAlive: (pid) => pid === process.pid })
    expect(snapshot.waiters).toEqual([{
      workspacePath: '/ws/m', gateName: 'vitest', createdAt: 100,
      ticketId: 'm', footprintKey: 'gate:typecheck:npm run typecheck', memoryBlockedSince: 1234,
    }])
  })

  it('reports readError for a root that is a regular file, with no readError on a missing root', async () => {
    const filePath = join(home(), 'not-a-dir')
    writeFileSync(filePath, 'x')
    const broken = await readQualityGateQueue({ rootDir: filePath, slots: 2 })
    expect(broken.owners).toEqual([])
    expect(broken.waiters).toEqual([])
    expect(typeof broken.readError).toBe('string')

    const missing = join(home(), 'missing')
    expect(await readQualityGateQueue({ rootDir: missing, slots: 2 })).toEqual({ slots: 2, owners: [], waiters: [] })
  })
})

describe('quality-gate last-admitted marker (PAN-5621)', () => {
  it('writes last-admitted.json on admission and readQualityGateQueue reports it', async () => {
    const rootDir = home()
    const handle = await driveUntilResolved(acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...deps(rootDir), now: () => 1 },
    ))
    const marker = JSON.parse(readFileSync(join(rootDir, 'last-admitted.json'), 'utf8')) as { at: number }
    expect(marker.at).toBe(Date.parse(handle.admittedAt))
    const snapshot = await readQualityGateQueue({ rootDir, slots: 1, isProcessAlive: (pid) => pid === process.pid })
    expect(snapshot.lastAdmittedAt).toBe(marker.at)
    await handle.release()
  })

  it('still admits when last-admitted.json is pre-created as a directory', async () => {
    const rootDir = home()
    mkdirSync(join(rootDir, 'last-admitted.json'))
    const handle = await driveUntilResolved(acquireQualityGateAdmission(
      { workspacePath: '/tmp/one', gateName: 'test', attempt: 1 },
      { ...deps(rootDir), now: () => 1 },
    ))
    expect(handle.slot).toBe(0)
    await handle.release()
  })
})

describe('sampleQualityGatePressure (PAN-4311)', () => {
  // Identical counters before and after the (skipped) 250 ms wait: 0% utilization.
  const idleCpus = Array.from({ length: 4 }, () => ({
    model: 'cpu', speed: 1, times: { user: 100, nice: 0, sys: 100, idle: 800, irq: 0 },
  }))
  const noWait = async () => undefined

  // PAN-5589: the before and after counters give `busy` utilization over the sample window.
  function cpusAt(busy: number) {
    const at = (user: number, idle: number) => Array.from({ length: 4 }, () => ({
      model: 'cpu', speed: 1, times: { user, nice: 0, sys: 0, idle, irq: 0 },
    }))
    osMocks.cpus.mockReturnValueOnce(at(0, 0)).mockReturnValueOnce(at(busy * 100, 100 - busy * 100))
  }

  beforeEach(() => {
    osMocks.cpus.mockReturnValue(idleCpus)
  })

  afterEach(async () => {
    const actual = await vi.importActual<typeof import('node:os')>('node:os')
    osMocks.cpus.mockImplementation(actual.cpus)
    osMocks.loadavg.mockImplementation(actual.loadavg)
  })

  it('is pressured when PSI some avg10 reaches 25 at 60 % utilization', async () => {
    cpusAt(0.6)
    osMocks.loadavg.mockReturnValue([0.4, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: 30, someAvg60: 10 }))

    expect(sample).toMatchObject({ loadPerCore: 0.1, psiSomeAvg10: 30, pressured: true })
    expect(sample.cpuUtilization).toBeCloseTo(0.6)
  })

  it('honors a configured PSI start threshold (PAN-5520)', async () => {
    osMocks.loadavg.mockReturnValue([0.4, 0, 0])
    const psi = async () => ({ someAvg10: 30, someAvg60: 10 })

    cpusAt(0.6)
    expect(await sampleQualityGatePressure(noWait, psi, 35)).toMatchObject({ psiSomeAvg10: 30, pressured: false })
    cpusAt(0.6)
    expect(await sampleQualityGatePressure(noWait, psi, 30)).toMatchObject({ psiSomeAvg10: 30, pressured: true })
  })

  it('lets PSI win over a high load per core', async () => {
    osMocks.loadavg.mockReturnValue([12, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: 10, someAvg60: 10 }))

    expect(sample).toMatchObject({ loadPerCore: 3, psiSomeAvg10: 10, pressured: false })
  })

  it('falls back to load per core when PSI is unavailable, at 60 % utilization', async () => {
    cpusAt(0.6)
    osMocks.loadavg.mockReturnValue([4.8, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: null, someAvg60: null }))

    expect(sample).toMatchObject({ loadPerCore: 1.2, psiSomeAvg10: null, pressured: true })
  })

  it('ignores PSI from pinned workloads while utilization is below 50 % (PAN-5589)', async () => {
    cpusAt(0.44)
    osMocks.loadavg.mockReturnValue([0.4, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: 35, someAvg60: 30 }))

    expect(sample).toMatchObject({ pressured: false })
  })

  it('counts PSI as contention from 50 % utilization (PAN-5589)', async () => {
    cpusAt(0.6)
    osMocks.loadavg.mockReturnValue([0.4, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: 35, someAvg60: 30 }))

    expect(sample).toMatchObject({ pressured: true })
  })

  it('is pressured at 80 % utilization whatever PSI says (PAN-5589)', async () => {
    cpusAt(0.8)
    osMocks.loadavg.mockReturnValue([0.4, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: 5, someAvg60: 5 }))

    expect(sample).toMatchObject({ pressured: true })
  })

  it('ignores high load per core below 50 % utilization without PSI (PAN-5589)', async () => {
    cpusAt(0.44)
    osMocks.loadavg.mockReturnValue([4.8, 0, 0])
    const sample = await sampleQualityGatePressure(noWait, async () => ({ someAvg10: null, someAvg60: null }))

    expect(sample).toMatchObject({ pressured: false })
  })
})
