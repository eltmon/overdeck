import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  acquireQualityGateAdmission,
  QualityGateAdmissionTimeoutError,
  type QualityGateAdmissionDeps,
} from '../../src/lib/cloister/quality-gate-admission.js'
import playwrightGlobalSetup, { busyWorkers, isInteractiveRun } from '../playwright-gate-admission.js'

const GiB = 1024 ** 3
const noSampler = () => ({ stop: async () => null })
const homes: string[] = []

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'playwright-gate-admission-'))
  homes.push(path)
  return path
}

afterEach(() => {
  while (homes.length > 0) rmSync(homes.pop()!, { recursive: true, force: true })
})

function admittedHandle(order: string[] = []) {
  return {
    admittedAt: '2026-12-22T00:00:00.000Z',
    slot: 0,
    slots: 2,
    footprintBytes: 2.5 * GiB,
    admittedAlone: false,
    cpuBypassed: false,
    recordPeak: vi.fn(async (bytes: number) => { order.push(`recordPeak:${bytes}`) }),
    release: vi.fn(async () => { order.push('release') }),
  }
}

/** Live owner file for a held slot (`ownerJson` in tests/unit/lib/cloister/quality-gate-admission.test.ts). */
function ownerJson(pid: number, acquiredAt: number): string {
  return JSON.stringify({
    ticketId: `${acquiredAt}-${pid}`,
    pid,
    workspacePath: '/held',
    gateName: 'held',
    attempt: 1,
    createdAt: acquiredAt,
    acquiredAt,
  })
}

describe('isInteractiveRun', () => {
  it('is interactive under PWDEBUG, --ui, --ui-host, --debug and test-server', () => {
    expect(isInteractiveRun([], { PWDEBUG: '1' })).toBe(true)
    expect(isInteractiveRun(['test', '--ui'], {})).toBe(true)
    expect(isInteractiveRun(['test', '--ui-host=0.0.0.0'], {})).toBe(true)
    expect(isInteractiveRun(['test', '--debug'], {})).toBe(true)
    expect(isInteractiveRun(['test-server'], {})).toBe(true)
    expect(isInteractiveRun(['test', 'a.spec.ts'], {})).toBe(false)
  })

  it("is not interactive under PWDEBUG=0 or PWDEBUG=false, which Playwright's own debugMode() treats as disabled", () => {
    expect(isInteractiveRun(['test'], { PWDEBUG: '0' })).toBe(false)
    expect(isInteractiveRun(['test'], { PWDEBUG: 'false' })).toBe(false)
  })
})

describe('busyWorkers', () => {
  let top: string

  beforeAll(() => {
    top = mkdtempSync(join(tmpdir(), 'playwright-busy-workers-'))
    mkdirSync(join(top, 'tests', 'sub'), { recursive: true })
    writeFileSync(join(top, 'tests', 'a.spec.ts'), '')
    writeFileSync(join(top, 'tests', 'b.spec.ts'), '')
  })

  afterAll(() => {
    rmSync(top, { recursive: true, force: true })
  })

  it('one existing spec is 1 worker', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/a.spec.ts'], top)).toBe(1)
  })

  it('two existing specs is 2 workers', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/a.spec.ts', 'tests/b.spec.ts'], top)).toBe(2)
  })

  it('a location suffix still names one file', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/a.spec.ts:12'], top)).toBe(1)
  })

  it('no filter is the full worker count', () => {
    expect(busyWorkers({ workers: 4 }, ['test'], top)).toBe(4)
  })

  it('a filter naming no file is the full worker count', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/missing.spec.ts'], top)).toBe(4)
  })

  it('--repeat-each=20 is the full worker count', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/a.spec.ts', '--repeat-each=20'], top)).toBe(4)
  })

  it('--repeat-each 20 is the full worker count', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/a.spec.ts', '--repeat-each', '20'], top)).toBe(4)
  })

  it('an existing spec plus a partial path or directory is the full worker count', () => {
    expect(busyWorkers({ workers: 4 }, ['test', 'tests/a.spec.ts', 'tests/sub'], top)).toBe(4)
  })

  it('fullyParallel is the full worker count', () => {
    expect(busyWorkers({ workers: 4, fullyParallel: true }, ['test', 'tests/a.spec.ts'], top)).toBe(4)
  })
})

