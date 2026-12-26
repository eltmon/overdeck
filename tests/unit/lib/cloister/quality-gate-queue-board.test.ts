import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTick } from 'node:timers/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

/** Paths read with readFile under the admission root, and readdir calls, since the last reset. */
const io = vi.hoisted(() => ({ reads: [] as string[], listings: 0, beforeRename: undefined as undefined | ((to: string) => void) }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      io.reads.push(String(args[0]))
      return actual.readFile(...args)
    },
    readdir: (...args: Parameters<typeof actual.readdir>) => {
      io.listings++
      return actual.readdir(...args)
    },
    rename: (...args: Parameters<typeof actual.rename>) => {
      io.beforeRename?.(String(args[1]))
      return actual.rename(...args)
    },
  }
})

import {
  acquireQualityGateAdmission,
  type QualityGateAdmissionDeps,
  type QualityGateAdmissionHandle,
  type QualityGateWaitReason,
} from '../../../../src/lib/cloister/quality-gate-admission.js'
import { QUEUE_BOARD_FILE, type QueueBoard } from '../../../../src/lib/cloister/quality-gate-queue-board.js'

const GiB = 1024 ** 3
const POLL_MS = 1_000
const HOST = 'pid:[1]'
const OWNER_PID = 9_000
const high = { cpuUtilization: 0.95, loadPerCore: 1.5, psiSomeAvg10: null, pressured: true }
const low = { cpuUtilization: 0.2, loadPerCore: 0.2, psiSomeAvg10: null, pressured: false }
const homes: string[] = []

// PAN-6580: real fs work on a loaded CI shard can pass the 5 s default; a slow runner is slower, never red.
vi.setConfig({ testTimeout: 30_000 })

afterEach(() => {
  io.beforeRename = undefined
  for (const path of homes.splice(0)) rmSync(path, { recursive: true, force: true })
})

interface Waiter {
  name: string
  pid: number
  reasons: QualityGateWaitReason[]
  handle?: QualityGateAdmissionHandle
  error?: unknown
  /** Set while the waiter sleeps between two polls. */
  wake?: () => void
  crashed?: boolean
}

/**
 * A queue on a manual clock: every waiter sleeps through `deps.sleep`, so one round() is exactly
 * one poll of each waiter, and nothing waits on the wall clock.
 */
