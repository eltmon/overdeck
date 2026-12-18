import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * PAN-6580: gate the admission root's `mkdir` calls so the first call made
 * (by the acquisition started first) resolves only after the second call's
 * own `mkdir` has resolved — reproducing the runner-dependent completion
 * order that let two acquisitions queue reversed.
 */
const fifoGate = vi.hoisted(() => ({ root: '', count: 0, releaseFirst: undefined as undefined | (() => void) }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    mkdir: async (path: Parameters<typeof actual.mkdir>[0], options?: Parameters<typeof actual.mkdir>[1]) => {
      if (path !== fifoGate.root) return actual.mkdir(path, options)
      fifoGate.count += 1
      if (fifoGate.count === 1) {
        await new Promise<void>((resolve) => {
          fifoGate.releaseFirst = resolve
        })
        return actual.mkdir(path, options)
      }
      const result = await actual.mkdir(path, options)
      fifoGate.releaseFirst?.()
      fifoGate.releaseFirst = undefined
      return result
    },
  }
})

import {
  acquireQualityGateAdmission,
  readQualityGateQueue,
  type QualityGateAdmissionDeps,
} from '../../../../src/lib/cloister/quality-gate-admission.js'
import type { QualityGatePressureSample } from '../../../../src/lib/cloister/quality-gate-cpu.js'

const homes: string[] = []
const low: QualityGatePressureSample = { cpuUtilization: 0.2, loadPerCore: 0.2, psiSomeAvg10: null, pressured: false }

function home(): string {
  const path = mkdtempSync(join(tmpdir(), 'quality-gate-admission-fifo-'))
  homes.push(path)
  return path
}

/** A slot owner file body for `pid`, acquired at `acquiredAt` (copied from quality-gate-admission.test.ts). */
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

afterEach(() => {
  fifoGate.root = ''
  fifoGate.count = 0
  fifoGate.releaseFirst = undefined
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true })
})

describe('quality gate admission ticket ordering (PAN-6580)', () => {
  it('queues two acquisitions in the order they were called, even when their mkdir calls resolve in reverse', async () => {
    const rootDir = home()
    fifoGate.root = rootDir
    // A live slot owner so neither ticket can be admitted and both reach disk before any head decision.
    writeFileSync(join(rootDir, 'owner.json'), ownerJson(process.pid, 1))

    const deps: QualityGateAdmissionDeps = {
      rootDir,
      now: () => 1_000,
      slots: 1,
      pollMs: 5,
      settleMs: 0,
      staleMs: 600_000,
      tornGraceMs: 10_000,
      samplePressure: async () => low,
      sampleMemory: async () => null,
      isProcessAlive: (pid) => pid === process.pid,
      psiStartAvg10: 25,
      cpuBypassMs: 600_000,
    }
    const q = {
      rootDir,
      slots: 1,
      isProcessAlive: (pid: number) => pid === process.pid,
      now: () => 1_000,
      staleMs: 600_000,
    }

    const a = acquireQualityGateAdmission({ workspacePath: '/tmp/a', gateName: 'a', attempt: 1 }, deps)
    const b = acquireQualityGateAdmission({ workspacePath: '/tmp/b', gateName: 'b', attempt: 1 }, deps)

    while ((await readQualityGateQueue(q)).waiters.length < 2) await nextTick()

    expect((await readQualityGateQueue(q)).waiters.map((w) => w.gateName)).toEqual(['a', 'b'])

    unlinkSync(join(rootDir, 'owner.json'))
    const aHandle = await a
    await aHandle.release()
    const bHandle = await b
    await bHandle.release()
  })
})