describe('playwrightGlobalSetup', () => {
  it('skips the queue under CI, OVERDECK_GATE_ADMISSION=0 and OVERDECK_GATE_ADMITTED=1', async () => {
    const acquire = vi.fn()
    await expect(playwrightGlobalSetup({ workers: 4 }, { env: { CI: 'true' }, acquire })).resolves.toBeUndefined()
    await expect(playwrightGlobalSetup({ workers: 4 }, { env: { OVERDECK_GATE_ADMISSION: '0' }, acquire })).resolves.toBeUndefined()
    await expect(playwrightGlobalSetup({ workers: 4 }, { env: { OVERDECK_GATE_ADMITTED: '1' }, acquire })).resolves.toBeUndefined()
    expect(acquire).not.toHaveBeenCalled()
  })

  it('skips the queue for --ui, --debug, PWDEBUG and test-server', async () => {
    const acquire = vi.fn()
    await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test', '--ui'], acquire })
    await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test', '--debug'], acquire })
    await playwrightGlobalSetup({ workers: 4 }, { env: { PWDEBUG: '1' }, argv: ['test'], acquire })
    await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test-server'], acquire })
    expect(acquire).not.toHaveBeenCalled()
  })

  it('requests a slot as gate "playwright" and marks the run admitted', async () => {
    const acquire = vi.fn().mockResolvedValue(admittedHandle())
    const env: NodeJS.ProcessEnv = {}
    await playwrightGlobalSetup({ workers: 4 }, { env, argv: ['test'], acquire, startSampler: noSampler })
    expect(acquire).toHaveBeenCalledWith(
      expect.objectContaining({ gateName: 'playwright', attempt: 1, footprintKey: 'playwright:workers-4' }),
      expect.objectContaining({ maxWaitMs: 30 * 60_000 }),
    )
    expect(env.OVERDECK_GATE_ADMITTED).toBe('1')
  })

  it('prints the wait reason', async () => {
    const warn = vi.fn()
    const acquire = vi.fn(async (_request: unknown, acquireDeps?: { onWaiting?: (reason: unknown) => void }) => {
      acquireDeps?.onWaiting?.({ kind: 'slots' })
      return admittedHandle()
    })
    await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire: acquire as never, warn, startSampler: noSampler })
    expect(warn).toHaveBeenCalledWith('[gate-admission] playwright:workers-4 waiting for a free admission slot')
  })

  it('waits while both slots are busy, then starts', async () => {
    const rootDir = home()
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, Date.now()))
    writeFileSync(join(rootDir, 'slot-1.json'), ownerJson(process.pid, Date.now()))

    const realDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) // wall-clock-ok: injected admission-loop poll delay; the verdict is the released slot being acquired, never elapsed time
    let releasedOnce = false
    const sleep = async (ms: number): Promise<void> => {
      if (!releasedOnce) {
        releasedOnce = true
        rmSync(join(rootDir, 'slot-1.json'))
      }
      await realDelay(ms)
    }
    const acquire = (request: Parameters<typeof acquireQualityGateAdmission>[0], acquireDeps: QualityGateAdmissionDeps = {}) =>
      acquireQualityGateAdmission(request, {
        ...acquireDeps,
        rootDir,
        slots: 2,
        pollMs: 20,
        settleMs: 20,
        staleMs: 10_000,
        tornGraceMs: 10_000,
        isProcessAlive: (pid) => pid === process.pid,
        samplePressure: async () => ({ cpuUtilization: 0.1, loadPerCore: 0.1, psiSomeAvg10: null, pressured: false }),
        sampleMemory: async () => null,
        psiStartAvg10: 25,
        cpuBypassMs: 10 * 60_000,
        sleep,
      })

    const warn = vi.fn()
    const teardown = await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire, warn, startSampler: noSampler })
    expect(warn).toHaveBeenCalledWith('[gate-admission] playwright:workers-4 waiting for a free admission slot')
    expect(teardown).toBeTypeOf('function')
    await teardown!()
  }, 30_000)

  it('refuses on a memory timeout', async () => {
    const acquire = vi.fn().mockRejectedValue(new QualityGateAdmissionTimeoutError(30 * 60_000, 'memory', {
      kind: 'memory', memAvailableBytes: 13 * GiB, reservationsBytes: 0, footprintBytes: 2.5 * GiB, softReserveBytes: 12 * GiB,
    }))
    await expect(playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire })).rejects.toThrow(
      '[gate-admission] refusing to start playwright: waited 30 minutes for memory (available 13.0 GiB',
    )
  })

  it('refuses on cpu, queue and slots timeouts', async () => {
    for (const kind of ['cpu', 'queue', 'slots'] as const) {
      const acquire = vi.fn().mockRejectedValue(new QualityGateAdmissionTimeoutError(30 * 60_000, kind))
      await expect(playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire })).rejects.toThrow(
        `[gate-admission] refusing to start playwright: waited 30 minutes for admission (last waiting on ${kind})`,
      )
    }
  })

  it('proceeds with a warning when the queue fails for another reason', async () => {
    const warn = vi.fn()
    const acquire = vi.fn().mockRejectedValue(new Error('disk full'))
    await expect(playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire, warn })).resolves.toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('proceeding without admission: disk full'))
  })

  it('records the peak, then releases', async () => {
    const order: string[] = []
    const handle = admittedHandle(order)
    const startSampler = vi.fn(() => ({ stop: async () => 1 * GiB }))
    const acquire = vi.fn().mockResolvedValue(handle)
    const teardown = await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire, startSampler })
    expect(startSampler).toHaveBeenCalledWith(process.pid)
    await teardown!()
    expect(order).toEqual([`recordPeak:${1 * GiB}`, 'release'])
  })

  it('releases even when recording fails', async () => {
    const order: string[] = []
    const handle = admittedHandle(order)
    handle.recordPeak = vi.fn(async () => { throw new Error('write failed') })
    const startSampler = vi.fn(() => ({ stop: async () => 1 * GiB }))
    const acquire = vi.fn().mockResolvedValue(handle)
    const teardown = await playwrightGlobalSetup({ workers: 4 }, { env: {}, argv: ['test'], acquire, startSampler })
    await expect(teardown!()).rejects.toThrow('write failed')
    expect(handle.release).toHaveBeenCalledOnce()
  })

  it('a run stopped by the limit releases without recording a peak', async () => {
    vi.resetModules()
    vi.doMock('../playwright-hold-limit.js', () => ({
      startHoldLimit: () => ({ finish: async () => true }),
    }))
    try {
      const { default: setupWithMockedHoldLimit } = await import('../playwright-gate-admission.js')
      const order: string[] = []
      const handle = admittedHandle(order)
      const startSampler = vi.fn(() => ({ stop: async () => 1 * GiB }))
      const acquire = vi.fn().mockResolvedValue(handle)
      const teardown = await setupWithMockedHoldLimit({ workers: 4 }, { env: {}, argv: ['test'], acquire, startSampler })
      await teardown!()
      expect(handle.recordPeak).not.toHaveBeenCalled()
      expect(order).toEqual(['release'])
    } finally {
      vi.doUnmock('../playwright-hold-limit.js')
      vi.resetModules()
    }
  })
})