function queue(options: { availableGiB?: number; deps?: Partial<QualityGateAdmissionDeps> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quality-gate-queue-board-'))
  homes.push(root)
  const state = { now: 1_000_000, availableGiB: options.availableGiB ?? 60 }
  const alive = new Set<number>([OWNER_PID])
  const waiters: Waiter[] = []
  const admitted: string[] = []
  const sampleMemory = vi.fn(async () => ({ memAvailableBytes: state.availableGiB * GiB, memTotalBytes: 64 * GiB }))
  const readTreeRssBytes = vi.fn(async () => GiB)

  const parked = async (): Promise<void> => {
    while (waiters.some((w) => !w.wake && !w.handle && !w.error && !w.crashed)) await nextTick()
  }
  const add = async (name: string, deps: Partial<QualityGateAdmissionDeps> = {}, footprintGiB = 2): Promise<Waiter> => {
    const waiter: Waiter = { name, pid: deps.pid ?? 100 + waiters.length, reasons: [] }
    waiters.push(waiter)
    alive.add(waiter.pid)
    state.now += 1
    acquireQualityGateAdmission(
      { workspacePath: `/tmp/${name}`, gateName: name, attempt: 1, footprintKey: `key-${footprintGiB}` },
      {
        rootDir: root,
        now: () => state.now,
        sleep: () => new Promise((resolve) => { waiter.wake = resolve }),
        pid: waiter.pid,
        pidNs: HOST,
        isProcessAlive: (pid) => alive.has(pid),
        samplePressure: async () => low,
        sampleMemory,
        readTreeRssBytes,
        readFootprintEstimate: async (key) => Number(key.slice(4)) * GiB,
        softReserveBytes: 8 * GiB,
        hardReserveBytes: 4 * GiB,
        psiStartAvg10: 25,
        cpuBypassMs: 600_000,
        pollMs: POLL_MS,
        settleMs: 1_500,
        slots: 1,
        onWaiting: (reason) => { waiter.reasons.push(reason) },
        ...options.deps,
        ...deps,
      },
    ).then(
      (handle) => { waiter.handle = handle; admitted.push(name) },
      (error: unknown) => { waiter.error = error },
    )
    await parked()
    return waiter
  }
  const round = async (count = 1): Promise<void> => {
    for (let i = 0; i < count; i++) {
      state.now += POLL_MS
      for (const waiter of waiters) {
        if (waiter.crashed) continue
        const wake = waiter.wake
        waiter.wake = undefined
        wake?.()
      }
      await parked()
    }
  }
  const crash = (waiter: Waiter, dead = true): void => {
    waiter.crashed = true
    if (dead) alive.delete(waiter.pid)
  }
  const board = (): QueueBoard<QualityGateWaitReason> => JSON.parse(readFileSync(join(root, QUEUE_BOARD_FILE), 'utf8'))
  const hold = (slotFile = 'owner.json', fields: object = {}): void => writeFileSync(join(root, slotFile), JSON.stringify({
    ticketId: `owner-${slotFile}`, pid: OWNER_PID, pidNs: HOST, createdAt: state.now, acquiredAt: state.now,
    workspacePath: '/tmp/owner', gateName: 'owner', attempt: 1, footprintBytes: GiB, rssBaselineBytes: 0, ...fields,
  }))
  const free = (slotFile = 'owner.json'): void => unlinkSync(join(root, slotFile))
  /** Reads under the root in one round, by kind of file. */
  const readsOfRound = async () => {
    io.reads.length = 0
    io.listings = 0
    sampleMemory.mockClear()
    readTreeRssBytes.mockClear()
    await round()
    const boards = io.reads.filter((path) => path.endsWith(QUEUE_BOARD_FILE)).length
    return {
      boards,
      others: io.reads.length - boards,
      listings: io.listings,
      memory: sampleMemory.mock.calls.length,
      trees: readTreeRssBytes.mock.calls.length,
    }
  }
  return { root, state, alive, waiters, admitted, add, round, crash, board, hold, free, readsOfRound }
}

describe('queue board (PAN-7218)', () => {
  it('costs each waiter one file read per poll, and the measuring does not grow with the queue', async () => {
    const costs = async (count: number, slotsFull: boolean) => {
      const q = queue({ availableGiB: slotsFull ? 60 : 9, deps: { slots: slotsFull ? 1 : 2 } })
      q.hold()
      for (let i = 0; i < count; i++) await q.add(`w${i}`)
      await q.round(4)
      return q.readsOfRound()
    }
    for (const slotsFull of [true, false]) {
      const one = await costs(1, slotsFull)
      for (const count of [10, 40]) {
        // Everyone reads the board once; only the judge lists, reads and measures more, and always the same amount.
        expect(await costs(count, slotsFull)).toEqual({ ...one, boards: count })
      }
      expect(one.memory).toBe(slotsFull ? 0 : 1)
      expect(one.trees).toBe(slotsFull ? 0 : 1)
    }
  })

  it('admits in FIFO order, each within two polls of a free slot', async () => {
    const q = queue()
    q.hold()
    for (const name of ['a', 'b', 'c']) await q.add(name)
    await q.round(2)
    expect(q.waiters[2]!.reasons.at(-1)).toMatchObject({ kind: 'queue', position: 2, blocker: { gateName: 'a' } })
    q.free()
    for (const [index, waiter] of q.waiters.entries()) {
      // Poll, sample, settle: the third round completes an admission that began in the first or second.
      await q.round(3)
      expect(q.admitted).toEqual(['a', 'b', 'c'].slice(0, index + 1))
      await waiter.handle!.release()
    }
    expect(readdirSync(q.root).filter((entry) => entry === QUEUE_BOARD_FILE)).toEqual([])
  })

  it('tells the first waiter that fits to act behind heads blocked on memory', async () => {
    const q = queue({ availableGiB: 13, deps: { slots: 2 } })
    q.hold()
    await q.add('big-1', {}, 20)
    await q.add('big-2', {}, 20)
    await q.round(2)
    const small = await q.add('small', {}, 2)
    await q.add('small-behind', {}, 2)
    await q.round(4)
    expect(q.admitted).toEqual(['small'])
    expect(small.handle).toMatchObject({ slot: 1, admittedAlone: false })
  })

  it('replaces a judge that crashed at the next poll, and keeps the order', async () => {
    const q = queue()
    q.hold()
    const judge = await q.add('a')
    for (const name of ['b', 'c', 'd']) await q.add(name)
    await q.round(2)
    expect(q.board().judge).toContain('0000000100')
    q.crash(judge)
    await q.round()
    expect(q.board().pid).not.toBe(judge.pid)
    q.free()
    await q.round(4)
    expect(q.admitted).toEqual(['b'])
  })

  it('replaces a judge that hangs once its board is stale', async () => {
    const q = queue()
    q.hold()
    const judge = await q.add('a')
    await q.add('b')
    await q.add('c')
    await q.round(2)
    q.crash(judge, false)
    await q.round(4)
    expect(q.board().pid).toBe(judge.pid)
    await q.round(2)
    expect(q.board().pid).not.toBe(judge.pid)
  })

  it('polls alone when the judge crashed while it held the only fresh board and several waiters race for it', async () => {
    const q = queue()
    q.hold()
    for (let i = 0; i < 10; i++) await q.add(`w${i}`)
    await q.round(2)
    q.crash(q.waiters[0]!)
    await q.round(3)
    const cost = await q.readsOfRound()
    expect(cost).toMatchObject({ boards: 9, listings: 2 })
  })

  it('hands the role to the next waiter that reads the board, past a waiter from an older checkout', async () => {
    const q = queue()
    q.hold()
    const first = await q.add('a')
    q.state.now += 1
    const old = `${String(q.state.now).padStart(16, '0')}-0000000500-000000`
    q.alive.add(500)
    writeFileSync(join(q.root, `waiter-${old}.json`), JSON.stringify({
      ticketId: old, pid: 500, pidNs: HOST, createdAt: q.state.now, admissionVersion: 3,
      workspacePath: '/tmp/old', gateName: 'old', attempt: 1, footprintKey: 'key-2', footprintBytes: 2 * GiB,
    }))
    const last = await q.add('c')
    await q.round(2)
    q.free()
    await q.round(2)
    expect(first.handle).toBeDefined()
    expect(q.board().judge).toContain(String(last.pid).padStart(10, '0'))
    await first.handle!.release()
    await q.round(4)
    // The older waiter fits and is ahead, so the new one keeps its place.
    expect(last.handle).toBeUndefined()
    expect(last.reasons.at(-1)).toMatchObject({ kind: 'queue' })
    unlinkSync(join(q.root, `waiter-${old}.json`))
    await q.round(3)
    expect(last.handle).toBeDefined()
  })

  // PAN-7364: the judge settles into its slot between its last listing and the moment it leaves.
  for (const [when, leave] of [
    ['while the judge settled into its slot', (gone: () => void) => gone()],
    ['at the moment the judge named it', (gone: () => void) => {
      io.beforeRename = (to) => { if (to.endsWith(QUEUE_BOARD_FILE)) gone() }
    }],
  ] as const) {
    it(`never leaves the role to a waiter that left the queue ${when}`, async () => {
      const q = queue()
      q.hold()
      const judge = await q.add('a')
      const leaver = await q.add('b')
      const last = await q.add('c')
      await q.round(2)
      q.free()
      await q.round()
      expect(judge.handle).toBeUndefined()
      const ticket = readdirSync(q.root).find((entry) => entry.includes(`-${String(leaver.pid).padStart(10, '0')}-`))!
      // Out of the queue, but its process lives on, as a gate's does while it runs.
      q.crash(leaver, false)
      leave(() => rmSync(join(q.root, ticket), { force: true }))
      await q.round()
      expect(judge.handle).toBeDefined()
      expect(q.board().judge).toContain(String(last.pid).padStart(10, '0'))
      await judge.handle!.release()
      await q.round(3)
      expect(last.handle).toBeDefined()
    })
  }

  it('polls for itself when the judge cannot check processes in its PID namespace', async () => {
    const q = queue()
    // A dead owner from the sandbox: only a process in the same namespace can see that it is dead (PAN-5754).
    q.hold('owner.json', { pid: 7, pidNs: 'pid:[2]' })
    const host = [await q.add('host-1'), await q.add('host-2')]
    await q.round(2)
    expect(host[0]!.handle).toBeUndefined()
    await q.add('sandbox', { pidNs: 'pid:[2]' })
    await q.round(5)
    expect(q.admitted).toEqual(['host-1'])
  })

  it('keeps the memory reason of a waiter that only reads the board, so its timeout still refuses the gate', async () => {
    const q = queue({ availableGiB: 9, deps: { slots: 2, maxWaitMs: 10 * POLL_MS } })
    q.hold()
    for (const name of ['a', 'b', 'c']) await q.add(name)
    await q.round(12)
    for (const waiter of q.waiters) {
      expect(waiter.error).toMatchObject({ lastWaitReason: 'memory', lastMemory: { kind: 'memory', footprintBytes: 2 * GiB } })
    }
  })

  it('recreates the deleted ticket of a waiter that only reads the board', async () => {
    const q = queue()
    q.hold()
    await q.add('a')
    const b = await q.add('b')
    await q.add('c')
    await q.round(2)
    const file = readdirSync(q.root).find((entry) => entry.includes(`-${String(b.pid).padStart(10, '0')}-`))!
    unlinkSync(join(q.root, file))
    await q.round(3)
    expect(readdirSync(q.root)).toContain(file)
    expect(Object.keys(q.board().words!)[1]).toBe(file.slice('waiter-'.length, -'.json'.length))
  })
})

describe('short gates under CPU pressure (PAN-7382)', () => {
  const SHORT = 1
  const LONG = 2

  /** Four slots, one held by a long gate, and CPU pressure until `cpu.pressured` is cleared. A 1 GiB gate is known to be short. */
  function pressuredQueue(options: { availableGiB?: number; deps?: Partial<QualityGateAdmissionDeps> } = {}) {
    const cpu = { pressured: true }
    const q = queue({
      ...options,
      deps: {
        slots: 4,
        samplePressure: async () => (cpu.pressured ? high : low),
        readIsShort: async (key) => key === `key-${SHORT}`,
        ...options.deps,
      },
    })
    q.hold()
    return { ...q, cpu }
  }

  it('starts a short gate behind long heads, one short gate at a time, and tells the others why they wait', async () => {
    const q = pressuredQueue()
    const head = await q.add('long-1', {}, LONG)
    const second = await q.add('long-2', {}, LONG)
    const short1 = await q.add('short-1', {}, SHORT)
    const short2 = await q.add('short-2', {}, SHORT)
    await q.round(4)
    expect(q.admitted).toEqual(['short-1'])
    expect(short1.handle).toMatchObject({ slot: 1, cpuBypassed: false })
    expect(JSON.parse(readFileSync(join(q.root, 'slot-1.json'), 'utf8'))).toMatchObject({ short: true })
    expect(head.reasons.at(-1)).toMatchObject({ kind: 'cpu' })
    expect(second.reasons.at(-1)).toMatchObject({ kind: 'queue', blocker: { gateName: 'long-1' } })
    expect(short2.reasons.at(-1)).toMatchObject({ kind: 'queue', blocker: { gateName: 'short-1' } })
    await q.round(5)
    expect(q.admitted).toEqual(['short-1'])
    // Only the head polls for itself: while a short gate runs, no other short one could start.
    expect(Object.values(q.board().words!).map((word) => (word === 'act' ? word : word.kind))).toEqual(['act', 'queue', 'queue'])

    await short1.handle!.release()
    await q.round(4)
    expect(q.admitted).toEqual(['short-1', 'short-2'])
  })

  it('makes a short gate at the head wait for the short gate that runs', async () => {
    const q = pressuredQueue()
    const first = await q.add('short-1', {}, SHORT)
    await q.add('short-2', {}, SHORT)
    await q.round(8)
    expect(q.admitted).toEqual(['short-1'])
    expect(q.waiters[1]!.reasons.map((reason) => reason.kind)).not.toContain('memory')
    await first.handle!.release()
    await q.round(3)
    expect(q.admitted).toEqual(['short-1', 'short-2'])
  })

  it('tells only the first short waiter to act, so the others still read only the board', async () => {
    const q = pressuredQueue()
    for (const name of ['long-1', 'long-2']) await q.add(name, {}, LONG)
    // A short gate that takes its slot leaves the queue, so look at the board of the poll before that.
    q.cpu.pressured = false
    q.hold('slot-1.json')
    q.hold('slot-2.json')
    q.hold('slot-3.json')
    for (const name of ['short-1', 'short-2', 'short-3']) await q.add(name, {}, SHORT)
    await q.round(2)
    q.cpu.pressured = true
    q.free('slot-3.json')
    await q.round()
    const words = Object.values(q.board().words!).map((word) => (word === 'act' ? word : word.kind))
    expect(words).toEqual(['act', 'queue', 'act', 'queue', 'queue'])
  })

  it('starts the long head as soon as the long gate ends, though short gates keep arriving', async () => {
    const q = pressuredQueue()
    const head = await q.add('long-1', {}, LONG)
    const short1 = await q.add('short-1', {}, SHORT)
    await q.add('short-2', {}, SHORT)
    await q.round(4)
    await short1.handle!.release()
    await q.round(4)
    expect(q.admitted).toEqual(['short-1', 'short-2'])
    await q.add('short-3', {}, SHORT)
    q.free()
    await q.round(3)
    expect(q.admitted).toEqual(['short-1', 'short-2', 'long-1'])
    expect(head.handle).toMatchObject({ slot: 0, cpuBypassed: false })
  })

  it('makes a short gate wait for memory above the soft reserve', async () => {
    // The soft reserve is 8 GiB. The head needs 1 GiB and would fit; the short gate behind it needs 2 GiB.
    const q = pressuredQueue({ availableGiB: 9.5, deps: { readIsShort: async (key) => key === 'key-2' } })
    await q.add('long-1', {}, 1)
    const short = await q.add('short-1', {}, 2)
    await q.round(4)
    expect(q.admitted).toEqual([])
    expect(short.reasons.at(-1)).toMatchObject({ kind: 'memory' })
    q.state.availableGiB = 10
    await q.round(4)
    expect(q.admitted).toEqual(['short-1'])
  })

  it('does not pass a head whose CPU bound is over', async () => {
    const q = pressuredQueue({ deps: { cpuBypassMs: 10_000 } })
    const head = await q.add('long-1', {}, LONG)
    await q.round(3)
    q.crash(head, false) // It still queues, but does not poll, so only its ticket speaks for it.
    q.state.now += 10_000
    await q.add('short-1', {}, SHORT)
    await q.round(5)
    expect(q.admitted).toEqual([])
    expect(q.waiters[1]!.reasons.at(-1)).toMatchObject({ kind: 'queue', blocker: { gateName: 'long-1' } })
  })

  it('does not pass a head that is due to run alone for memory', async () => {
    const q = pressuredQueue({ availableGiB: 20, deps: { headBypassMs: 3_000 } })
    await q.add('big', {}, 14)
    await q.round(5)
    await q.add('short-1', {}, SHORT)
    await q.round(4)
    expect(q.admitted).toEqual([])
    expect(q.waiters[1]!.reasons.at(-1)).toMatchObject({ kind: 'queue', headAlone: true, blocker: { gateName: 'big' } })
  })

  it('does not pass a head from an older checkout, which needs empty slots to start', async () => {
    const q = pressuredQueue()
    const old = '0000000000000001-0000000500-000000'
    q.alive.add(500)
    writeFileSync(join(q.root, `waiter-${old}.json`), JSON.stringify({
      ticketId: old, pid: 500, pidNs: HOST, createdAt: 1, admissionVersion: 3,
      workspacePath: '/tmp/old', gateName: 'old', attempt: 1, footprintKey: `key-${LONG}`, footprintBytes: LONG * GiB,
    }))
    await q.add('short-1', {}, SHORT)
    await q.round(4)
    expect(q.admitted).toEqual([])
    expect(q.waiters[0]!.reasons.at(-1)).toMatchObject({ kind: 'queue', blocker: { gateName: 'old' } })
  })

  it('keeps its place behind a head that fits while the CPU is unpressured', async () => {
    const q = pressuredQueue()
    const head = await q.add('long-1', {}, LONG)
    await q.round(2)
    q.crash(head, false) // It would start now, but has not polled yet.
    q.cpu.pressured = false
    await q.add('short-1', {}, SHORT)
    await q.round(5)
    expect(q.admitted).toEqual([])
    expect(q.waiters[1]!.reasons.at(-1)).toMatchObject({ kind: 'queue', blocker: { gateName: 'long-1' } })
  })
})
